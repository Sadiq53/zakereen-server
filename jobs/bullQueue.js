const crypto = require('crypto');
const { Queue, Worker } = require('bullmq');
const { bullClient: redisClient, cacheClient } = require('../config/redis');
const { startOccasion, endOccasion, attendanceReminder } = require('./occasionJobs');
const { processAnnouncementNotification } = require('./announcementJobs');
const { checkMiqaatReminders } = require('./miqaatJobs');
const { emitOccasionUpdated } = require('../utils/socketEmit');
const cacheService = require('../services/cacheService');
const logger = require('../utils/logger');

const noopQueue = {
    add: async () => null,
    getJob: async () => null,
    close: async () => {},
    on: () => {},
};

function attachErrorHandler(emitter, label) {
    if (emitter && typeof emitter.on === 'function') {
        emitter.on('error', (err) => {
            logger.error({ err: err?.message || err }, `BullMQ ${label} error`);
        });
    }
}

const occasionQueue = redisClient
    ? new Queue('occasion-events', {
        connection: redisClient,
        defaultJobOptions: {
            removeOnComplete: true,
            removeOnFail: 50,
            attempts: 5,
            backoff: { type: 'exponential', delay: 5000 },
        },
    })
    : noopQueue;

const announcementQueue = redisClient
    ? new Queue('announcement-notifications', {
        connection: redisClient,
        defaultJobOptions: {
            removeOnComplete: true,
            removeOnFail: 50,
            attempts: 3,
            backoff: { type: 'exponential', delay: 2000 },
        },
    })
    : noopQueue;

const miqaatQueue = redisClient
    ? new Queue('miqaat-cron', {
        connection: redisClient,
    })
    : noopQueue;

attachErrorHandler(occasionQueue, 'occasionQueue');
attachErrorHandler(announcementQueue, 'announcementQueue');
attachErrorHandler(miqaatQueue, 'miqaatQueue');

async function safeRemoveJob(jobId) {
    const job = await occasionQueue.getJob(jobId);
    if (job) {
        await job.remove().catch(() => {});
    }
}

/**
 * Schedules the core jobs for an occasion.
 * Removes any stale/failed jobs with the same jobId first so BullMQ never
 * silently skips re-scheduling.
 */
async function scheduleOccasionJobs(occasion) {
    if (!occasion || !occasion._id || !redisClient) return;

    const occasionIdStr = occasion._id.toString();
    const now = Date.now();

    const startAt = new Date(occasion.start_at).getTime();
    const endsAt = new Date(occasion.ends_at).getTime();
    const reminderAt = endsAt - (15 * 60 * 1000);

    const startDelay = Math.max(0, startAt - now);
    const endDelay = Math.max(0, endsAt - now);
    const reminderDelay = Math.max(0, reminderAt - now);

    if (occasion.status === 'pending' || startAt > now) {
        const startJobId = `start-${occasionIdStr}`;
        await safeRemoveJob(startJobId);
        await occasionQueue.add('start-occasion', { occasionId: occasionIdStr }, {
            jobId: startJobId,
            delay: startDelay,
        });
    }

    if (occasion.status !== 'ended') {
        const endJobId = `end-${occasionIdStr}`;
        await safeRemoveJob(endJobId);
        await occasionQueue.add('end-occasion', { occasionId: occasionIdStr }, {
            jobId: endJobId,
            delay: endDelay,
        });

        if (endsAt - startAt > 15 * 60 * 1000 && reminderAt > now - 60000) {
            const reminderJobId = `reminder-${occasionIdStr}`;
            await safeRemoveJob(reminderJobId);
            await occasionQueue.add('attendance-reminder', { occasionId: occasionIdStr }, {
                jobId: reminderJobId,
                delay: reminderDelay,
            });
        }
    }
}

async function cancelOccasionJobs(occasionId) {
    if (!occasionId || !redisClient) return;
    const occasionIdStr = occasionId.toString();
    await Promise.all([
        safeRemoveJob(`start-${occasionIdStr}`),
        safeRemoveJob(`end-${occasionIdStr}`),
        safeRemoveJob(`reminder-${occasionIdStr}`),
    ]);
}

async function rescheduleOccasionJobs(occasion) {
    await cancelOccasionJobs(occasion._id);
    await scheduleOccasionJobs(occasion);
}

let worker = null;
let announcementWorker = null;
let miqaatWorker = null;

function initializeWorker() {
    if (!redisClient) {
        logger.warn('BullMQ workers not initialized because Redis BullMQ client is unavailable');
        return;
    }

    worker = new Worker('occasion-events', async (job) => {
        const { occasionId } = job.data;
        if (!occasionId) return;

        switch (job.name) {
            case 'start-occasion':
                await startOccasion(occasionId);
                break;
            case 'end-occasion':
                await endOccasion(occasionId);
                break;
            case 'attendance-reminder':
                await attendanceReminder(occasionId);
                break;
            default:
                logger.warn({ jobId: job.id, jobName: job.name }, 'Unknown job name');
        }
    }, {
        connection: redisClient,
    });
    attachErrorHandler(worker, 'occasionWorker');

    worker.on('completed', (job) => {
        logger.info({ jobId: job.id, jobName: job.name, occasionId: job.data?.occasionId }, 'Job completed');
    });
    worker.on('failed', (job, err) => {
        logger.error({ err, jobId: job?.id, jobName: job?.name, occasionId: job?.data?.occasionId }, 'Job failed');
    });

    announcementWorker = new Worker('announcement-notifications', async (job) => {
        if (job.name === 'push-notification') {
            await processAnnouncementNotification(job);
        }
    }, {
        connection: redisClient,
        concurrency: 5,
    });
    attachErrorHandler(announcementWorker, 'announcementWorker');

    announcementWorker.on('completed', (job) => {
        logger.info({ jobId: job.id, jobName: job.name, groupName: job.data?.groupName }, 'Announcement push completed');
    });
    announcementWorker.on('failed', (job, err) => {
        logger.error({ err, jobId: job?.id, jobName: job?.name, groupName: job?.data?.groupName }, 'Announcement push failed');
    });

    miqaatWorker = new Worker('miqaat-cron', async (job) => {
        if (job.name === 'check-miqaat-reminders') {
            await checkMiqaatReminders();
        }
    }, {
        connection: redisClient,
    });
    attachErrorHandler(miqaatWorker, 'miqaatWorker');

    miqaatWorker.on('completed', (job) => {
        logger.info({ jobId: job.id, jobName: job.name }, 'Miqaat cron job completed successfully');
    });
    miqaatWorker.on('failed', (job, err) => {
        logger.error({ err, jobId: job?.id, jobName: job?.name }, 'Miqaat cron job failed');
    });
}

const SWEEP_LOCK_KEY = 'lock:sweep-stale-occasions';
const RELEASE_LOCK_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
    return redis.call("del", KEYS[1])
else
    return 0
end
`;

/**
 * Startup sweep protected by a distributed Redis lock so multi-replica deployments
 * never execute duplicate sweeps on simultaneous boot.
 */
async function sweepStaleOccasions() {
    const lockToken = crypto.randomUUID();
    let acquiredLock = true;

    if (cacheClient) {
        try {
            const setResult = await cacheClient.set(SWEEP_LOCK_KEY, lockToken, 'PX', 30000, 'NX');
            acquiredLock = setResult === 'OK';
        } catch (err) {
            logger.warn({ err: err.message }, 'Sweep lock acquisition failed; skipping duplicate guard');
        }
    }

    if (!acquiredLock) {
        logger.info('Another instance holds sweepStaleOccasions lock; skipping');
        return;
    }

    try {
        const occasionClient = require('../models/occassion');
        const now = new Date();

        const stale = await occasionClient.find({
            status: { $in: ['started', 'pending'] },
            ends_at: { $lte: now },
        });

        const affectedTenants = new Set();
        for (const occasion of stale) {
            occasion.status = 'ended';
            occasion.updatedat = now;
            await occasion.save();
            if (occasion.tenantId) affectedTenants.add(occasion.tenantId.toString());
            emitOccasionUpdated(occasion);
            logger.info({ occasionId: occasion._id, endsAt: occasion.ends_at }, 'Sweep: auto-ended stale occasion');
        }

        if (stale.length > 0) {
            await Promise.all([
                ...Array.from(affectedTenants).map((tid) => cacheService.invalidateTenant(tid)),
                cacheService.invalidateGlobal(),
            ]);
            logger.info({ staleCount: stale.length }, 'Sweep complete: ended stale occasion(s)');
        }

        const active = await occasionClient.find({
            status: { $in: ['started', 'pending'] },
            ends_at: { $gt: now },
        });

        for (const occasion of active) {
            await scheduleOccasionJobs(occasion);
        }

        if (active.length > 0) {
            logger.info({ activeCount: active.length }, 'Rescheduled jobs for active occasion(s)');
        }

        if (redisClient) {
            await miqaatQueue.add('check-miqaat-reminders', {}, {
                repeat: {
                    pattern: '0 0 * * *',
                },
                jobId: 'daily-miqaat-reminder',
            });
            logger.info('Scheduled daily Miqaat Reminder cron job');
        }
    } finally {
        if (cacheClient) {
            await cacheClient.eval(RELEASE_LOCK_LUA, 1, SWEEP_LOCK_KEY, lockToken).catch(() => {});
        }
    }
}

async function closeQueuesAndWorkers() {
    const workers = [worker, announcementWorker, miqaatWorker].filter(Boolean);
    await Promise.all(workers.map((w) => w.close().catch(() => {})));
    worker = null;
    announcementWorker = null;
    miqaatWorker = null;

    if (redisClient) {
        await Promise.all([
            occasionQueue.close().catch(() => {}),
            announcementQueue.close().catch(() => {}),
            miqaatQueue.close().catch(() => {}),
        ]);
    }
}

module.exports = {
    occasionQueue,
    announcementQueue,
    miqaatQueue,
    scheduleOccasionJobs,
    cancelOccasionJobs,
    rescheduleOccasionJobs,
    initializeWorker,
    sweepStaleOccasions,
    closeQueuesAndWorkers,
};
