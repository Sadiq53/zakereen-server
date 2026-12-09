const expressAsyncHandler = require('express-async-handler');
const announcementService = require('../services/announcementService');
const AnnouncementGroup = require('../models/announcementGroup');
const Tenant = require('../models/tenant');
const User = require('../models/users');
const { createPresignedUploadUrl } = require('../utils/s3Upload');
const { announcementQueue } = require('../jobs/bullQueue');
const logger = require('../utils/logger');

const getGroups = expressAsyncHandler(async (req, res) => {
    const groups = await announcementService.getUserGroups(req.user);
    res.status(200).json({ success: true, groups });
});

const getMessages = expressAsyncHandler(async (req, res) => {
    const { groupId } = req.params;
    const { page, limit } = req.query;

    const messages = await announcementService.getGroupMessages(groupId, req.user, page, limit);
    res.status(200).json({ success: true, messages });
});

const postMessage = expressAsyncHandler(async (req, res) => {
    const { groupId } = req.params;
    const validatedData = req.body;

    const message = await announcementService.postMessage(
        groupId,
        req.user,
        validatedData.content || '',
        validatedData.media || [],
        validatedData.poll || null
    );

    // Fire-and-forget: dispatch push notification via BullMQ (zero API latency impact)
    const group = await AnnouncementGroup.findById(groupId, 'name').lean();
    announcementQueue.add('push-notification', {
        groupId,
        groupName: group?.name || 'Announcement',
        senderId: req.user._id.toString(),
        senderName: req.user.fullname || 'Admin',
        content: validatedData.content || '',
        mediaType: validatedData.media?.[0]?.type || null,
        pollQuestion: validatedData.poll?.question || null,
    }).catch((err) => logger.error('[Announcement] Failed to enqueue push job:', err));

    res.status(201).json({ success: true, message });
});

const toggleReaction = expressAsyncHandler(async (req, res) => {
    const { groupId, messageId } = req.params;
    const { emoji } = req.body;

    const reactions = await announcementService.toggleReaction(groupId, messageId, req.user, emoji);
    res.status(200).json({ success: true, reactions });
});

const votePoll = expressAsyncHandler(async (req, res) => {
    const { groupId, messageId } = req.params;
    const { optionIds } = req.body;

    const poll = await announcementService.votePoll(groupId, messageId, req.user, optionIds);
    res.status(200).json({ success: true, poll });
});

const createGroup = expressAsyncHandler(async (req, res) => {
    const validatedData = req.body;

    const group = await announcementService.createCustomGroup(
        req.user,
        validatedData.name,
        validatedData.description || '',
        validatedData.members || [],
        validatedData.allowedSenders || [],
        validatedData.tenantMembers || []
    );

    res.status(201).json({ success: true, group });
});

/**
 * Generate a presigned URL so the mobile app can upload media directly to S3.
 */
const getPresignedUploadUrl = expressAsyncHandler(async (req, res) => {
    const { fileName, mimeType } = req.body;
    const folder = `announcements/${req.user.tenantId || 'global'}`;

    const result = await createPresignedUploadUrl({
        fileName,
        mimeType,
        folder,
        expiresIn: 300,
    });

    res.status(200).json({
        success: true,
        ...result,
    });
});

const getGroupDetails = expressAsyncHandler(async (req, res) => {
    const { groupId } = req.params;
    const group = await announcementService.getGroupDetails(groupId, req.user);
    res.status(200).json({ success: true, group });
});

const updateGroupSettings = expressAsyncHandler(async (req, res) => {
    const { groupId } = req.params;
    const { name, groupIcon, allowedSenders } = req.body;

    const updatedGroup = await announcementService.updateGroupSettings(
        groupId,
        req.user,
        { name, groupIcon, allowedSenders }
    );

    res.status(200).json({ success: true, group: updatedGroup });
});

const editMessage = expressAsyncHandler(async (req, res) => {
    const { groupId, messageId } = req.params;
    const { content } = req.body;

    const result = await announcementService.editMessage(groupId, messageId, req.user, content);
    res.status(200).json({ success: true, ...result });
});

const deleteMessage = expressAsyncHandler(async (req, res) => {
    const { groupId, messageId } = req.params;

    const result = await announcementService.deleteMessageForEveryone(groupId, messageId, req.user);
    res.status(200).json({ success: true, ...result });
});

const deleteMessageForMe = expressAsyncHandler(async (req, res) => {
    const { groupId, messageId } = req.params;

    const result = await announcementService.deleteMessageForMe(groupId, messageId, req.user);
    res.status(200).json({ success: true, ...result });
});

const getGroupMedia = expressAsyncHandler(async (req, res) => {
    const { groupId } = req.params;
    const { type, page, limit } = req.query;

    const media = await announcementService.getGroupMedia(groupId, req.user, type, page, limit);
    res.status(200).json({ success: true, media });
});

const pinMessage = expressAsyncHandler(async (req, res) => {
    const { groupId, messageId } = req.params;
    const { durationHours } = req.body;
    const message = await announcementService.pinMessage(groupId, messageId, req.user, durationHours);
    res.status(200).json({ success: true, pinnedMessage: message });
});

const unpinMessage = expressAsyncHandler(async (req, res) => {
    const { groupId } = req.params;
    const result = await announcementService.unpinMessage(groupId, req.user);
    res.status(200).json({ success: true, ...result });
});

const getServiceStatus = expressAsyncHandler(async (req, res) => {
    const user = req.user;
    if (!user.tenantId) return res.status(200).json({ success: true, enabled: true });
    const tenant = await Tenant.findById(user.tenantId).select('settings').lean();
    const enabled = tenant?.settings?.announcementEnabled !== false;
    res.status(200).json({ success: true, enabled });
});

const getEligibleMembers = expressAsyncHandler(async (req, res) => {
    if (!['rootadmin', 'superadmin'].includes(req.user.role)) {
        return res.status(403).json({ success: false, error: 'Access denied.' });
    }
    const tenantFilter = req.user.role === 'rootadmin'
        ? { status: 'active' }
        : { _id: req.user.tenantId, status: 'active' };
    const tenants = await Tenant.find(tenantFilter, '_id name slug').lean();
    const userFilter = req.user.role === 'rootadmin'
        ? {}
        : { tenantId: req.user.tenantId };
    const users = await User.find(userFilter, '_id fullname userid title belongsto tenantId profileImage')
        .sort({ fullname: 1 })
        .limit(1000)
        .lean();
    res.status(200).json({ success: true, tenants, users });
});

module.exports = {
    getGroups,
    getMessages,
    postMessage,
    toggleReaction,
    votePoll,
    createGroup,
    getPresignedUploadUrl,
    getGroupDetails,
    updateGroupSettings,
    editMessage,
    deleteMessage,
    deleteMessageForMe,
    getGroupMedia,
    pinMessage,
    unpinMessage,
    getServiceStatus,
    getEligibleMembers,
};
