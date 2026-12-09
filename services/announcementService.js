const AnnouncementGroup = require('../models/announcementGroup');
const AnnouncementMessage = require('../models/announcementMessage');
const User = require('../models/users');
const Tenant = require('../models/tenant');
const {
    emitNewAnnouncement,
    emitAnnouncementReaction,
    emitAnnouncementPollUpdate,
    emitAnnouncementGroupUpdated,
    emitAnnouncementMessageEdited,
    emitAnnouncementMessageDeleted,
    emitAnnouncementMessagePinned,
    emitAnnouncementMessageUnpinned,
} = require('../utils/socketEmit');
const mongoose = require('mongoose');
const AppError = require('../utils/AppError');

const MAX_RESOLVED_MEMBERS = 500;

/** Returns true when the announcement service is enabled for the user's tenant. */
async function isAnnouncementEnabled(user) {
    if (!user.tenantId) return true; // rootadmin (no tenant) always has access
    const tenant = await Tenant.findById(user.tenantId).select('settings').lean();
    return tenant?.settings?.announcementEnabled !== false;
}

const sameId = (a, b) => Boolean(a && b && String(a) === String(b));
const listIncludesId = (arr, id) => Array.isArray(arr) && arr.some((item) => sameId(item, id));

class AnnouncementService {
    /**
     * Centralized multi-tenant group authorization guard.
     * Modes:
     *   - 'read'   : group is visible to the user (global, own tenant, or member of custom group)
     *   - 'write'  : 'read' + user may post/pin messages in this group
     *   - 'manage' : 'read' + rootadmin globally or superadmin for their own tenant's non-global groups
     */
    async _assertGroupAccess(groupId, user, mode = 'read') {
        if (!mongoose.Types.ObjectId.isValid(groupId)) {
            throw new AppError('Invalid group ID', 400);
        }

        const group = await AnnouncementGroup.findById(groupId);
        if (!group) throw new AppError('Group not found', 404);

        const isRoot = user.role === 'rootadmin';
        let canRead = isRoot;

        if (!canRead) {
            if (group.type === 'global_jamiat') {
                canRead = true;
            } else if (group.type === 'tenant_jamaat') {
                canRead = sameId(group.tenantId, user.tenantId);
            } else if (group.type === 'custom') {
                canRead = listIncludesId(group.members, user._id) || listIncludesId(group.admins, user._id);
            }
        }

        if (!canRead) {
            throw new AppError('Unauthorized access to this announcement group', 403);
        }

        if (mode === 'write') {
            if (!this.canSendMessage(group, user)) {
                throw new AppError('You do not have permission to perform this action in this group', 403);
            }
        } else if (mode === 'manage') {
            const isTenantSuperAdmin = user.role === 'superadmin'
                && group.type !== 'global_jamiat'
                && sameId(group.tenantId, user.tenantId);
            if (!isRoot && !isTenantSuperAdmin) {
                throw new AppError('Only authorized admins for this Jamaat can manage this group', 403);
            }
        }

        return group;
    }

    /**
     * Checks if a user has permission to send/pin messages within a group
     * (assumes read access has already been verified).
     */
    canSendMessage(group, user) {
        if (user.role === 'rootadmin') return true;
        if (user.role === 'superadmin' && group.type !== 'global_jamiat' && sameId(group.tenantId, user.tenantId)) {
            return true;
        }
        if (listIncludesId(group.admins, user._id)) return true;
        if (!group.isReadOnly) return true;
        if (listIncludesId(group.allowedSenders, user._id)) return true;
        return false;
    }

    /**
     * Resolves all groups a user has access to.
     */
    async getUserGroups(user) {
        if (!(await isAnnouncementEnabled(user))) {
            return [];
        }

        const orClauses = [
            { type: 'global_jamiat' },
            { type: 'custom', members: user._id },
        ];
        if (user.tenantId) {
            orClauses.push({ type: 'tenant_jamaat', tenantId: user.tenantId });
        }

        return await AnnouncementGroup.find({ $or: orClauses })
            .populate({
                path: 'pinnedMessage.messageId',
                populate: { path: 'senderId', select: 'fullname profileImage' },
            })
            .populate('pinnedMessage.pinnedBy', 'fullname profileImage')
            .sort({ createdAt: -1 })
            .lean();
    }

    /**
     * Fetch paginated messages for a group.
     */
    async getGroupMessages(groupId, user, page = 1, limit = 50) {
        if (!(await isAnnouncementEnabled(user))) {
            throw new AppError('Announcement service is currently disabled for your Jamaat.', 503);
        }

        await this._assertGroupAccess(groupId, user, 'read');

        const safeLimit = Math.min(Math.max(1, Number(limit) || 50), 100);
        const safePage = Math.max(1, Number(page) || 1);
        const skip = (safePage - 1) * safeLimit;

        return await AnnouncementMessage.find({
            groupId,
            deletedFor: { $nin: [user._id] },
        })
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(safeLimit)
            .populate('senderId', 'fullname profileImage role title belongsto')
            .populate('reactions.users', 'fullname profileImage')
            .populate('poll.options.users', 'fullname profileImage')
            .lean();
    }

    /**
     * Posts a new message to a group.
     */
    async postMessage(groupId, user, content, media = [], poll = null) {
        if (!(await isAnnouncementEnabled(user))) {
            throw new AppError('Announcement service is currently disabled for your Jamaat.', 503);
        }

        await this._assertGroupAccess(groupId, user, 'write');

        const newMessage = new AnnouncementMessage({
            groupId,
            senderId: user._id,
            content,
            media,
            poll,
        });

        await newMessage.save();

        const populatedMessage = await AnnouncementMessage.findById(newMessage._id)
            .populate('senderId', 'fullname profileImage role title belongsto')
            .populate('poll.options.users', 'fullname profileImage')
            .lean();

        emitNewAnnouncement(groupId, populatedMessage);
        return populatedMessage;
    }

    /**
     * Toggles an emoji reaction on a message.
     */
    async toggleReaction(groupId, messageId, user, emoji) {
        if (!(await isAnnouncementEnabled(user))) {
            throw new AppError('Announcement service is currently disabled for your Jamaat.', 503);
        }
        await this._assertGroupAccess(groupId, user, 'read');

        const message = await AnnouncementMessage.findById(messageId);
        if (!message) throw new AppError('Message not found', 404);
        if (!sameId(message.groupId, groupId)) {
            throw new AppError('Message does not belong to this group', 400);
        }
        if (message.isDeleted) {
            throw new AppError('Cannot react to a deleted message', 400);
        }

        const existingReactionIndex = message.reactions.findIndex((r) => r.emoji === emoji);
        let userHasThisEmoji = false;

        if (existingReactionIndex > -1) {
            userHasThisEmoji = listIncludesId(message.reactions[existingReactionIndex].users, user._id);
        }

        message.reactions.forEach((reaction) => {
            const userIndex = reaction.users.findIndex((u) => sameId(u, user._id));
            if (userIndex > -1) {
                reaction.users.splice(userIndex, 1);
            }
        });

        message.reactions = message.reactions.filter((r) => r.users.length > 0);

        if (!userHasThisEmoji) {
            const targetReaction = message.reactions.find((r) => r.emoji === emoji);
            if (targetReaction) {
                targetReaction.users.push(user._id);
            } else {
                message.reactions.push({ emoji, users: [user._id] });
            }
        }

        await message.save();

        const populatedMessage = await AnnouncementMessage.findById(message._id)
            .populate('reactions.users', 'fullname profileImage')
            .lean();

        emitAnnouncementReaction(groupId, messageId, populatedMessage.reactions);
        return populatedMessage.reactions;
    }

    /**
     * Votes on a poll inside a message.
     */
    async votePoll(groupId, messageId, user, optionIds) {
        if (!(await isAnnouncementEnabled(user))) {
            throw new AppError('Announcement service is currently disabled for your Jamaat.', 503);
        }
        await this._assertGroupAccess(groupId, user, 'read');

        const message = await AnnouncementMessage.findById(messageId);
        if (!message) throw new AppError('Message not found', 404);
        if (!sameId(message.groupId, groupId)) {
            throw new AppError('Message does not belong to this group', 400);
        }
        if (!message.poll) throw new AppError('This message does not contain a poll', 400);

        const poll = message.poll;
        const userId = user._id.toString();

        if (!poll.multipleAnswers) {
            poll.options.forEach((opt) => {
                const index = opt.users.findIndex((u) => u.toString() === userId);
                if (index > -1) {
                    opt.users.splice(index, 1);
                }
            });
        }

        optionIds.forEach((targetOptionId) => {
            const option = poll.options.find((o) => o.id === targetOptionId);
            if (option) {
                const userIndex = option.users.findIndex((u) => u.toString() === userId);

                if (poll.multipleAnswers) {
                    if (userIndex > -1) {
                        option.users.splice(userIndex, 1);
                    } else {
                        option.users.push(user._id);
                    }
                } else if (userIndex === -1) {
                    option.users.push(user._id);
                }
            }
        });

        await message.save();

        const populatedMessage = await AnnouncementMessage.findById(message._id)
            .populate('poll.options.users', 'fullname profileImage')
            .lean();

        emitAnnouncementPollUpdate(groupId, messageId, populatedMessage.poll);
        return populatedMessage.poll;
    }

    /**
     * Create a custom group (Super/Root Admin only).
     * Non-rootadmins are strictly scoped to their own tenant's members and senders.
     */
    async createCustomGroup(user, name, description, members = [], allowedSenders = [], tenantMembers = []) {
        if (!['rootadmin', 'superadmin'].includes(user.role)) {
            throw new AppError('Only super/root admins can create announcement groups', 403);
        }

        if (user.role !== 'rootadmin') {
            const foreignTenant = tenantMembers.some((tid) => !sameId(tid, user.tenantId));
            if (foreignTenant) {
                throw new AppError('You cannot add members from other Jamaats.', 403);
            }

            const uniqueInputMembers = [...new Set(members.map(String))];
            if (uniqueInputMembers.length > 0) {
                const validCount = await User.countDocuments({
                    _id: { $in: uniqueInputMembers },
                    tenantId: user.tenantId,
                });
                if (validCount !== uniqueInputMembers.length) {
                    throw new AppError('All group members must belong to your Jamaat.', 403);
                }
            }

            const uniqueSenders = [...new Set(allowedSenders.map(String))];
            if (uniqueSenders.length > 0) {
                const validSenders = await User.countDocuments({
                    _id: { $in: uniqueSenders },
                    tenantId: user.tenantId,
                });
                if (validSenders !== uniqueSenders.length) {
                    throw new AppError('All allowed senders must belong to your Jamaat.', 403);
                }
            }
        }

        let resolvedMembers = [...members];
        if (tenantMembers.length > 0) {
            const tenantUsers = await User.find(
                { tenantId: { $in: tenantMembers } },
                '_id'
            ).lean();
            const tenantUserIds = tenantUsers.map((u) => u._id.toString());
            resolvedMembers = [...new Set([...resolvedMembers, ...tenantUserIds])];
        }

        const uniqueMembers = [...new Set([...resolvedMembers, user._id.toString()])];

        const newGroup = new AnnouncementGroup({
            name,
            description,
            type: 'custom',
            tenantId: user.tenantId,
            members: uniqueMembers,
            admins: [user._id],
            allowedSenders: allowedSenders.length > 0 ? allowedSenders : [],
            createdBy: user._id,
            isReadOnly: allowedSenders.length === 0,
        });

        await newGroup.save();
        return newGroup;
    }

    /**
     * Get full group details including populated members, admins, allowedSenders.
     */
    async getGroupDetails(groupId, user) {
        if (!(await isAnnouncementEnabled(user))) {
            throw new AppError('Announcement service is currently disabled for your Jamaat.', 503);
        }
        await this._assertGroupAccess(groupId, user, 'read');

        const group = await AnnouncementGroup.findById(groupId)
            .populate('admins', 'fullname profileImage role title belongsto')
            .populate('allowedSenders', 'fullname profileImage role title belongsto')
            .populate('tenants', 'name slug status')
            .populate('createdBy', 'fullname profileImage role')
            .populate({
                path: 'pinnedMessage.messageId',
                populate: { path: 'senderId', select: 'fullname profileImage' },
            })
            .populate('pinnedMessage.pinnedBy', 'fullname profileImage')
            .lean();

        if (!group) throw new AppError('Group not found', 404);

        let resolvedMembers = [];
        let memberCount = 0;

        if (group.type === 'global_jamiat') {
            const activeTenants = await Tenant.find({ status: { $ne: 'deleted' } }, '_id').lean();
            const activeTenantIds = activeTenants.map((t) => t._id);
            const scopeFilter = {
                $or: [
                    { tenantId: null },
                    ...(activeTenantIds.length > 0 ? [{ tenantId: { $in: activeTenantIds } }] : []),
                ],
            };
            const memberFilter = Array.isArray(group.members) && group.members.length > 0
                ? { _id: { $in: group.members }, ...scopeFilter }
                : scopeFilter;

            [resolvedMembers, memberCount] = await Promise.all([
                User.find(memberFilter, 'fullname profileImage role title belongsto')
                    .sort({ fullname: 1 })
                    .limit(MAX_RESOLVED_MEMBERS)
                    .lean(),
                User.countDocuments(memberFilter),
            ]);
        } else if (group.type === 'tenant_jamaat' && group.tenantId) {
            const memberFilter = Array.isArray(group.members) && group.members.length > 0
                ? { _id: { $in: group.members }, tenantId: group.tenantId }
                : { tenantId: group.tenantId };

            [resolvedMembers, memberCount] = await Promise.all([
                User.find(memberFilter, 'fullname profileImage role title belongsto')
                    .sort({ fullname: 1 })
                    .limit(MAX_RESOLVED_MEMBERS)
                    .lean(),
                User.countDocuments(memberFilter),
            ]);
        } else {
            const customIds = Array.isArray(group.members) ? group.members : [];
            if (customIds.length > 0) {
                [resolvedMembers, memberCount] = await Promise.all([
                    User.find({ _id: { $in: customIds } }, 'fullname profileImage role title belongsto')
                        .sort({ fullname: 1 })
                        .limit(MAX_RESOLVED_MEMBERS)
                        .lean(),
                    User.countDocuments({ _id: { $in: customIds } }),
                ]);
            }
            group.members = resolvedMembers;
        }

        const enrolledTenantsCount = Array.isArray(group.tenants) ? group.tenants.length : 0;
        return { ...group, resolvedMembers, memberCount, enrolledTenantsCount };
    }

    /**
     * Update group settings: name, groupIcon, allowedSenders.
     */
    async updateGroupSettings(groupId, user, updates) {
        const group = await this._assertGroupAccess(groupId, user, 'manage');

        if (updates.name !== undefined) {
            group.name = updates.name.trim();
        }
        if (updates.groupIcon !== undefined) {
            group.groupIcon = updates.groupIcon;
        }
        if (updates.allowedSenders !== undefined) {
            if (user.role !== 'rootadmin' && updates.allowedSenders.length > 0) {
                const uniqueSenders = [...new Set(updates.allowedSenders.map(String))];
                const validSenders = await User.countDocuments({
                    _id: { $in: uniqueSenders },
                    tenantId: user.tenantId,
                });
                if (validSenders !== uniqueSenders.length) {
                    throw new AppError('All allowed senders must belong to your Jamaat.', 403);
                }
            }
            group.allowedSenders = updates.allowedSenders;
        }

        await group.save();

        const populated = await this.getGroupDetails(groupId, user);
        emitAnnouncementGroupUpdated(groupId, populated);

        return populated;
    }

    /**
     * Edit a message's text content. Only the original sender can edit their own message.
     */
    async editMessage(groupId, messageId, user, newContent) {
        if (!(await isAnnouncementEnabled(user))) {
            throw new AppError('Announcement service is currently disabled for your Jamaat.', 503);
        }
        await this._assertGroupAccess(groupId, user, 'read');

        const message = await AnnouncementMessage.findById(messageId);
        if (!message) throw new AppError('Message not found', 404);
        if (!sameId(message.groupId, groupId)) throw new AppError('Message does not belong to this group', 400);
        if (!sameId(message.senderId, user._id)) {
            throw new AppError('You can only edit your own messages', 403);
        }
        if (message.isDeleted) throw new AppError('Cannot edit a deleted message', 400);

        message.content = newContent.trim();
        message.isEdited = true;
        await message.save();

        emitAnnouncementMessageEdited(groupId, messageId, message.content, message.isEdited);
        return { messageId, content: message.content, isEdited: true };
    }

    /**
     * Delete a message for everyone.
     * Sender can delete their own messages; tenant-scoped superadmin/rootadmin can delete within scope.
     */
    async deleteMessageForEveryone(groupId, messageId, user) {
        if (!(await isAnnouncementEnabled(user))) {
            throw new AppError('Announcement service is currently disabled for your Jamaat.', 503);
        }
        const group = await this._assertGroupAccess(groupId, user, 'read');

        const message = await AnnouncementMessage.findById(messageId);
        if (!message) throw new AppError('Message not found', 404);
        if (!sameId(message.groupId, groupId)) throw new AppError('Message does not belong to this group', 400);

        const isSender = sameId(message.senderId, user._id);
        const isScopedAdmin = user.role === 'rootadmin'
            || (user.role === 'superadmin' && group.type !== 'global_jamiat' && sameId(group.tenantId, user.tenantId));

        if (!isSender && !isScopedAdmin) {
            throw new AppError('You can only delete your own messages', 403);
        }

        message.isDeleted = true;
        await message.save();

        emitAnnouncementMessageDeleted(groupId, messageId);
        return { messageId, deleted: true };
    }

    /**
     * Delete a message for the requesting user only.
     */
    async deleteMessageForMe(groupId, messageId, user) {
        if (!(await isAnnouncementEnabled(user))) {
            throw new AppError('Announcement service is currently disabled for your Jamaat.', 503);
        }
        await this._assertGroupAccess(groupId, user, 'read');

        const message = await AnnouncementMessage.findById(messageId);
        if (!message) throw new AppError('Message not found', 404);
        if (!sameId(message.groupId, groupId)) throw new AppError('Message does not belong to this group', 400);

        await AnnouncementMessage.updateOne(
            { _id: messageId },
            { $addToSet: { deletedFor: user._id } }
        );

        return { messageId, deletedForMe: true };
    }

    /**
     * Fetch shared media for a group, filtered by type.
     */
    async getGroupMedia(groupId, user, type = 'images', page = 1, limit = 30) {
        if (!(await isAnnouncementEnabled(user))) {
            throw new AppError('Announcement service is currently disabled for your Jamaat.', 503);
        }
        await this._assertGroupAccess(groupId, user, 'read');

        const safeLimit = Math.min(Math.max(1, Number(limit) || 30), 100);
        const safePage = Math.max(1, Number(page) || 1);
        const skip = (safePage - 1) * safeLimit;

        if (type === 'links') {
            const urlRegex = /https?:\/\/[^\s]+/;
            const messages = await AnnouncementMessage.find({
                groupId,
                isDeleted: false,
                deletedFor: { $nin: [user._id] },
                content: { $regex: urlRegex },
            })
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(safeLimit)
                .populate('senderId', 'fullname profileImage')
                .select('content senderId createdAt')
                .lean();

            const extractRegex = /https?:\/\/[^\s]+/g;
            return messages.map((msg) => {
                const urls = msg.content.match(extractRegex) || [];
                return { ...msg, urls };
            });
        }

        const mediaTypeFilter = type === 'images'
            ? { $in: ['image', 'video'] }
            : { $in: ['pdf', 'document'] };

        const messages = await AnnouncementMessage.find({
            groupId,
            isDeleted: false,
            deletedFor: { $nin: [user._id] },
            'media.type': mediaTypeFilter,
        })
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(safeLimit)
            .populate('senderId', 'fullname profileImage')
            .select('media senderId createdAt')
            .lean();

        const items = [];
        messages.forEach((msg) => {
            msg.media.forEach((m) => {
                const isMatch = type === 'images'
                    ? ['image', 'video'].includes(m.type)
                    : ['pdf', 'document'].includes(m.type);
                if (isMatch) {
                    items.push({
                        ...m,
                        senderId: msg.senderId,
                        messageId: msg._id,
                        createdAt: msg.createdAt,
                    });
                }
            });
        });

        return items;
    }

    /**
     * Pin a message to the group.
     */
    async pinMessage(groupId, messageId, user, durationHours = null) {
        if (!(await isAnnouncementEnabled(user))) {
            throw new AppError('Announcement service is currently disabled for your Jamaat.', 503);
        }
        const group = await this._assertGroupAccess(groupId, user, 'write');

        const message = await AnnouncementMessage.findById(messageId)
            .populate('senderId', 'fullname profileImage')
            .lean();

        if (!message) throw new AppError('Message not found', 404);
        if (!sameId(message.groupId, groupId)) throw new AppError('Message does not belong to this group', 400);
        if (message.isDeleted) throw new AppError('Cannot pin a deleted message', 400);

        let expiresAt = null;
        if (durationHours) {
            expiresAt = new Date();
            expiresAt.setHours(expiresAt.getHours() + parseInt(durationHours, 10));
        }

        const pinMetadata = {
            messageId,
            pinnedBy: user._id,
            pinnedAt: new Date(),
            expiresAt,
        };

        group.pinnedMessage = pinMetadata;
        await group.save();

        emitAnnouncementMessagePinned(groupId, {
            ...pinMetadata,
            messageId: message,
            pinnedBy: { _id: user._id, fullname: user.fullname, profileImage: user.profileImage },
        });

        return pinMetadata;
    }

    /**
     * Unpin the current pinned message.
     */
    async unpinMessage(groupId, user) {
        if (!(await isAnnouncementEnabled(user))) {
            throw new AppError('Announcement service is currently disabled for your Jamaat.', 503);
        }
        const group = await this._assertGroupAccess(groupId, user, 'write');

        group.pinnedMessage = null;
        await group.save();

        emitAnnouncementMessageUnpinned(groupId);
        return { success: true };
    }
}

module.exports = new AnnouncementService();
