/**
 * Unit tests for the shared Dawoodi Bohra (Fatimid/Misri) Hijri engine.
 * Pure math — no DB, no server.
 *
 * Ground truths (user-verified against the community calendar):
 *   2024-07-07 (UTC) === 1 Moharram-ul-Haram 1446
 *   2026-07-07 (UTC) === 23 Moharram-ul-Haram 1448
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
    HIJRI_MONTHS,
    isLeapHijriYear,
    getHijriMonthLengths,
    hijriYearLength,
    gregorianToHijri,
    hijriToGregorian,
} = require('../../utils/hijri');

const utc = (y, m, d) => new Date(Date.UTC(y, m, d));

test('anchor date: 2024-07-07 is 1 Moharram 1446', () => {
    const h = gregorianToHijri(utc(2024, 6, 7));
    assert.deepEqual({ year: h.year, month: h.month, day: h.day }, { year: 1446, month: 0, day: 1 });
    assert.equal(h.monthName, 'Moharrum-ul-Haram');
});

test('user-verified date: 2026-07-07 is 23 Moharram 1448', () => {
    const h = gregorianToHijri(utc(2026, 6, 7));
    assert.deepEqual({ year: h.year, month: h.month, day: h.day }, { year: 1448, month: 0, day: 23 });
});

test('hijriToGregorian inverts the verified date', () => {
    const g = hijriToGregorian(1448, 0, 23);
    assert.equal(g.getTime(), utc(2026, 6, 7).getTime());
});

test('round-trip is invertible across ±1500 days from the anchor', () => {
    for (let offset = -1500; offset <= 1500; offset += 13) {
        const g = new Date(Date.UTC(2024, 6, 7) + offset * 86400000);
        const h = gregorianToHijri(g);
        const back = hijriToGregorian(h.year, h.month, h.day);
        assert.equal(back.getTime(), g.getTime(), `offset ${offset}: ${g.toISOString()} → ${JSON.stringify(h)} → ${back.toISOString()}`);
    }
});

test('day never exceeds the month length; month index 0-11', () => {
    for (let offset = 0; offset <= 3000; offset += 7) {
        const h = gregorianToHijri(new Date(Date.UTC(2024, 6, 7) + offset * 86400000));
        assert.ok(h.month >= 0 && h.month <= 11);
        const lengths = getHijriMonthLengths(h.year);
        assert.ok(h.day >= 1 && h.day <= lengths[h.month], `day ${h.day} exceeds month ${h.month} length ${lengths[h.month]} in ${h.year}`);
    }
});

test('Fatimid leap-year set: 11 leap years per 30-year cycle, correct positions', () => {
    const FATIMID = [2, 5, 8, 10, 13, 16, 19, 21, 24, 27, 29];
    // Kuwaiti positions that differ (7, 26 leap in Kuwaiti but NOT Fatimid; 8, 27 are Fatimid)
    for (let pos = 1; pos <= 30; pos++) {
        const year = 1440 - ((1440 - 1) % 30) + (pos - 1); // year at this cycle position
        assert.equal(isLeapHijriYear(year), FATIMID.includes(pos), `cycle position ${pos}`);
    }
});

test('year length = sum of month lengths (354 common / 355 kabisa)', () => {
    for (let y = 1440; y <= 1470; y++) {
        const sum = getHijriMonthLengths(y).reduce((a, b) => a + b, 0);
        assert.equal(sum, hijriYearLength(y));
        assert.equal(sum, isLeapHijriYear(y) ? 355 : 354);
    }
});

test('month names: 12 Bohra names, Moharram first, Zilhajj last', () => {
    assert.equal(HIJRI_MONTHS.length, 12);
    assert.equal(HIJRI_MONTHS[0], 'Moharrum-ul-Haram');
    assert.equal(HIJRI_MONTHS[11], 'Zilhajjatil-Haram');
});

test('consecutive days never skip or repeat Hijri days', () => {
    let prev = gregorianToHijri(utc(2025, 0, 1));
    for (let i = 1; i <= 800; i++) {
        const cur = gregorianToHijri(new Date(Date.UTC(2025, 0, 1) + i * 86400000));
        const prevLen = getHijriMonthLengths(prev.year)[prev.month];
        const expected =
            prev.day < prevLen
                ? { year: prev.year, month: prev.month, day: prev.day + 1 }
                : prev.month < 11
                    ? { year: prev.year, month: prev.month + 1, day: 1 }
                    : { year: prev.year + 1, month: 0, day: 1 };
        assert.deepEqual({ year: cur.year, month: cur.month, day: cur.day }, expected, `day offset ${i}`);
        prev = cur;
    }
});

test('invalid input returns null', () => {
    assert.equal(gregorianToHijri('not-a-date'), null);
});

test('mobile engine (lib/hijri.ts) constants match the backend mirror', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const mobile = fs.readFileSync(
        path.join(__dirname, '..', '..', '..', 'WeAreZakerin', 'app', 'src', 'lib', 'hijri.ts'),
        'utf8'
    );
    assert.match(mobile, /Date\.UTC\(2024,\s*6,\s*7\)/, 'mobile anchor must be 2024-07-07');
    assert.match(mobile, /\[2,\s*5,\s*8,\s*10,\s*13,\s*16,\s*19,\s*21,\s*24,\s*27,\s*29\]/, 'mobile leap set must be Fatimid');
});
