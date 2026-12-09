const MAX_ACCEPTABLE_GPS_ACCURACY_METERS = 200;
const ACCURACY_SLACK_MAX_INPUT_METERS = 60;
const ACCURACY_SLACK_CAP_METERS = 25;
const DEFAULT_GEOFENCE_RADIUS_METERS = 150;
const MAX_CLOCK_SKEW_MS = 2 * 60 * 1000;

/**
 * Calculates the distance between two geographical points using the Haversine formula.
 * @param {number} lat1
 * @param {number} lon1
 * @param {number} lat2
 * @param {number} lon2
 * @returns {number|null} Distance in meters
 */
function getDistanceInMeters(lat1, lon1, lat2, lon2) {
    if (
        lat1 == null || lon1 == null || lat2 == null || lon2 == null ||
        !Number.isFinite(Number(lat1)) || !Number.isFinite(Number(lon1)) ||
        !Number.isFinite(Number(lat2)) || !Number.isFinite(Number(lon2))
    ) {
        return null;
    }
    const nLat1 = Number(lat1);
    const nLon1 = Number(lon1);
    const nLat2 = Number(lat2);
    const nLon2 = Number(lon2);
    const R = 6371000; // Radius of the earth in meters
    const dLat = deg2rad(nLat2 - nLat1);
    const dLon = deg2rad(nLon2 - nLon1);
    const a =
        Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos(deg2rad(nLat1)) * Math.cos(deg2rad(nLat2)) *
        Math.sin(dLon / 2) * Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c; // Distance in meters
}

function deg2rad(deg) {
    return deg * (Math.PI / 180);
}

/**
 * Parse a location timestamp (ms or ISO string) into epoch milliseconds.
 * Returns null if missing or invalid.
 */
function parseLocationTimestamp(ts) {
    if (ts == null || ts === '') return null;
    if (typeof ts === 'number') {
        return Number.isFinite(ts) ? ts : null;
    }
    const parsed = new Date(ts).getTime();
    return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Validate a coordinate payload for completeness, non-mocked status, accuracy, and freshness.
 */
function validateLocationSample(loc, { nowMs = Date.now(), maxAgeMs = 5 * 60 * 1000 } = {}) {
    if (!loc || loc.latitude == null || loc.longitude == null) {
        return {
            ok: false,
            statusCode: 400,
            reason: 'LOCATION_REQUIRED',
            message: 'Location is required to mark attendance for this event.',
        };
    }

    const lat = Number(loc.latitude);
    const lon = Number(loc.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
        return {
            ok: false,
            statusCode: 400,
            reason: 'INVALID_COORDINATES',
            message: 'Invalid GPS coordinates provided.',
        };
    }

    if (loc.mocked) {
        return {
            ok: false,
            statusCode: 403,
            reason: 'MOCK_LOCATION',
            message: 'Mock location detected. Attendance denied.',
        };
    }

    const tsMs = parseLocationTimestamp(loc.timestamp);
    if (tsMs !== null) {
        if (nowMs - tsMs > maxAgeMs) {
            return {
                ok: false,
                statusCode: 400,
                reason: 'STALE_LOCATION',
                message: 'Location data is too old. Please try again.',
            };
        }
        if (tsMs - nowMs > MAX_CLOCK_SKEW_MS) {
            return {
                ok: false,
                statusCode: 400,
                reason: 'INVALID_TIMESTAMP',
                message: 'Location timestamp is invalid.',
            };
        }
    }

    const accuracy = loc.accuracy != null && Number.isFinite(Number(loc.accuracy))
        ? Number(loc.accuracy)
        : null;
    if (accuracy !== null && accuracy > MAX_ACCEPTABLE_GPS_ACCURACY_METERS) {
        return {
            ok: false,
            statusCode: 400,
            reason: 'LOW_GPS_ACCURACY',
            message: `GPS accuracy too low (${Math.round(accuracy)}m). Please move to an open area or enable high-accuracy location.`,
        };
    }

    return {
        ok: true,
        location: {
            latitude: lat,
            longitude: lon,
            accuracy,
            mocked: false,
            timestamp: tsMs ?? nowMs,
        },
    };
}

/**
 * Verify a validated location sample against an occasion's geofence.
 * Bounded indoor GPS accuracy slack prevents false rejections right on the boundary
 * without letting coarse cell-tower fixes pass.
 */
function evaluateGeofence(occasion, loc) {
    const baseRadius = Number(occasion?.geofenceRadius) > 0
        ? Number(occasion.geofenceRadius)
        : DEFAULT_GEOFENCE_RADIUS_METERS;

    const distance = getDistanceInMeters(
        occasion?.latitude,
        occasion?.longitude,
        loc?.latitude,
        loc?.longitude
    );

    if (distance === null) {
        return {
            ok: false,
            statusCode: 400,
            reason: 'LOCATION_REQUIRED',
            distance: null,
            maxDistance: baseRadius,
            message: 'Unable to calculate distance from event location.',
        };
    }

    const accuracy = loc.accuracy != null && Number.isFinite(Number(loc.accuracy))
        ? Number(loc.accuracy)
        : null;
    const accuracySlack = accuracy !== null && accuracy > 0 && accuracy <= ACCURACY_SLACK_MAX_INPUT_METERS
        ? Math.min(accuracy, ACCURACY_SLACK_CAP_METERS)
        : 0;
    const effectiveRadius = baseRadius + accuracySlack;

    if (distance > effectiveRadius) {
        return {
            ok: false,
            statusCode: 403,
            reason: 'OUTSIDE_GEOFENCE',
            distance: Math.round(distance),
            maxDistance: baseRadius,
            message: `Outside the allowed attendance area. Distance: ${Math.round(distance)}m (Max: ${baseRadius}m).`,
        };
    }

    return {
        ok: true,
        distance: Math.round(distance),
        maxDistance: baseRadius,
    };
}

module.exports = {
    getDistanceInMeters,
    validateLocationSample,
    evaluateGeofence,
    DEFAULT_GEOFENCE_RADIUS_METERS,
};
