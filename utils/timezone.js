const AppError = require('./AppError');

const DEFAULT_TIMEZONE = 'Asia/Kolkata';

function normalizeTimeZone(tz) {
    if (!tz) return DEFAULT_TIMEZONE;
    try {
        Intl.DateTimeFormat('en-US', { timeZone: tz });
        return tz;
    } catch (_) {
        return DEFAULT_TIMEZONE;
    }
}

/**
 * Returns the offset in milliseconds (`localAsUtc - instantUtc`) for a given
 * UTC instant in the target IANA timezone.
 */
function getTimezoneOffsetMs(date, timeZone) {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
    }).formatToParts(date);

    const map = Object.create(null);
    for (const p of parts) {
        if (p.type !== 'literal') map[p.type] = p.value;
    }

    const asUtc = Date.UTC(
        Number(map.year),
        Number(map.month) - 1,
        Number(map.day),
        Number(map.hour) % 24,
        Number(map.minute),
        Number(map.second)
    );
    return asUtc - date.getTime();
}

/**
 * Converts a wall-clock date/time in `timeZone` into a UTC `Date`.
 */
function zonedDateTimeToUtc(year, month1Based, day, hour = 0, minute = 0, second = 0, timeZone = DEFAULT_TIMEZONE) {
    const tz = normalizeTimeZone(timeZone);
    const utcGuess = Date.UTC(year, month1Based - 1, day, hour, minute, second, 0);
    const offset1 = getTimezoneOffsetMs(new Date(utcGuess), tz);
    const candidate = new Date(utcGuess - offset1);
    const offset2 = getTimezoneOffsetMs(candidate, tz);
    return offset1 === offset2 ? candidate : new Date(utcGuess - offset2);
}

/**
 * Extracts { year, month (1..12), day } of an instant in `timeZone`.
 */
function getZonedDateParts(date, timeZone = DEFAULT_TIMEZONE) {
    const tz = normalizeTimeZone(timeZone);
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
    }).formatToParts(date);

    const map = Object.create(null);
    for (const p of parts) {
        if (p.type !== 'literal') map[p.type] = p.value;
    }
    return {
        year: Number(map.year),
        month: Number(map.month),
        day: Number(map.day),
        hour: Number(map.hour) % 24,
        minute: Number(map.minute),
    };
}

/**
 * Combines `start_at` and `time` in the tenant's configured timezone into UTC
 * `{ start_at, ends_at }` Date objects, independent of the host OS timezone.
 */
function resolveOccasionTimestamps(startAtInput, timeInput, durationMinutes = 180, timeZone = DEFAULT_TIMEZONE) {
    const tz = normalizeTimeZone(timeZone);
    let year, month, day;

    if (typeof startAtInput === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(startAtInput.trim())) {
        const [y, m, d] = startAtInput.trim().split('-').map(Number);
        year = y;
        month = m;
        day = d;
    } else {
        const parsedStart = new Date(startAtInput);
        if (isNaN(parsedStart.getTime())) {
            throw new AppError('Invalid start_at date', 400);
        }
        const parts = getZonedDateParts(parsedStart, tz);
        year = parts.year;
        month = parts.month;
        day = parts.day;
    }

    let hour, minute;
    if (typeof timeInput === 'string' && /^\d{1,2}:\d{2}$/.test(timeInput.trim())) {
        const [h, m] = timeInput.trim().split(':').map(Number);
        if (h < 0 || h > 23 || m < 0 || m > 59) {
            throw new AppError('Invalid time format. Hours must be 0-23 and minutes 0-59', 400);
        }
        hour = h;
        minute = m;
    } else {
        const parsedTime = new Date(timeInput);
        if (isNaN(parsedTime.getTime())) {
            throw new AppError('Invalid time format. Use ISO string or HH:mm', 400);
        }
        const tParts = getZonedDateParts(parsedTime, tz);
        hour = tParts.hour;
        minute = tParts.minute;
    }

    const start_at = zonedDateTimeToUtc(year, month, day, hour, minute, 0, tz);
    const duration = Number(durationMinutes) || 180;
    const ends_at = new Date(start_at.getTime() + duration * 60 * 1000);

    if (ends_at <= start_at) {
        throw new AppError('Ends time must be after start time', 400);
    }

    return { start_at, ends_at };
}

function getDayRangeInTimezone(dateInput, timeZone = DEFAULT_TIMEZONE) {
    const tz = normalizeTimeZone(timeZone);
    let year, month, day;
    if (typeof dateInput === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateInput.trim())) {
        [year, month, day] = dateInput.trim().split('-').map(Number);
    } else {
        const parsed = new Date(dateInput);
        if (isNaN(parsed.getTime())) return null;
        const p = getZonedDateParts(parsed, tz);
        year = p.year;
        month = p.month;
        day = p.day;
    }
    const start = zonedDateTimeToUtc(year, month, day, 0, 0, 0, tz);
    const nextDay = new Date(Date.UTC(year, month - 1, day + 1));
    const end = zonedDateTimeToUtc(
        nextDay.getUTCFullYear(),
        nextDay.getUTCMonth() + 1,
        nextDay.getUTCDate(),
        0,
        0,
        0,
        tz
    );
    return { start, end };
}

function getMonthRangeInTimezone(monthInput, timeZone = DEFAULT_TIMEZONE) {
    const tz = normalizeTimeZone(timeZone);
    let year, month;
    if (typeof monthInput === 'string' && /^\d{4}-\d{2}$/.test(monthInput.trim())) {
        [year, month] = monthInput.trim().split('-').map(Number);
    } else {
        const parsed = new Date(monthInput);
        if (isNaN(parsed.getTime())) return null;
        const p = getZonedDateParts(parsed, tz);
        year = p.year;
        month = p.month;
    }
    const start = zonedDateTimeToUtc(year, month, 1, 0, 0, 0, tz);
    const nextMonthYear = month === 12 ? year + 1 : year;
    const nextMonth = month === 12 ? 1 : month + 1;
    const end = zonedDateTimeToUtc(nextMonthYear, nextMonth, 1, 0, 0, 0, tz);
    return { start, end };
}

function getYearRangeInTimezone(yearInput, timeZone = DEFAULT_TIMEZONE) {
    const year = parseInt(yearInput, 10);
    if (isNaN(year)) return null;
    const tz = normalizeTimeZone(timeZone);
    const start = zonedDateTimeToUtc(year, 1, 1, 0, 0, 0, tz);
    const end = zonedDateTimeToUtc(year + 1, 1, 1, 0, 0, 0, tz);
    return { start, end };
}

module.exports = {
    DEFAULT_TIMEZONE,
    normalizeTimeZone,
    zonedDateTimeToUtc,
    getZonedDateParts,
    resolveOccasionTimestamps,
    getDayRangeInTimezone,
    getMonthRangeInTimezone,
    getYearRangeInTimezone,
};
