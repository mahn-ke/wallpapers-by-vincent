import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePauses, selectImageForDate } from '../utils/imageSelector.js';
import { rulesFromLegacyConfig, scheduleForRange, selectScheduledImage } from '../utils/schedule.js';
import { legacySwitchDate, selectWorkdayImageForDate } from './legacy/workdaySelector.js';

const DAY = 24 * 60 * 60 * 1000;
const day = (date, offset = 0) => new Date(Date.parse(date) + offset * DAY).toISOString().split('T')[0];
const daysFrom = (start, count) => Array.from({ length: count }, (_, offset) => day(start, offset));
const daysUntil = (start, end) => daysFrom(start, (Date.parse(end) - Date.parse(start)) / DAY + 1);
const isWeekend = (date) => [0, 6].includes(new Date(date).getUTCDay());
const batch = (name, count, createdAt) =>
  Array.from({ length: count }, (_, index) => ({ id: `${name}_${index}`, fileCreatedAt: createdAt }));
const ids = (images, rules, dates) => dates.map((date) => selectScheduledImage(images, rules, date)?.id);

// Shaped like teamsbg: uploads before, during the weekend catch-up, on a
// weekend, during the holiday pause and after it.
const album = [
  ...batch('jun', 8, '2025-06-01T10:00:00Z'),
  ...batch('sep', 5, '2025-09-10T18:30:00Z'),
  ...batch('dec', 4, '2025-12-20T09:00:00Z'),
  ...batch('mar', 6, '2026-03-02T07:15:00Z'),
  ...batch('nov', 3, '2026-11-25T12:00:00Z'),
  ...batch('hol', 2, '2026-12-19T15:00:00Z'),
  ...batch('feb', 5, '2027-02-03T08:00:00Z'),
  ...batch('sat', 2, '2027-03-06T08:00:00Z')
];
const legacyConfig = { since: '2026-11-23', catchUpFrom: '2025-12-16', pauses: parsePauses('2026-12-17..2027-01-03') };
const legacyRules = rulesFromLegacyConfig(legacyConfig);

test('rules derived from the legacy config select the same images up to the legacy switch back', () => {
  const switchDate = legacySwitchDate(album, legacyConfig, '2028-12-31');
  assert.ok(switchDate && switchDate > '2027-03-01', `switch date ${switchDate}`);
  const dates = daysUntil('2025-11-01', switchDate);
  assert.deepEqual(
    ids(album, legacyRules, dates),
    dates.map((date) => selectWorkdayImageForDate(album, date, legacyConfig)?.id)
  );
  // With no later uploads every phase after the switch is cumulative, so weekends skip like before.
  const noLaterUploads = album.filter((image) => image.fileCreatedAt < switchDate);
  const after = daysFrom(switchDate, 120);
  assert.deepEqual(
    ids(noLaterUploads, legacyRules, after),
    after.map((date) => selectWorkdayImageForDate(noLaterUploads, date, legacyConfig)?.id)
  );
});

test('the holiday pause repeats Dec 16 and continues on Jan 4 with the former Dec 17 image', () => {
  const withoutPause = rulesFromLegacyConfig({ ...legacyConfig, pauses: [] });
  const dec16 = selectScheduledImage(album, legacyRules, '2026-12-16').id;
  for (const date of daysUntil('2026-12-17', '2027-01-03')) {
    assert.equal(selectScheduledImage(album, legacyRules, date).id, dec16);
  }
  assert.equal(selectScheduledImage(album, legacyRules, '2027-01-04').id, selectScheduledImage(album, withoutPause, '2026-12-17').id);
});

test('without rules every day is the real date', () => {
  const dates = daysFrom('2025-05-01', 900);
  assert.deepEqual(ids(album, [], dates), dates.map((date) => selectImageForDate(album, date)?.id));
  assert.deepEqual(
    scheduleForRange(album, [], '2026-12-01', '2027-01-31').map(({ asset }) => asset?.id),
    daysUntil('2026-12-01', '2027-01-31').map((date) => selectImageForDate(album, date)?.id)
  );
});

// Single batch long ago: every phase is cumulative.
const settled = batch('old', 30, '2024-01-01T00:00:00Z');
const fridays = (mode) => ({ label: 'Fridays', kind: 'weekly', weekdays: [5], startDate: '2027-01-01', endDate: null, mode, effectiveDate: '2027-01-11' });

test('retroactive rules replay the images of covered past days first (variant A)', () => {
  const real = (date) => selectImageForDate(settled, date).id;
  const rules = [fridays('retroactive')];
  for (const date of daysUntil('2026-12-20', '2027-01-10')) {
    assert.equal(selectScheduledImage(settled, rules, date).id, real(date));
  }
  const days = scheduleForRange(settled, rules, '2027-01-11', '2027-01-15');
  assert.deepEqual(days.map(({ kind }) => kind), ['replay', 'replay', 'real', 'real', 'break']);
  assert.deepEqual(days.map(({ asset }) => asset.id), [real('2027-01-01'), real('2027-01-08'), real('2027-01-13'), real('2027-01-14'), real('2027-01-14')]);
});

test('forward rules ignore covered past days and only break from their effective date', () => {
  const real = (date) => selectImageForDate(settled, date).id;
  const days = scheduleForRange(settled, [fridays('forward')], '2027-01-07', '2027-01-18');
  // Fri Jan 8 is in the past and stays; Fri Jan 15 repeats Thursday and, as
  // the schedule is cumulative, Saturday is back on the real date.
  assert.deepEqual(days.map(({ asset }) => asset.id), [
    ...daysUntil('2027-01-07', '2027-01-14').map(real),
    real('2027-01-14'),
    ...daysUntil('2027-01-16', '2027-01-18').map(real)
  ]);
  assert.deepEqual(days.map(({ kind }) => kind).filter((kind) => kind !== 'real'), ['break']);
});

test('a break during a cumulative phase skips, during an introduction it shifts until cumulative', () => {
  const weekend = [{ label: 'Weekends', kind: 'weekly', weekdays: [0, 6], startDate: '2027-01-01', endDate: null, mode: 'forward', effectiveDate: '2027-01-01' }];
  // Cumulative: Monday shows the real date again.
  assert.equal(selectScheduledImage(settled, weekend, '2027-01-11').id, selectImageForDate(settled, '2027-01-11').id);

  // A batch of 6 uploaded on Wed 2027-01-06 is introduced on six consecutive real dates.
  const images = [...settled, ...batch('new', 6, '2027-01-06T09:00:00Z')];
  const days = scheduleForRange(images, weekend, '2027-01-06', '2027-01-29');
  const introduced = days.filter(({ kind }) => kind !== 'break').map(({ asset }) => asset.id).filter((id) => id.startsWith('new_'));
  assert.equal(new Set(introduced).size, 6, 'every new image is shown once, none skipped by the weekend');
  const last = days.at(-1);
  assert.equal(last.kind, 'real', 'back on the real date once the introduction is through');
  assert.equal(last.asset.id, selectImageForDate(images, last.date).id);
});

test('adding a rule never changes days before its effective date', () => {
  const before = ids(album, legacyRules, daysUntil('2026-11-01', '2027-03-31'));
  const extra = { label: 'Fridays', kind: 'weekly', weekdays: [5], startDate: '2026-01-01', endDate: null, mode: 'retroactive', effectiveDate: '2027-02-01' };
  const after = ids(album, [...legacyRules, extra], daysUntil('2026-11-01', '2027-03-31'));
  const cut = daysUntil('2026-11-01', '2027-03-31').indexOf('2027-02-01');
  assert.deepEqual(after.slice(0, cut), before.slice(0, cut));
  assert.notDeepEqual(after.slice(cut), before.slice(cut));
});

test('uploads during breaks and replays appear on the next workday at the earliest', () => {
  for (const { date, asset } of scheduleForRange(album, legacyRules, '2026-11-01', '2027-06-30')) {
    if (!asset) continue;
    assert.ok(asset.fileCreatedAt < date, `${asset.id} (uploaded ${asset.fileCreatedAt}) shown on ${date}`);
  }
});

test('invalid rules are rejected', () => {
  const base = { label: 'x', kind: 'range', startDate: '2027-01-01', endDate: '2027-01-02', mode: 'forward', effectiveDate: '2027-01-01' };
  assert.throws(() => selectScheduledImage(album, [{ ...base, endDate: null }], '2027-01-01'));
  assert.throws(() => selectScheduledImage(album, [{ ...base, endDate: '2026-12-31' }], '2027-01-01'));
  assert.throws(() => selectScheduledImage(album, [{ ...base, mode: 'sometimes' }], '2027-01-01'));
  assert.throws(() => selectScheduledImage(album, [{ ...base, kind: 'weekly', weekdays: [7] }], '2027-01-01'));
});
