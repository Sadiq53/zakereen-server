const occassionClient = require('../models/occassion');
const attendanceClient = require('../models/attendance');
const userClient = require('../models/users');
const { dispatchNotification } = require('../utils/fcmUtils');
const { emitOccasionUpdated } = require('../utils/socketEmit');
const cacheService = require('../services/cacheService');
const logger = require('../utils/logger');

/**
 * startOccasion
 * Transitions pending → started for a single occasion.
 */
async function startOccasion(occasionId) {
    const occasion = await occassionClient.findById(occasionId);
    if (!occasion || occasion.status !== 'pending') return;

    occasion.status = 'started';
    occasion.updatedat = new Date();
    await occasion.save();

    if (occasion.tenantId) {
        await cacheService.invalidateTenant(occasion.tenantId.toString());
    }
    await cacheService.invalidateGlobal();
    emitOccasionUpdated(occasion);

    logger.info({ occasionId }, 'Started occasion');

    if (!occasion.notifiedStarted) {
        try {
            await dispatchNotification('OCCASION_STARTED', occasion);
            occasion.notifiedStarted = true;
            await occasion.save();
        } catch (err) {
            logger.error({ err, occasionId }, 'FCM: Failed to notify start');
        }
    }
}

/**
 * endOccasion
 * Transitions started/pending → ended for a single occasion.
 */
async function endOccasion(occasionId) {
    const occasion = await occassionClient.findById(occasionId);
    if (!occasion || occasion.status === 'ended') return;

    occasion.status = 'ended';
    occasion.updatedat = new Date();
    await occasion.save();

    if (occasion.tenantId) {
        await cacheService.invalidateTenant(occasion.tenantId.toString());
    }
    await cacheService.invalidateGlobal();
    emitOccasionUpdated(occasion);

    logger.info({ occasionId }, 'Ended occasion');
}

/**
 * attendanceReminder
 * Identifies users who have NOT yet marked attendance for this occasion,
 * and sends a targeted ATTENDANCE_REMINDER using streaming cursor batches.
 */
async function attendanceReminder(occasionId) {
    const occasion = await occassionClient.findById(occasionId).lean();

    if (!occasion || occasion.status !== 'started' || occasion.notifiedReminder) return;

    try {
        const attendedRecords = await attendanceClient.find(
            { occasion: occasion._id, status: { $in: ['present', 'late'] } },
            { user: 1 }
        ).lean();
        const attendedUserIds = new Set(attendedRecords.map((r) => r.user.toString()));

        const cursor = userClient.find(
            { tenantId: occasion.tenantId, isActive: { $ne: false }, fcmTokens: { $exists: true, $ne: [] } },
            { _id: 1, fcmTokens: 1 }
        ).lean().cursor({ batchSize: 500 });

        let tokens = [];
        let totalSent = 0;

        for await (const user of cursor) {
            if (attendedUserIds.has(user._id.toString())) continue;
            for (const token of user.fcmTokens) {
                tokens.push(token);
                totalSent++;
                if (tokens.length >= 500) {
                    await dispatchNotification('ATTENDANCE_REMINDER', occasion, { tokens });
                    tokens = [];
                }
            }
        }

        if (tokens.length > 0) {
            await dispatchNotification('ATTENDANCE_REMINDER', occasion, { tokens });
        }

        await occassionClient.updateOne(
            { _id: occasion._id },
            { $set: { notifiedReminder: true } }
        );

        logger.info({ occasionId, tokensCount: totalSent }, 'Attendance reminder sent');
    } catch (err) {
        logger.error({ err, occasionId }, 'FCM: Attendance reminder failed');
    }
}

module.exports = { startOccasion, endOccasion, attendanceReminder };
