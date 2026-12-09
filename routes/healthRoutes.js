const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const redisClient = require('../utils/redisClient');
const logger = require('../utils/logger');

const BOOT_TIME = Date.now();

router.get('/liveness', (req, res) => {
    res.status(200).json({ status: 'OK' });
});

router.get('/', async (req, res) => {
    let isHealthy = true;

    const memoryUsage = process.memoryUsage();
    const memoryMB = {
        rss: Math.round(memoryUsage.rss / 1024 / 1024),
        heapTotal: Math.round(memoryUsage.heapTotal / 1024 / 1024),
        heapUsed: Math.round(memoryUsage.heapUsed / 1024 / 1024),
        external: Math.round(memoryUsage.external / 1024 / 1024),
    };

    const diagnostics = {
        uptimeSeconds: Math.floor((Date.now() - BOOT_TIME) / 1000),
        memoryMB,
        database: 'UNKNOWN',
        cache: 'UNKNOWN',
    };

    const dbState = mongoose.connection.readyState;
    if (dbState === 1) {
        diagnostics.database = 'CONNECTED';
    } else {
        diagnostics.database = `DISCONNECTED (${dbState})`;
        isHealthy = false;
    }

    if (!redisClient) {
        diagnostics.cache = 'DISCONNECTED';
        isHealthy = false;
    } else {
        let timeoutId;
        try {
            const ping = await Promise.race([
                redisClient.ping(),
                new Promise((_, reject) => {
                    timeoutId = setTimeout(() => reject(new Error('Redis ping timeout')), 3000);
                }),
            ]);
            if (ping === 'PONG') {
                diagnostics.cache = 'CONNECTED';
            } else {
                diagnostics.cache = 'DEGRADED';
                isHealthy = false;
            }
        } catch (err) {
            diagnostics.cache = 'DISCONNECTED';
            isHealthy = false;
            logger.error({ err }, 'Redis health check failed');
        } finally {
            clearTimeout(timeoutId);
        }
    }

    if (isHealthy) {
        res.status(200).json({ status: 'HEALTHY', ...diagnostics });
    } else {
        res.status(503).json({ status: 'UNHEALTHY', ...diagnostics });
    }
});

module.exports = router;
