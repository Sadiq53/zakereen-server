const VocalSession = require('../models/vocalSession');
const AppError = require('../utils/AppError');

const sameId = (a, b) => Boolean(a && b && String(a) === String(b));

exports.createSession = async (data, tenantId = null) => {
    const newSession = new VocalSession({
        ...data,
        tenantId: tenantId || null,
    });
    await newSession.save();
    return newSession;
};

exports.updateSession = async (id, updateData, caller) => {
    const session = await VocalSession.findById(id);
    if (!session) {
        throw new AppError('Vocal session not found', 404);
    }

    if (caller && caller.role !== 'rootadmin') {
        if (!session.tenantId || !sameId(session.tenantId, caller.tenantId)) {
            throw new AppError('You do not have permission to update this vocal session.', 403);
        }
    }

    Object.keys(updateData).forEach((key) => {
        if (key === 'tenantId' && caller?.role !== 'rootadmin') return;
        session[key] = updateData[key];
    });

    return await session.save();
};

exports.deleteSession = async (id, caller) => {
    const session = await VocalSession.findById(id);
    if (!session) {
        throw new AppError('Vocal session not found', 404);
    }

    if (caller && caller.role !== 'rootadmin') {
        if (!session.tenantId || !sameId(session.tenantId, caller.tenantId)) {
            throw new AppError('You do not have permission to delete this vocal session.', 403);
        }
    }

    await VocalSession.deleteOne({ _id: id });
    return true;
};

exports.fetchActiveSessions = async (tenantId = null) => {
    const query = { isActive: true };
    if (tenantId) {
        query.$or = [{ tenantId: null }, { tenantId }];
    }
    return await VocalSession.find(query).sort({ order: 1, createdAt: 1 }).lean();
};

exports.fetchAllSessions = async (tenantId = null) => {
    const query = tenantId ? { $or: [{ tenantId: null }, { tenantId }] } : {};
    return await VocalSession.find(query).sort({ order: 1, createdAt: 1 }).lean();
};

exports.fetchSessionById = async (id, tenantId = null, caller = null) => {
    const session = await VocalSession.findById(id).lean();
    if (!session) {
        throw new AppError('Vocal session not found', 404);
    }

    if (caller?.role !== 'rootadmin' && session.tenantId && !sameId(session.tenantId, tenantId)) {
        throw new AppError('Vocal session not found', 404);
    }

    return session;
};
