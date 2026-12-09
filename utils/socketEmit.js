const { getIO } = require('../config/socket');
const logger = require('./logger');

function safeToRoom(room, event, payload) {
    if (!room) return;
    try {
        const io = getIO();
        io.to(room).emit(event, payload);
    } catch (err) {
        // Non-fatal when called from background workers or CLI contexts without Socket.IO
        logger.debug({ event, room, err: err.message }, 'Socket emit skipped');
    }
}

function emitOccasionCreated(occasion) {
    const tenantId = occasion?.tenantId?.toString();
    if (tenantId) {
        safeToRoom(`tenant:${tenantId}`, 'occasion:created', { occasion, timestamp: new Date() });
    }
}

function emitOccasionUpdated(occasion) {
    const tenantId = occasion?.tenantId?.toString();
    if (tenantId) {
        safeToRoom(`tenant:${tenantId}`, 'occasion:updated', { occasion, timestamp: new Date() });
    }
}

function emitOccasionDeleted(tenantId, occasionId) {
    if (tenantId) {
        safeToRoom(`tenant:${tenantId.toString()}`, 'occasion:deleted', { occasionId, timestamp: new Date() });
    }
}

function emitAttendanceUpdated(attendance) {
    const tenantId = attendance?.tenantId?.toString();
    if (tenantId) {
        safeToRoom(`tenant:${tenantId}`, 'occasion:attendance-updated', { attendance, timestamp: new Date() });
    }
}

function emitGroupCreated(group) {
    const tenantId = group?.tenantId?.toString();
    if (tenantId) {
        safeToRoom(`tenant:${tenantId}`, 'group:created', { group, timestamp: new Date() });
    }
}

function emitGroupUpdated(group) {
    const tenantId = group?.tenantId?.toString();
    if (tenantId) {
        safeToRoom(`tenant:${tenantId}`, 'group:updated', { group, timestamp: new Date() });
    }
}

function emitGroupDeleted(tenantId, groupId) {
    if (tenantId) {
        safeToRoom(`tenant:${tenantId.toString()}`, 'group:deleted', { groupId, timestamp: new Date() });
    }
}

function emitUserCreated(user) {
    const tenantId = user?.tenantId?.toString();
    if (tenantId) {
        safeToRoom(`tenant:${tenantId}`, 'user:created', { user, timestamp: new Date() });
    }
}

function emitUserUpdated(user) {
    const tenantId = user?.tenantId?.toString();
    if (tenantId) {
        safeToRoom(`tenant:${tenantId}`, 'user:updated', { user, timestamp: new Date() });
    }
}

function emitUserDeleted(tenantId, userId) {
    if (tenantId) {
        safeToRoom(`tenant:${tenantId.toString()}`, 'user:deleted', { userId, timestamp: new Date() });
    }
}

function emitEventsGrouped(tenantId, groupedParties) {
    if (tenantId) {
        safeToRoom(`tenant:${tenantId.toString()}`, 'occasion:events-grouped', { groupedParties, timestamp: new Date() });
    }
}

function emitOccasionsFetched(tenantId, occasions) {
    if (tenantId) {
        safeToRoom(`tenant:${tenantId.toString()}`, 'occasion:fetched-all', { occasions, timestamp: new Date() });
    }
}

function emitNewAnnouncement(groupId, message) {
    if (groupId) {
        safeToRoom(`announcement:${groupId.toString()}`, 'announcement:new_message', { message, timestamp: new Date() });
    }
}

function emitAnnouncementReaction(groupId, messageId, reactions) {
    if (groupId) {
        safeToRoom(`announcement:${groupId.toString()}`, 'announcement:reaction_updated', { messageId, reactions, timestamp: new Date() });
    }
}

function emitAnnouncementPollUpdate(groupId, messageId, poll) {
    if (groupId) {
        safeToRoom(`announcement:${groupId.toString()}`, 'announcement:poll_updated', { messageId, poll, timestamp: new Date() });
    }
}

function emitAnnouncementGroupUpdated(groupId, group) {
    if (groupId) {
        safeToRoom(`announcement:${groupId.toString()}`, 'announcement:group_updated', { group, timestamp: new Date() });
    }
}

function emitAnnouncementMessageEdited(groupId, messageId, content, isEdited) {
    if (groupId) {
        safeToRoom(`announcement:${groupId.toString()}`, 'announcement:message_edited', { messageId, content, isEdited, timestamp: new Date() });
    }
}

function emitAnnouncementMessageDeleted(groupId, messageId) {
    if (groupId) {
        safeToRoom(`announcement:${groupId.toString()}`, 'announcement:message_deleted', { messageId, timestamp: new Date() });
    }
}

function emitAnnouncementMessagePinned(groupId, message) {
    if (groupId) {
        safeToRoom(`announcement:${groupId.toString()}`, 'announcement:message_pinned', {
            groupId: groupId.toString(),
            message,
            timestamp: new Date(),
        });
    }
}

function emitAnnouncementMessageUnpinned(groupId) {
    if (groupId) {
        safeToRoom(`announcement:${groupId.toString()}`, 'announcement:message_unpinned', {
            groupId: groupId.toString(),
            timestamp: new Date(),
        });
    }
}

module.exports = {
    emitOccasionCreated,
    emitOccasionUpdated,
    emitOccasionDeleted,
    emitAttendanceUpdated,
    emitEventsGrouped,
    emitOccasionsFetched,
    emitGroupCreated,
    emitGroupUpdated,
    emitGroupDeleted,
    emitUserCreated,
    emitUserUpdated,
    emitUserDeleted,
    emitNewAnnouncement,
    emitAnnouncementReaction,
    emitAnnouncementPollUpdate,
    emitAnnouncementGroupUpdated,
    emitAnnouncementMessageEdited,
    emitAnnouncementMessageDeleted,
    emitAnnouncementMessagePinned,
    emitAnnouncementMessageUnpinned,
};
