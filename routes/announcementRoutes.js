const express = require('express');
const router = express.Router();
const announcementController = require('../controllers/AnnouncementController');
const { verifyToken } = require('../middlewares/auth');
const { resolveTenant } = require('../middlewares/resolveTenant');
const validateRequest = require('../middlewares/validateRequest');
const {
    postMessageSchema,
    createGroupSchema,
    updateGroupSettingsSchema,
    toggleReactionSchema,
    votePollSchema,
    editMessageSchema,
    pinMessageSchema,
    presignedUrlSchema,
    announcementMessagesQuerySchema,
    announcementMediaQuerySchema,
} = require('../validators/announcementValidators');

// All announcement routes require authentication and active tenant resolution
router.use(verifyToken, resolveTenant);

// Service status check (mobile uses this to show the service-off banner)
router.get('/status', announcementController.getServiceStatus);

// Eligible members for group creation (superadmin+ only)
router.get('/eligible-members', announcementController.getEligibleMembers);

// Get user's available announcement groups
router.get('/groups', announcementController.getGroups);

// Create a custom group (Super/Root Admin only)
router.post('/groups', validateRequest({ body: createGroupSchema }), announcementController.createGroup);

// Get paginated messages for a group
router.get('/groups/:groupId/messages', validateRequest({ query: announcementMessagesQuerySchema }), announcementController.getMessages);

// Post a message to a group
router.post('/groups/:groupId/messages', validateRequest({ body: postMessageSchema }), announcementController.postMessage);

// Reaction and Polls
router.post('/groups/:groupId/messages/:messageId/reactions', validateRequest({ body: toggleReactionSchema }), announcementController.toggleReaction);
router.post('/groups/:groupId/messages/:messageId/poll/vote', validateRequest({ body: votePollSchema }), announcementController.votePoll);

// Group Shared Media (must be before /:groupId to avoid matching 'media' as groupId)
router.get('/groups/:groupId/media', validateRequest({ query: announcementMediaQuerySchema }), announcementController.getGroupMedia);

// Group Settings
router.get('/groups/:groupId', announcementController.getGroupDetails);
router.put('/groups/:groupId', validateRequest({ body: updateGroupSettingsSchema }), announcementController.updateGroupSettings);

// Message Actions (Edit / Delete / Pin)
router.put('/groups/:groupId/messages/:messageId', validateRequest({ body: editMessageSchema }), announcementController.editMessage);
router.delete('/groups/:groupId/messages/:messageId', announcementController.deleteMessage);
router.post('/groups/:groupId/messages/:messageId/delete-for-me', announcementController.deleteMessageForMe);
router.post('/groups/:groupId/messages/:messageId/pin', validateRequest({ body: pinMessageSchema }), announcementController.pinMessage);
router.post('/groups/:groupId/unpin', announcementController.unpinMessage);

// Get S3 presigned URL for direct media upload
router.post('/presigned-url', validateRequest({ body: presignedUrlSchema }), announcementController.getPresignedUploadUrl);

module.exports = router;
