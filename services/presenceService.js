const { cacheClient } = require('../config/redis');
const { validateLocationSample } = require('../utils/geoUtils');
const AppError = require('../utils/AppError');
const logger = require('../utils/logger');

const PRESENCE_TTL_SECONDS = 15 * 60; // 15 minutes
const PRESENCE_MAX_AGE_MS = PRESENCE_TTL_SECONDS * 1000;
const MEMORY_MAX_ENTRIES = 5000;

// In-process fallback store used when Redis is unavailable or in unit tests
const memoryPresence = new Map();

function buildKey(tenantId, userId) {
    return `geo:presence:${String(tenantId)}:${String(userId)}`;
}

function pruneMemoryEntry(key) {
    const entry = memoryPresence.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
        memoryPresence.delete(key);
        return null;
    }
    return entry.payload;
}

function parsePresencePayload(raw) {
    if (!raw) return null;
    try {
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (!parsed || parsed.latitude == null || parsed.longitude == null) return null;
        if (parsed.recordedAt && Date.now() - parsed.recordedAt > PRESENCE_MAX_AGE_MS) {
            return null;
        }
        return parsed;
    } catch (_) {
        return null;
    }
}

/**
 * Store a user's validated device GPS sample in Redis (with bounded memory fallback).
 * Spoofed (mocked: true) pings are ALSO stored with mocked=true so an attempt to
 * fake location from home cannot bypass hybrid verification by omitting mocked.
 */
async function recordPresence(tenantId, userId, rawLocation, { allowMockedRecord = false } = {}) {
    if (!tenantId || !userId || !rawLocation) {
        throw new AppError('Tenant, user, and location are required.', 400);
    }

    const nowMs = Date.now();
    let payload;
    if (rawLocation.mocked && allowMockedRecord) {
        const lat = Number(rawLocation.latitude);
        const lon = Number(rawLocation.longitude);
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
            throw new AppError('Invalid GPS coordinates provided.', 400);
        }
        payload = {
            latitude: lat,
            longitude: lon,
            accuracy: rawLocation.accuracy != null ? Number(rawLocation.accuracy) : null,
            mocked: true,
            timestamp: rawLocation.timestamp ? Number(rawLocation.timestamp) : nowMs,
            recordedAt: nowMs,
        };
    } else {
        const check = validateLocationSample(rawLocation, {
            nowMs,
            maxAgeMs: PRESENCE_MAX_AGE_MS,
        });
        if (!check.ok) {
            throw new AppError(check.message, check.statusCode || 400);
        }
        payload = {
            ...check.location,
            recordedAt: nowMs,
        };
    }

    const key = buildKey(tenantId, userId);

    // Keep memory store bounded
    if (memoryPresence.size >= MEMORY_MAX_ENTRIES) {
        const firstKey = memoryPresence.keys().next().value;
        if (firstKey) memoryPresence.delete(firstKey);
    }
    memoryPresence.set(key, {
        payload,
        expiresAt: nowMs + PRESENCE_TTL_SECONDS * 1000,
    });

    if (cacheClient && cacheClient.status === 'ready') {
        try {
            await cacheClient.setex(key, PRESENCE_TTL_SECONDS, JSON.stringify(payload));
        } catch (err) {
            logger.warn({ err: err.message }, 'Redis presence write failed; kept in-memory fallback');
        }
    }

    return payload;
}

/**
 * Batch-fetch recent device GPS samples for a list of userIds in O(1) Redis MGET.
 * @returns {Promise<Map<string, Object>>}
 */
async function getUserLocations(tenantId, userIds) {
    const result = new Map();
    if (!tenantId || !Array.isArray(userIds) || userIds.length === 0) {
        return result;
    }

    const uniqueIds = [...new Set(userIds.map((id) => String(id)))];
    const keys = uniqueIds.map((uid) => buildKey(tenantId, uid));

    if (cacheClient && cacheClient.status === 'ready') {
        try {
            const values = await cacheClient.mget(...keys);
            uniqueIds.forEach((uid, idx) => {
                const parsed = parsePresencePayload(values[idx]);
                if (parsed) {
                    result.set(uid, parsed);
                } else {
                    const mem = pruneMemoryEntry(keys[idx]);
                    if (mem) result.set(uid, mem);
                }
            });
            return result;
        } catch (err) {
            logger.warn({ err: err.message }, 'Redis presence MGET failed; falling back to memory');
        }
    }

    uniqueIds.forEach((uid, idx) => {
        const mem = pruneMemoryEntry(keys[idx]);
        if (mem) result.set(uid, mem);
    });
    return result;
}

async function clearPresence(tenantId, userId) {
    const key = buildKey(tenantId, userId);
    memoryPresence.delete(key);
    if (cacheClient && cacheClient.status === 'ready') {
        try {
            await cacheClient.del(key);
        } catch (_) { /* ignore */ }
    }
}

function __clearMemoryPresenceForTests() {
    memoryPresence.clear();
}

module.exports = {
    PRESENCE_TTL_SECONDS,
    PRESENCE_MAX_AGE_MS,
    recordPresence,
    getUserLocations,
    clearPresence,
    __clearMemoryPresenceForTests,
};
