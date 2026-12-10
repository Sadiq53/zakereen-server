const socketIO = require('socket.io');
const jwt = require('jsonwebtoken');
const AnnouncementGroup = require('../models/announcementGroup');
const Tenant = require('../models/tenant');
const User = require('../models/users');
const mongoose = require('mongoose');
const logger = require('../utils/logger');

let io;

const initializeSocket = (server) => {
    const allowedOrigins = process.env.ALLOWED_ORIGINS
        ? process.env.ALLOWED_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean)
        : ['http://localhost:3000', 'http://localhost:3001'];

    io = socketIO(server, {
        cors: {
            origin: allowedOrigins,
            methods: ['GET', 'POST'],
            allowedHeaders: [
                'Content-Type',
                'Authorization',
                'X-Tenant-Id',
                'ngrok-skip-browser-warning',
                'Cache-Control',
                'Pragma',
            ],
            credentials: true,
        },
    });

    // Optional Redis adapter hook when @socket.io/redis-adapter is installed for horizontal scaling
    try {
        const { createAdapter } = require('@socket.io/redis-adapter');
        const { createRedisClient } = require('./redis');
        const pubClient = createRedisClient('socket-pub', { maxRetriesPerRequest: null });
        const subClient = createRedisClient('socket-sub', { maxRetriesPerRequest: null });
        if (pubClient && subClient) {
            io.adapter(createAdapter(pubClient, subClient));
            logger.info('Socket.IO Redis adapter enabled');
        }
    } catch (_) {
        // Optional dependency not installed; single-node in-memory adapter active
    }

    // ── Authentication & Active-Tenant Middleware ─────────────────────────────
    io.use(async (socket, next) => {
        const token = socket.handshake.auth?.token;

        if (!token) {
            return next(new Error('Authentication required: no token provided'));
        }

        try {
            const decoded = jwt.verify(token, process.env.JWT_SECRET);
            const activeUser = await User.findOne({ userid: String(decoded.userid) })
                .select('_id userid role tenantId isActive')
                .lean();

            if (!activeUser) {
                return next(new Error('Authentication failed: user no longer exists'));
            }
            if (activeUser.isActive === false) {
                return next(new Error('Authentication failed: account is disabled'));
            }

            if (activeUser.role !== 'rootadmin') {
                if (!activeUser.tenantId) {
                    return next(new Error('Authentication failed: user has no tenant'));
                }
                const tenant = await Tenant.findById(activeUser.tenantId).select('status').lean();
                if (!tenant || tenant.status !== 'active') {
                    return next(new Error('Authentication failed: organization is suspended or inactive'));
                }
            }

            socket.user = {
                _id: activeUser._id.toString(),
                userid: activeUser.userid,
                role: activeUser.role,
                tenantId: activeUser.tenantId ? activeUser.tenantId.toString() : null,
            };
            next();
        } catch (err) {
            return next(new Error('Authentication failed: invalid or expired token'));
        }
    });

    // ── Connection Handler ───────────────────────────────────────────────────
    io.on('connection', (socket) => {
        logger.info({ socketId: socket.id, userId: socket.user?._id, tenantId: socket.user?.tenantId }, 'Socket connected');

        socket.on('joinTenant', (tenantId) => {
            if (!tenantId) return;

            const isRootAdmin = socket.user.role === 'rootadmin';
            const isOwnTenant = socket.user.tenantId &&
                socket.user.tenantId.toString() === tenantId.toString();

            if (isRootAdmin || isOwnTenant) {
                socket.join(`tenant:${tenantId}`);
            } else {
                socket.emit('error', { message: 'Unauthorized: cannot join this tenant room' });
            }
        });

        socket.on('joinAnnouncementGroup', async (groupId) => {
            if (!groupId) return;

            try {
                if (!mongoose.Types.ObjectId.isValid(groupId)) {
                    return socket.emit('error', { message: 'Invalid group ID' });
                }

                if (socket.user.tenantId) {
                    const tenant = await Tenant.findById(socket.user.tenantId).select('settings').lean();
                    if (tenant?.settings?.announcementEnabled === false) {
                        return socket.emit('error', { message: 'Announcement service is disabled for your Jamaat' });
                    }
                }

                const group = await AnnouncementGroup.findById(groupId)
                    .select('type tenantId members admins')
                    .lean();

                if (!group) {
                    return socket.emit('error', { message: 'Group not found' });
                }

                const isRootAdmin = socket.user.role === 'rootadmin';
                let authorized = false;

                if (isRootAdmin) {
                    authorized = true;
                } else if (group.type === 'global_jamiat') {
                    authorized = true;
                } else if (group.type === 'tenant_jamaat') {
                    authorized = socket.user.tenantId &&
                        group.tenantId &&
                        socket.user.tenantId.toString() === group.tenantId.toString();
                } else if (group.type === 'custom') {
                    const userId = socket.user._id?.toString();
                    authorized = group.members?.some((m) => m.toString() === userId)
                        || group.admins?.some((a) => a.toString() === userId);
                }

                if (authorized) {
                    socket.join(`announcement:${groupId}`);
                } else {
                    socket.emit('error', { message: 'Unauthorized: cannot join this announcement group' });
                }
            } catch (err) {
                logger.error({ err, socketId: socket.id, userId: socket.user?._id }, 'Error authorizing group join');
                socket.emit('error', { message: 'Failed to join group' });
            }
        });

        socket.on('leaveAnnouncementGroup', (groupId) => {
            if (groupId) {
                socket.leave(`announcement:${groupId}`);
            }
        });

        socket.on('disconnect', () => {
            logger.info({ socketId: socket.id, userId: socket.user?._id }, 'Socket disconnected');
        });
    });

    return io;
};

const getIO = () => {
    if (!io) {
        throw new Error('Socket.io not initialized!');
    }
    return io;
};

const closeSocket = async () => {
    if (!io) return;
    await new Promise((resolve) => {
        io.close(() => resolve());
    });
    io = null;
};

module.exports = {
    initializeSocket,
    getIO,
    closeSocket,
};
