const Redis = require('ioredis');
const logger = require('../utils/logger');
require('dotenv').config();

/**
 * Resolves the Redis connection URL and TLS settings from environment variables.
 *
 * Supports:
 *   - Full connection URL via REDIS_URL (redis:// or rediss://), with optional
 *     REDIS_PORT override/defaulting.
 *   - Discrete host/port via REDIS_HOST + REDIS_PORT (+ optional REDIS_USERNAME,
 *     REDIS_PASSWORD, REDIS_TLS).
 */
function resolveRedisConfig() {
    const port = process.env.REDIS_PORT ? String(process.env.REDIS_PORT).trim() : '6379';
    const rawUrl = process.env.REDIS_URL ? process.env.REDIS_URL.trim() : '';

    if (rawUrl) {
        const parsed = new URL(rawUrl);
        if (process.env.REDIS_PORT && process.env.REDIS_PORT.trim() !== '') {
            parsed.port = port;
        } else if (!parsed.port) {
            parsed.port = port;
        }
        const isTls = parsed.protocol === 'rediss:' || process.env.REDIS_TLS === 'true';
        return { url: parsed.toString(), isTls };
    }

    const host = process.env.REDIS_HOST ? process.env.REDIS_HOST.trim() : '127.0.0.1';
    const isTls = process.env.REDIS_TLS === 'true';
    const scheme = isTls ? 'rediss' : 'redis';
    const username = process.env.REDIS_USERNAME ? encodeURIComponent(process.env.REDIS_USERNAME) : '';
    const password = process.env.REDIS_PASSWORD ? encodeURIComponent(process.env.REDIS_PASSWORD) : '';

    let auth = '';
    if (username && password) {
        auth = `${username}:${password}@`;
    } else if (password) {
        auth = `:${password}@`;
    }

    return {
        url: `${scheme}://${auth}${host}:${port}`,
        isTls,
    };
}

const { url: REDIS_URL, isTls } = resolveRedisConfig();

const baseOptions = {
    keepAlive: 10000, // Keep managed TLS sockets alive across idle periods
    connectTimeout: 10000,
    enableReadyCheck: true,
    retryStrategy(times) {
        return Math.min(times * 100, 3000);
    },
    reconnectOnError(err) {
        const msg = err && err.message ? err.message : '';
        return msg.includes('READONLY') || msg.includes('ECONNRESET') || msg.includes('ETIMEDOUT');
    },
    ...(isTls
        ? {
            tls: {
                rejectUnauthorized: process.env.REDIS_TLS_REJECT_UNAUTHORIZED !== 'false',
            },
        }
        : {}),
};

function createRedisClient(label, extraOptions = {}) {
    try {
        const client = new Redis(REDIS_URL, {
            ...baseOptions,
            ...extraOptions,
        });

        client.on('error', (err) => {
            logger.error({ err: err.message }, `Redis (${label}) connection error`);
        });

        client.on('connect', () => {
            logger.info(`✅ Connected to Redis (${label})`);
        });

        return client;
    } catch (error) {
        logger.error({ err: error }, `Failed to initialize Redis (${label}) client`);
        return null;
    }
}

const cacheClient = createRedisClient('cache', { maxRetriesPerRequest: 3 });
const bullClient = createRedisClient('BullMQ', { maxRetriesPerRequest: null });

async function closeRedisClients() {
    const clients = [cacheClient, bullClient].filter(Boolean);
    await Promise.all(
        clients.map(async (c) => {
            try {
                if (c.status !== 'end') {
                    await c.quit();
                }
            } catch (_) {
                c.disconnect();
            }
        })
    );
}

module.exports = {
    cacheClient,
    bullClient,
    resolveRedisConfig,
    createRedisClient,
    closeRedisClients,
};
