const AnnouncementGroup = require('../models/announcementGroup');
const Tenant = require('../models/tenant');
const User = require('../models/users');
const { sendMulticastNotification, buildDataPayload } = require('../utils/fcmUtils');
const mongoose = require('mongoose');
const logger = require('../utils/logger');

/**
 * Sends push notifications for new announcement messages using streaming
 * cursor batches so large global_jamiat broadcasts never buffer all user
 * documents in memory.
 */
async function processAnnouncementNotification(job) {
    const { groupId, senderId, senderName, content, mediaType, pollQuestion, groupName } = job.data;

    try {
        const group = await AnnouncementGroup.findById(groupId).lean();
        if (!group) {
            logger.warn({ groupId }, 'Announcement Push Group not found');
            return;
        }

        const senderObjectId = new mongoose.Types.ObjectId(senderId);
        const query = {
            _id: { $ne: senderObjectId },
            isActive: { $ne: false },
            fcmTokens: { $exists: true, $ne: [] },
        };

        if (group.type === 'tenant_jamaat' && group.tenantId) {
            const tenant = await Tenant.findById(group.tenantId)
                .select('status settings.announcementEnabled')
                .lean();
            if (!tenant || tenant.status !== 'active' || tenant.settings?.announcementEnabled === false) {
                logger.info({ groupName, groupId }, 'Announcement tenant inactive or disabled, skipping push');
                return;
            }
            query.tenantId = group.tenantId;
        } else if (group.type === 'global_jamiat') {
            const enabledTenants = await Tenant.find(
                { status: 'active', 'settings.announcementEnabled': { $ne: false } },
                '_id'
            ).lean();
            const enabledTenantIds = enabledTenants.map((t) => t._id);
            query.$or = [
                { tenantId: { $in: enabledTenantIds } },
                { tenantId: null, role: 'rootadmin' },
            ];
            if (Array.isArray(group.members) && group.members.length > 0) {
                query._id = { $ne: senderObjectId, $in: group.members };
            }
        } else if (group.type === 'custom') {
            if (!Array.isArray(group.members) || group.members.length === 0) {
                logger.info({ groupName, groupId }, 'Custom group has no members, skipping push');
                return;
            }
            query._id = { $ne: senderObjectId, $in: group.members };
        }

        const title = groupName;
        let body = '';
        if (content && content.trim().length > 0) {
            body = `${senderName}: ${content.substring(0, 200)}`;
        } else if (pollQuestion) {
            body = `${senderName}: Poll — ${pollQuestion.substring(0, 150)}`;
        } else if (mediaType) {
            const mediaLabels = { image: 'Photo', video: 'Video', pdf: 'PDF', document: 'Document' };
            body = `${senderName}: ${mediaLabels[mediaType] || 'Attachment'}`;
        } else {
            body = `${senderName} sent a message`;
        }

        const dataPayload = buildDataPayload('ANNOUNCEMENT', groupId, 'NEW_MESSAGE', {
            groupName,
            senderName,
            senderId: String(senderId),
        });

        const cursor = User.find(query, { fcmTokens: 1 }).lean().cursor({ batchSize: 500 });
        let batchTokens = [];
        let totalTokens = 0;

        for await (const user of cursor) {
            if (!Array.isArray(user.fcmTokens) || user.fcmTokens.length === 0) continue;
            for (const token of user.fcmTokens) {
                batchTokens.push(token);
                totalTokens++;
                if (batchTokens.length >= 500) {
                    await sendMulticastNotification(batchTokens, title, body, dataPayload);
                    batchTokens = [];
                }
            }
        }

        if (batchTokens.length > 0) {
            await sendMulticastNotification(batchTokens, title, body, dataPayload);
        }

        if (totalTokens === 0) {
            logger.info({ groupName, groupId }, 'No tokens found for group, skipping push');
        } else {
            logger.info({ groupName, tokensCount: totalTokens }, 'Announcement Push Sent');
        }
    } catch (error) {
        logger.error({ err: error, groupId }, 'Announcement Push Failed');
        throw error;
    }
}

module.exports = { processAnnouncementNotification };
