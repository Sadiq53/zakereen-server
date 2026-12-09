/**
 * ── Shared Hijri (Islamic) calendar engine — BACKEND MIRROR ─────────────────
 *
 * EXACT mirror of the mobile engine (`WeAreZakerin/app/src/lib/hijri.ts`).
 * Dawoodi Bohra fixed tabular calendar (al-Taqwim al-Misri): deterministic,
 * bidirectional, no moon sighting. Constants (anchor + leap set) are preserved
 * from the app's original calendar so mobile and server ALWAYS agree.
 *
 * Keep this in lockstep with the mobile file. If one changes, change both.
 */

const REF_MS = Date.UTC(2024, 6, 7); // 2024-07-07 (UTC) === 1 Moharrum 1446 AH
const REF_HIJRI_YEAR = 1446;
const MS_PER_DAY = 86400000;
// Dawoodi Bohra (Fatimid/Misri) leap-year set — NOT the Kuwaiti set.
// Verified: 2026-07-07 = 23 Moharrum 1448 (anchor 2024-07-07 = 1 Moharrum 1446).
const LEAP_YEARS = [2, 5, 8, 10, 13, 16, 19, 21, 24, 27, 29];
const CYCLE_DAYS = 10631;

const HIJRI_MONTHS = [
    'Moharrum-ul-Haram', 'Safar-ul-Muzaffar', 'Rabi-ul-Awwal', 'Rabi-ul-Aakhar',
    'Jamadal-Ula', 'Jamadal-Ukhra', 'Rajab-ul-Asab', 'Shaban-ul-Karim',
    'Ramadan-al-Moazzam', 'Shawwal-al-Mukarram', 'Zilqadatil-Haram', 'Zilhajjatil-Haram',
];

const isLeapHijriYear = (year) => LEAP_YEARS.includes(((year - 1) % 30) + 1);
const positionIsLeap = (pos) => LEAP_YEARS.includes(pos);
const getHijriMonthLengths = (year) =>
    [30, 29, 30, 29, 30, 29, 30, 29, 30, 29, 30, isLeapHijriYear(year) ? 30 : 29];
const hijriYearLength = (year) => (isLeapHijriYear(year) ? 355 : 354);

const hijriToAbsoluteDays = (year, month, day) => {
    const cycles = Math.floor((year - 1) / 30);
    const yearInCycle = (((year - 1) % 30) + 30) % 30;
    let days = cycles * CYCLE_DAYS;
    for (let pos = 1; pos <= yearInCycle; pos++) days += positionIsLeap(pos) ? 355 : 354;
    const ml = getHijriMonthLengths(year);
    for (let m = 0; m < month; m++) days += ml[m];
    return days + (day - 1);
};

const absoluteDaysToHijri = (abs) => {
    const cycles = Math.floor(abs / CYCLE_DAYS);
    let rem = abs - cycles * CYCLE_DAYS;
    let year = cycles * 30 + 1;
    for (;;) {
        const yl = hijriYearLength(year);
        if (rem < yl) break;
        rem -= yl;
        year += 1;
    }
    const ml = getHijriMonthLengths(year);
    let month = 0;
    while (rem >= ml[month]) { rem -= ml[month]; month += 1; }
    return { year, month, day: rem + 1, monthName: HIJRI_MONTHS[month] };
};

const REF_ABS = hijriToAbsoluteDays(REF_HIJRI_YEAR, 0, 1);

/** Gregorian → Hijri {year, month(0-indexed), day}. Returns null on invalid input. */
const gregorianToHijri = (input) => {
    const date = input instanceof Date ? input : new Date(input);
    const t = date.getTime();
    if (Number.isNaN(t)) return null;
    const daysSinceRef = Math.floor((t - REF_MS) / MS_PER_DAY);
    return absoluteDaysToHijri(REF_ABS + daysSinceRef);
};

/** Hijri (0-indexed month) → Gregorian Date. */
const hijriToGregorian = (year, month, day) =>
    new Date(REF_MS + (hijriToAbsoluteDays(year, month, day) - REF_ABS) * MS_PER_DAY);

module.exports = {
    HIJRI_MONTHS,
    isLeapHijriYear,
    getHijriMonthLengths,
    hijriYearLength,
    gregorianToHijri,
    hijriToGregorian,
    REF_HIJRI_YEAR,
};
