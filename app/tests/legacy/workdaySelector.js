// Reference copy of the env-configured workday mode that utils/schedule.js replaced.
// The tests use it as an oracle: rules derived from its config must select the same images.
import { getActivePhase, parsePauses, selectImageForDate } from '../../utils/imageSelector.js';

export { parsePauses };

function dateString(date) {
  return new Date(date).toISOString().split('T')[0];
}

// --- Workday-only mode (opt-in, see README) ---------------------------------
// Weekends and pause days show the last workday's image. Weekend images assigned between `catchUpFrom`
// and `since` (which nobody saw) are replayed first, one per workday. After
// that the schedule resumes where it stood on `since` and advances only on
// workdays ("virtual date"; pause days do not count) until it reaches a cumulative full-shuffle phase;
// from then on the real date is used again.
// TODO: Once the switch back to the real date has happened, remove the
// catch-up queue and the virtual timeline and keep only the weekend → Friday
// mapping.

const DAY_MS = 24 * 60 * 60 * 1000;
const END_OF_DAY_MS = DAY_MS - 1;
const workdayCaches = new Map();

function dayStartMs(value) {
  return Date.parse(dateString(value));
}

function msToDateString(ms) {
  return new Date(ms).toISOString().split('T')[0];
}

function isWeekend(dayMs) {
  const weekday = new Date(dayMs).getUTCDay();
  return weekday === 0 || weekday === 6;
}

// Pauses are inclusive [startMs, endMs] day ranges during which, like on
// weekends, the image does not advance.
function isPaused(dayMs, pauses) {
  return pauses.some(({ startMs, endMs }) => dayMs >= startMs && dayMs <= endMs);
}

function isWorkday(dayMs, pauses) {
  return !isWeekend(dayMs) && !isPaused(dayMs, pauses);
}

// Latest workday on or before `dayMs`.
function previousWorkdayMs(dayMs, pauses) {
  let resultMs = dayMs;
  while (!isWorkday(resultMs, pauses)) resultMs -= DAY_MS;
  return resultMs;
}

// Number of Mon–Fri days in [startMs, endMs) that are not paused.
function countWorkdays(startMs, endMs, pauses = []) {
  if (endMs <= startMs) return 0;
  const days = Math.round((endMs - startMs) / DAY_MS);
  let count = Math.floor(days / 7) * 5;
  for (let index = Math.floor(days / 7) * 7; index < days; index += 1) {
    if (!isWeekend(startMs + index * DAY_MS)) count += 1;
  }
  for (const pause of pauses) {
    for (let dayMs = Math.max(pause.startMs, startMs); dayMs <= Math.min(pause.endMs, endMs - DAY_MS); dayMs += DAY_MS) {
      if (!isWeekend(dayMs)) count -= 1;
    }
  }
  return count;
}


function imagesSignature(images) {
  return images
    .map((image) => `${image.id}@${image.fileCreatedAt}`)
    .sort()
    .join('|');
}

function getWorkdayCache(allImages, sinceMs, catchUpFromMs, pauses) {
  const pausesKey = pauses.map(({ startMs, endMs }) => `${startMs}-${endMs}`).join(',');
  const key = `${sinceMs}:${catchUpFromMs}:${pausesKey}:${imagesSignature(allImages)}`;
  let cache = workdayCaches.get(key);
  if (cache) return cache;

  const queue = [];
  for (let dayMs = catchUpFromMs; dayMs < sinceMs; dayMs += DAY_MS) {
    if (!isWeekend(dayMs)) continue;
    const selected = selectImageForDate(allImages, msToDateString(dayMs));
    if (selected) queue.push(selected);
  }
  const catchUpLength = queue.length;

  const toVirtualMs = (instantMs) => {
    const createdDayMs = dayStartMs(instantMs);
    if (createdDayMs < sinceMs) return instantMs;

    let baseDayMs = createdDayMs;
    let timeOfDayMs = instantMs - createdDayMs;
    if (!isWorkday(createdDayMs, pauses)) {
      baseDayMs = previousWorkdayMs(createdDayMs, pauses);
      timeOfDayMs = END_OF_DAY_MS;
      if (baseDayMs < sinceMs) return baseDayMs + timeOfDayMs;
    }

    const workdayIndex = countWorkdays(sinceMs, baseDayMs, pauses);
    if (workdayIndex < catchUpLength) return sinceMs - DAY_MS + END_OF_DAY_MS;
    return sinceMs + (workdayIndex - catchUpLength) * DAY_MS + timeOfDayMs;
  };

  const virtualImages = allImages.map((image) => ({
    ...image,
    fileCreatedAt: new Date(toVirtualMs(Date.parse(image.fileCreatedAt))).toISOString()
  }));

  cache = { queue, catchUpLength, virtualImages, switchIndex: null, checkedUntil: catchUpLength };
  workdayCaches.clear();
  workdayCaches.set(key, cache);
  return cache;
}

function virtualDateForIndex(sinceMs, cache, workdayIndex) {
  return msToDateString(sinceMs + (workdayIndex - cache.catchUpLength) * DAY_MS);
}

// First workday index after the catch-up at which the virtual schedule is in a
// cumulative phase. Each check only sees images available on that day, so later
// uploads cannot move an already reached switch point.
function hasSwitchedToRealDate(sinceMs, cache, workdayIndex) {
  if (cache.switchIndex !== null) return workdayIndex >= cache.switchIndex;

  for (let index = cache.checkedUntil; index <= workdayIndex; index += 1) {
    const phase = getActivePhase(cache.virtualImages, virtualDateForIndex(sinceMs, cache, index));
    if (phase?.activePhase.type === 'cumulative') {
      cache.switchIndex = index;
      return true;
    }
    cache.checkedUntil = index + 1;
  }
  return false;
}

export function selectWorkdayImageForDate(allImages, requestDate, { since, catchUpFrom = since, pauses = [] }) {
  const sinceMs = Date.parse(since);
  const catchUpFromMs = Date.parse(catchUpFrom);
  let requestedDayMs = dayStartMs(requestDate);

  if (requestedDayMs < sinceMs) return selectImageForDate(allImages, msToDateString(requestedDayMs));
  requestedDayMs = previousWorkdayMs(requestedDayMs, pauses);
  if (requestedDayMs < sinceMs) return selectImageForDate(allImages, msToDateString(requestedDayMs));

  const cache = getWorkdayCache(allImages, sinceMs, catchUpFromMs, pauses);
  const workdayIndex = countWorkdays(sinceMs, requestedDayMs, pauses);
  if (workdayIndex < cache.catchUpLength) return cache.queue[workdayIndex];

  if (hasSwitchedToRealDate(sinceMs, cache, workdayIndex)) {
    return selectImageForDate(allImages, msToDateString(requestedDayMs));
  }

  const selected = selectImageForDate(
    cache.virtualImages,
    virtualDateForIndex(sinceMs, cache, workdayIndex)
  );
  return selected && allImages.find((image) => image.id === selected.id);
}

// The first date on which the legacy mode had switched back to the real date
// (null if it never does before `untilDate`).
export function legacySwitchDate(allImages, { since, catchUpFrom = since, pauses = [] }, untilDate) {
  const sinceMs = Date.parse(since);
  const cache = getWorkdayCache(allImages, sinceMs, Date.parse(catchUpFrom), pauses);
  for (let dayMs = sinceMs; dayMs <= Date.parse(untilDate); dayMs += DAY_MS) {
    if (!isWorkday(dayMs, pauses)) continue;
    const workdayIndex = countWorkdays(sinceMs, dayMs, pauses);
    if (workdayIndex >= cache.catchUpLength && hasSwitchedToRealDate(sinceMs, cache, workdayIndex)) {
      return msToDateString(dayMs);
    }
  }
  return null;
}
