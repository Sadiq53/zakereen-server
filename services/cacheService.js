const { cacheClient: redisClient } = require('../config/redis');
const logger = require('../utils/logger');

const TENANT_VERSION_KEY = (tenantId) => `cache:ver:tenant:${tenantId}`;
const GLOBAL_VERSION_KEY = 'cache:ver:global';

class CacheService {
    async get(key) {
        if (!redisClient) return null;
        try {
            const data = await redisClient.get(key);
            return data ? JSON.parse(data) : null;
        } catch (error) {
            logger.error(`Redis GET error for key ${key}:`, error.message);
            return null;
        }
    }

    async set(key, data, ttlSeconds = 300) {
        if (!redisClient) return;
        try {
            await redisClient.setex(key, ttlSeconds, JSON.stringify(data));
        } catch (error) {
            logger.error(`Redis SET error for key ${key}:`, error.message);
        }
    }

    async getTenantVersion(tenantId) {
        if (!redisClient || !tenantId) return '0';
        try {
            const ver = await redisClient.get(TENANT_VERSION_KEY(tenantId));
            return ver || '0';
        } catch (error) {
            logger.error(`Redis version GET error for tenant ${tenantId}:`, error.message);
            return '0';
        }
    }

    async getGlobalVersion() {
        if (!redisClient) return '0';
        try {
            const ver = await redisClient.get(GLOBAL_VERSION_KEY);
            return ver || '0';
        } catch (error) {
            logger.error('Redis global version GET error:', error.message);
            return '0';
        }
    }

    /**
     * Build a version-scoped tenant cache key so a single O(1) INCR invalidates
     * all parameterized variants (e.g. arbitrary limits or date ranges).
     */
    async tenantKey(tenantId, suffix) {
        if (!tenantId) {
            const gVer = await this.getGlobalVersion();
            return `cache:global:v${gVer}:${suffix}`;
        }
        const tVer = await this.getTenantVersion(tenantId);
        return `cache:tenant:${tenantId}:v${tVer}:${suffix}`;
    }

    async globalKey(suffix) {
        const gVer = await this.getGlobalVersion();
        return `cache:global:v${gVer}:${suffix}`;
    }

    /**
     * O(1) tenant cache invalidation using monotonic version counter + legacy key cleanup.
     */
    async invalidateTenant(tenantId) {
        if (!redisClient || !tenantId) return;
        try {
            await redisClient.incr(TENANT_VERSION_KEY(tenantId));
        } catch (error) {
            logger.error(`Redis tenant invalidation error for ${tenantId}:`, error.message);
        }
    }

    /**
     * O(1) global cache invalidation using monotonic version counter.
     */
    async invalidateGlobal() {
        if (!redisClient) return;
        try {
            await redisClient.incr(GLOBAL_VERSION_KEY);
        } catch (error) {
            logger.error('Redis global invalidation error:', error.message);
        }
    }
}

module.exports = new CacheService();
