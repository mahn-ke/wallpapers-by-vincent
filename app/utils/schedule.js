// Break rules on top of the daily image schedule of imageSelector.js.
//
// Without rules every day shows selectImageForDate(images, day) ("real mode").
// A break day repeats the last image that was shown on a workday. A break, or
// replayed images, switch to "virtual mode": workdays then consume virtual
// dates one by one, so no image is skipped. As soon as the next virtual date
// lies in a cumulative full-shuffle phase, the schedule snaps back to the real
// date. Breaks during cumulative phases thus skip images, breaks during the
// introduction of a new batch shift the schedule until it is introduced.
//
// Rules (see db.js):
//   { id, label, kind: 'weekly' | 'range', weekdays: [0..6], startDate,
//     endDate | null, mode: 'retroactive' | 'forward', effectiveDate }
// A rule makes the days it covers from max(startDate, effectiveDate) on breaks.
// A retroactive rule also replays, starting on its effectiveDate, the images
// shown on the past days it covers ([startDate, effectiveDate)), as if nobody
// had seen them. Days before a rule's effectiveDate never change.
import { getActivePhase, selectImageForDate } from './imageSelector.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const END_OF_DAY_MS = DAY_MS - 1;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export function toDayMs(value) {
  return Date.parse(new Date(value).toISOString().split('T')[0]);
}

export function toDateString(ms) {
  return new Date(ms).toISOString().split('T')[0];
}

function parseDate(value, name) {
  if (typeof value !== 'string' || !DATE_PATTERN.test(value) || Number.isNaN(Date.parse(value))) {
    throw new Error(`${name} must be a YYYY-MM-DD date`);
  }
  return Date.parse(value);
}

// Validates a rule and returns it with millisecond dates for the engine.
export function normalizeRule(rule) {
  const kind = rule.kind;
  if (kind !== 'weekly' && kind !== 'range') throw new Error('kind must be weekly or range');
  if (rule.mode !== 'retroactive' && rule.mode !== 'forward') throw new Error('mode must be retroactive or forward');
  const startMs = parseDate(rule.startDate, 'startDate');
  const endMs = rule.endDate === null || rule.endDate === undefined || rule.endDate === ''
    ? null
    : parseDate(rule.endDate, 'endDate');
  if (kind === 'range' && endMs === null) throw new Error('a range needs an endDate');
  if (endMs !== null && endMs < startMs) throw new Error('endDate must not be before startDate');
  const effectiveMs = parseDate(rule.effectiveDate, 'effectiveDate');
  let weekdays = null;
  if (kind === 'weekly') {
    weekdays = [...new Set(rule.weekdays)].sort();
    if (!weekdays.length || !weekdays.every((day) => Number.isInteger(day) && day >= 0 && day <= 6)) {
      throw new Error('weekdays must be a non-empty list of 0 (Sunday) to 6 (Saturday)');
    }
  }
  return { id: rule.id ?? null, label: String(rule.label ?? ''), kind, weekdays, startMs, endMs, mode: rule.mode, effectiveMs };
}

function covers(rule, dayMs) {
  if (dayMs < rule.startMs || (rule.endMs !== null && dayMs > rule.endMs)) return false;
  return rule.kind === 'range' || rule.weekdays.includes(new Date(dayMs).getUTCDay());
}

function breakRules(rules, dayMs) {
  return rules.filter((rule) => dayMs >= rule.effectiveMs && covers(rule, dayMs));
}

function imagesSignature(images) {
  return images.map((image) => `${image.id}@${image.fileCreatedAt}`).sort().join('|');
}

function rulesSignature(rules) {
  return JSON.stringify(rules.map(({ label, kind, weekdays, startMs, endMs, mode, effectiveMs }) =>
    [label, kind, weekdays, startMs, endMs, mode, effectiveMs]));
}

// The walk over all days from the first rule's effectiveDate on. Each day
// record is one of
//   { kind: 'real' }                                   real date
//   { kind: 'virtual', virtualMs }                     shifted date
//   { kind: 'replay', replayOfMs }                     image of an earlier day
//   { kind: 'break', sourceMs, rules }                 last workday's image
// and carries `segment` (index of its virtual segment, or null) plus `asset`
// once resolved.
class Timeline {
  constructor(images, rules) {
    this.images = images;
    this.rules = rules;
    this.startMs = Math.min(...rules.map((rule) => rule.effectiveMs));
    this.records = [];
    this.mode = 'real';
    this.nextVirtualMs = null;
    this.queue = [];
    this.lastWorkdayMs = null;
    this.segments = [];
    this.imagesByDay = new Map();
    for (const image of images) {
      const dayMs = toDayMs(image.fileCreatedAt);
      if (!this.imagesByDay.has(dayMs)) this.imagesByDay.set(dayMs, []);
      this.imagesByDay.get(dayMs).push(image);
    }
  }

  record(dayMs) {
    return this.records[Math.round((dayMs - this.startMs) / DAY_MS)];
  }

  // The image shown on a day, resolving earlier days as needed.
  assetFor(dayMs) {
    if (dayMs < this.startMs) return selectImageForDate(this.images, toDateString(dayMs));
    this.extendTo(dayMs);
    const record = this.record(dayMs);
    if (record.asset !== undefined) return record.asset;
    switch (record.kind) {
      case 'real':
        record.asset = selectImageForDate(this.images, toDateString(dayMs));
        break;
      case 'virtual':
        record.asset = selectImageForDate(this.segmentImages(record.segment, dayMs), toDateString(record.virtualMs));
        break;
      case 'replay':
        record.asset = this.assetFor(record.replayOfMs);
        break;
      case 'break':
        record.asset = record.sourceMs === null ? null : this.assetFor(record.sourceMs);
        break;
    }
    return record.asset;
  }

  // Upload times inside a virtual segment, as seen from `dayMs`, are moved to
  // the virtual date that was current when they were uploaded; uploads on
  // later days cannot matter yet and keep their real time (after `dayMs`).
  segmentImages(segmentIndex, dayMs) {
    const segment = this.segments[segmentIndex];
    const key = `${segmentIndex}:${dayMs}`;
    if (segment.cacheKey === key) return segment.cacheImages;
    const mapped = new Map();
    for (let uploadMs = segment.startMs; uploadMs <= dayMs; uploadMs += DAY_MS) {
      for (const image of this.imagesByDay.get(uploadMs) || []) {
        mapped.set(image.id, new Date(this.virtualUploadMs(Date.parse(image.fileCreatedAt), uploadMs, segmentIndex)).toISOString());
      }
    }
    const images = mapped.size
      ? this.images.map((image) => mapped.has(image.id) ? { ...image, fileCreatedAt: mapped.get(image.id) } : image)
      : this.images;
    segment.cacheKey = key;
    segment.cacheImages = images;
    return images;
  }

  virtualUploadMs(instantMs, uploadDayMs, segmentIndex) {
    let record = this.record(uploadDayMs);
    let timeOfDayMs = instantMs - uploadDayMs;
    let dayMs = uploadDayMs;
    if (record.kind === 'break') {
      if (record.sourceMs === null) return instantMs;
      dayMs = record.sourceMs;
      record = dayMs >= this.startMs ? this.record(dayMs) : null;
      timeOfDayMs = END_OF_DAY_MS;
      if (!record || record.segment !== segmentIndex) return dayMs + timeOfDayMs;
    }
    if (record.kind === 'virtual') return record.virtualMs + timeOfDayMs;
    if (record.kind === 'replay') return record.nextVirtualMs - DAY_MS + END_OF_DAY_MS;
    return dayMs + timeOfDayMs;
  }

  enterVirtual(dayMs, nextVirtualMs) {
    this.mode = 'virtual';
    this.nextVirtualMs = nextVirtualMs;
    this.segments.push({ startMs: dayMs });
  }

  extendTo(targetMs) {
    for (let dayMs = this.startMs + this.records.length * DAY_MS; dayMs <= targetMs; dayMs += DAY_MS) {
      this.step(dayMs);
    }
  }

  step(dayMs) {
    // Retroactive rules taking effect today queue the images of the past days
    // they cover, unless those days were breaks (their image was seen).
    const seen = new Set(this.queue);
    for (const rule of this.rules) {
      if (rule.mode !== 'retroactive' || rule.effectiveMs !== dayMs) continue;
      for (let pastMs = rule.startMs; pastMs < dayMs; pastMs += DAY_MS) {
        if (!covers(rule, pastMs) || seen.has(pastMs)) continue;
        if (pastMs >= this.startMs && this.record(pastMs).kind === 'break') continue;
        if (!this.assetFor(pastMs)) continue;
        seen.add(pastMs);
        this.queue.push(pastMs);
      }
    }

    const rules = breakRules(this.rules, dayMs);
    const segment = () => this.mode === 'virtual' ? this.segments.length - 1 : null;
    if (rules.length) {
      if (this.mode === 'real') this.enterVirtual(dayMs, dayMs);
      this.records.push({ kind: 'break', sourceMs: this.lastWorkdayMs ?? dayMs - DAY_MS, rules, segment: segment() });
      return;
    }

    this.lastWorkdayMs = dayMs;
    if (this.queue.length) {
      if (this.mode === 'real') this.enterVirtual(dayMs, dayMs);
      this.records.push({ kind: 'replay', replayOfMs: this.queue.shift(), nextVirtualMs: this.nextVirtualMs, segment: segment() });
      return;
    }

    if (this.mode === 'virtual') {
      // Push a placeholder so the segment images can see today's uploads'
      // record while checking the phase of the next virtual date.
      const record = { kind: 'virtual', virtualMs: this.nextVirtualMs, segment: segment() };
      this.records.push(record);
      const phase = getActivePhase(this.segmentImages(record.segment, dayMs), toDateString(this.nextVirtualMs));
      if (phase?.activePhase.type !== 'cumulative') {
        this.nextVirtualMs += DAY_MS;
        return;
      }
      this.records.pop();
      this.mode = 'real';
      this.nextVirtualMs = null;
    }
    this.records.push({ kind: 'real', segment: null });
  }
}

const timelineCache = new Map();

function getTimeline(images, rules) {
  const key = `${rulesSignature(rules)}#${imagesSignature(images)}`;
  let timeline = timelineCache.get(key);
  if (!timeline) {
    timeline = new Timeline(images, rules);
    if (timelineCache.size >= 4) timelineCache.delete(timelineCache.keys().next().value);
    timelineCache.set(key, timeline);
  }
  return timeline;
}

function describe(timeline, dayMs) {
  const date = toDateString(dayMs);
  if (!timeline || dayMs < timeline.startMs) {
    const asset = timeline ? timeline.assetFor(dayMs) : null;
    return { date, kind: 'real', asset };
  }
  const asset = timeline.assetFor(dayMs);
  const record = timeline.record(dayMs);
  const entry = { date, kind: record.kind, asset };
  if (record.kind === 'virtual') entry.virtualDate = toDateString(record.virtualMs);
  if (record.kind === 'replay') entry.replayOf = toDateString(record.replayOfMs);
  if (record.kind === 'break') {
    entry.sourceDate = record.sourceMs === null ? null : toDateString(record.sourceMs);
    entry.rules = record.rules.map(({ id, label }) => ({ id, label }));
  }
  return entry;
}

// The image for one day. `rules` are raw rules (see normalizeRule).
export function selectScheduledImage(images, rules, requestDate) {
  const dayMs = toDayMs(requestDate);
  const normalized = rules.map(normalizeRule);
  if (!normalized.length) return selectImageForDate(images, toDateString(dayMs));
  return getTimeline(images, normalized).assetFor(dayMs);
}

// Every day in [from, to] with what is shown and why.
export function scheduleForRange(images, rules, from, to) {
  const fromMs = toDayMs(from);
  const toMs = toDayMs(to);
  const normalized = rules.map(normalizeRule);
  const timeline = normalized.length ? getTimeline(images, normalized) : null;
  const days = [];
  for (let dayMs = fromMs; dayMs <= toMs; dayMs += DAY_MS) {
    const entry = timeline
      ? describe(timeline, dayMs)
      : { date: toDateString(dayMs), kind: 'real', asset: selectImageForDate(images, toDateString(dayMs)) };
    days.push(entry);
  }
  return days;
}

// The rules equivalent to the former env configuration (WORKDAYS_ONLY_SINCE,
// WEEKEND_CATCHUP_FROM, WORKDAY_PAUSES as parsed by parsePauses).
export function rulesFromLegacyConfig({ since, catchUpFrom = since, pauses = [] }) {
  if (!since) return [];
  return [
    {
      label: 'Weekends',
      kind: 'weekly',
      weekdays: [0, 6],
      startDate: catchUpFrom,
      endDate: null,
      mode: 'retroactive',
      effectiveDate: since
    },
    ...pauses.map(({ startMs, endMs }) => ({
      label: 'Holiday season',
      kind: 'range',
      weekdays: null,
      startDate: toDateString(startMs),
      endDate: toDateString(endMs),
      mode: 'forward',
      effectiveDate: toDateString(startMs)
    }))
  ];
}
