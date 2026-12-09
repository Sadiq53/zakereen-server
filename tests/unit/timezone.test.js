const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
    resolveOccasionTimestamps,
    getDayRangeInTimezone,
    getMonthRangeInTimezone,
    getYearRangeInTimezone,
} = require('../../utils/timezone');

test('resolveOccasionTimestamps converts YYYY-MM-DD + HH:mm in Asia/Kolkata to exact UTC', () => {
    const { start_at, ends_at } = resolveOccasionTimestamps('2026-12-11', '20:30', 120, 'Asia/Kolkata');
    assert.equal(start_at.toISOString(), '2026-12-11T15:00:00.000Z');
    assert.equal(ends_at.toISOString(), '2026-12-11T17:00:00.000Z');
});

test('resolveOccasionTimestamps handles UTC midnight boundary cleanly in Asia/Kolkata', () => {
    const { start_at } = resolveOccasionTimestamps('2026-12-11', '01:15', 60, 'Asia/Kolkata');
    assert.equal(start_at.toISOString(), '2026-12-10T19:45:00.000Z');
});

test('getDayRangeInTimezone spans exact 24h in Asia/Kolkata', () => {
    const range = getDayRangeInTimezone('2026-12-11', 'Asia/Kolkata');
    assert.equal(range.start.toISOString(), '2026-12-10T18:30:00.000Z');
    assert.equal(range.end.toISOString(), '2026-12-11T18:30:00.000Z');
});

test('getMonthRangeInTimezone and getYearRangeInTimezone compute exact IST boundaries', () => {
    const m = getMonthRangeInTimezone('2026-12', 'Asia/Kolkata');
    assert.equal(m.start.toISOString(), '2026-11-30T18:30:00.000Z');
    assert.equal(m.end.toISOString(), '2026-12-31T18:30:00.000Z');

    const y = getYearRangeInTimezone('2026', 'Asia/Kolkata');
    assert.equal(y.start.toISOString(), '2025-12-31T18:30:00.000Z');
    assert.equal(y.end.toISOString(), '2026-12-31T18:30:00.000Z');
});
