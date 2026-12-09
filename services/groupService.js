const groupClient = require('../models/group');
const userClient = require('../models/users');
const { hashPassword } = require('../middlewares/auth');
const AppError = require('../utils/AppError');
const { emitGroupCreated, emitGroupUpdated, emitGroupDeleted, emitUserUpdated } = require('../utils/socketEmit');
const { tenantQuery } = require('../utils/tenantScope');
const { resolveUserGroup } = require('../utils/resolveUserGroup');
const { withTransaction, sessionOpts } = require('../utils/withTransaction');
const {
    prepareAnnouncementSyncForTenants,
    syncUsersInTransaction,
} = require('./announcementSyncService');

exports.getAllGroups = async (tenantId) => {
    const query = tenantQuery(tenantId);
    return await groupClient.find(query).lean();
};

exports.getGroupById = async (tenantId, groupId) => {
    const query = tenantQuery(tenantId, { _id: groupId });
    const group = await groupClient.findOne(query);
    if (!group) {
        throw new AppError('Group not found.', 404);
    }
    return group;
};

exports.createGroup = async (tenantId, name, adminId, userDetails) => {
    if (!adminId && !userDetails) {
        throw new AppError('Either adminId or userDetails must be provided.', 400);
    }

    // Hash password outside the transaction so bcrypt CPU work never holds DB locks
    const preHashedPass = userDetails ? await hashPassword(String(userDetails.userid)) : null;
    await prepareAnnouncementSyncForTenants(tenantId ? [tenantId] : [], adminId || null);

    const { newGroup, createdUser } = await withTransaction(async (session) => {
        const opts = sessionOpts(session);
        const existingGroup = await groupClient.findOne({ tenantId, name }).session(session);
        if (existingGroup) {
            throw new AppError('Group with this name already exists.', 400);
        }

        if (userDetails) {
            const orConditions = [{ userid: userDetails.userid }];
            if (userDetails.phone) {
                orConditions.push({ phone: userDetails.phone });
            }
            const existingUser = await userClient.findOne({ tenantId, $or: orConditions }).session(session);
            if (existingUser) {
                throw new AppError('A user with the same ITS ID or phone already exists.', 400);
            }
        }

        let groupAdmin;
        let userDoc = null;

        if (adminId) {
            const adminUser = await userClient.findOne({ _id: adminId, tenantId }).session(session);
            if (!adminUser) {
                throw new AppError('Invalid admin ID. User not found in this Jamaat.', 400);
            }
            groupAdmin = adminId;
            userDoc = adminUser;
            adminUser.belongsto = name;
            if (adminUser.role === 'member') {
                adminUser.role = 'groupadmin';
            }
            await adminUser.save(opts);
        } else {
            userDoc = new userClient({
                ...userDetails,
                tenantId,
                belongsto: name,
                role: 'groupadmin',
                title: userDetails.title || 'Mulla',
                userpass: preHashedPass,
                mustChangePassword: true,
            });
            await userDoc.save(opts);
            groupAdmin = userDoc._id;
        }

        const groupDoc = new groupClient({
            tenantId,
            name,
            admin: String(groupAdmin),
            members: [String(groupAdmin)],
        });
        await groupDoc.save(opts);

        if (userDoc) {
            userDoc.groupId = groupDoc._id;
            await userDoc.save(opts);
            await syncUsersInTransaction([userDoc], { session });
        }

        return { newGroup: groupDoc, createdUser: userDoc };
    });

    emitGroupCreated(newGroup);
    if (createdUser) {
        emitUserUpdated(createdUser);
    }

    return {
        group: newGroup,
        ...(createdUser && { user: createdUser }),
    };
};

exports.updateGroup = async (tenantId, caller, groupId, name) => {
    const group = await withTransaction(async (session) => {
        const opts = sessionOpts(session);
        const query = tenantQuery(tenantId, { _id: groupId });
        const groupDoc = await groupClient.findOne(query).session(session);
        if (!groupDoc) {
            throw new AppError('Group not found.', 404);
        }

        if (caller.role === 'groupadmin' && (!groupDoc.admin || groupDoc.admin.toString() !== caller._id.toString())) {
            throw new AppError('Access denied. You can only update your own group.', 403);
        }

        const oldName = groupDoc.name;
        groupDoc.name = name || groupDoc.name;
        groupDoc.updatedat = new Date();
        await groupDoc.save(opts);

        if (name && name !== oldName) {
            await userClient.updateMany(
                tenantQuery(tenantId, { groupId: groupDoc._id }),
                { $set: { belongsto: groupDoc.name } },
                opts
            );
            await userClient.updateMany(
                tenantQuery(tenantId, { belongsto: oldName, groupId: null }),
                { $set: { belongsto: groupDoc.name } },
                opts
            );
        }

        return groupDoc;
    });

    emitGroupUpdated(group);
    return group;
};

exports.deleteGroup = async (tenantId, groupId) => {
    const group = await withTransaction(async (session) => {
        const opts = sessionOpts(session);
        const query = tenantQuery(tenantId, { _id: groupId });
        const deleted = await groupClient.findOneAndDelete(query, opts);
        if (!deleted) {
            throw new AppError('Group not found.', 404);
        }

        if (deleted.admin) {
            const oldAdminUser = await userClient.findById(deleted.admin).session(session);
            if (oldAdminUser && oldAdminUser.role === 'groupadmin') {
                oldAdminUser.role = 'member';
                await oldAdminUser.save(opts);
            }
        }

        await userClient.updateMany(
            tenantQuery(tenantId, { $or: [{ groupId: deleted._id }, { belongsto: deleted.name }] }),
            { $set: { belongsto: '', groupId: null } },
            opts
        );

        return deleted;
    });

    emitGroupDeleted(group.tenantId, groupId);
};

exports.transferRole = async (tenantId, caller, groupId, newAdminId) => {
    const { group, newAdminUser, oldAdminUser } = await withTransaction(async (session) => {
        const opts = sessionOpts(session);
        const query = tenantQuery(tenantId, { _id: groupId });
        const groupDoc = await groupClient.findOne(query).session(session);
        if (!groupDoc) {
            throw new AppError('Group not found.', 404);
        }

        if (caller.role === 'groupadmin' && (!groupDoc.admin || groupDoc.admin.toString() !== caller._id.toString())) {
            throw new AppError('Access denied. You can only transfer admin for your own group.', 403);
        }

        const newAdmin = await userClient.findOne({ _id: newAdminId, tenantId: groupDoc.tenantId }).session(session);
        if (!newAdmin) {
            throw new AppError('Invalid new admin ID. User not found in this Jamaat.', 400);
        }

        if (newAdmin.role === 'member') {
            newAdmin.role = 'groupadmin';
            await newAdmin.save(opts);
        }

        const oldAdmin = groupDoc.admin ? await userClient.findById(groupDoc.admin).session(session) : null;
        if (oldAdmin && oldAdmin.role === 'groupadmin' && String(oldAdmin._id) !== String(newAdmin._id)) {
            oldAdmin.role = 'member';
            await oldAdmin.save(opts);
        }

        groupDoc.admin = String(newAdminId);
        if (!groupDoc.members.includes(String(newAdminId))) {
            groupDoc.members.push(String(newAdminId));
        }
        groupDoc.updatedat = new Date();
        await groupDoc.save(opts);

        if (String(newAdmin.groupId) !== String(groupDoc._id) || newAdmin.belongsto !== groupDoc.name) {
            newAdmin.groupId = groupDoc._id;
            newAdmin.belongsto = groupDoc.name;
            await newAdmin.save(opts);
        }

        return { group: groupDoc, newAdminUser: newAdmin, oldAdminUser: oldAdmin };
    });

    emitGroupUpdated(group);
    emitUserUpdated(newAdminUser);
    if (oldAdminUser) {
        emitUserUpdated(oldAdminUser);
    }

    return group;
};

exports.addMember = async (tenantId, caller, groupId, userId) => {
    const { group, user } = await withTransaction(async (session) => {
        const opts = sessionOpts(session);
        const query = tenantQuery(tenantId, { _id: groupId });
        const groupDoc = await groupClient.findOne(query).session(session);
        if (!groupDoc) {
            throw new AppError('Group not found.', 404);
        }

        if (caller.role === 'groupadmin' && (!groupDoc.admin || groupDoc.admin.toString() !== caller._id.toString())) {
            throw new AppError('You can only add members to your own group.', 403);
        }

        if (groupDoc.members.includes(String(userId))) {
            throw new AppError('User is already a member of this group.', 400);
        }

        const userDoc = await userClient.findOne(tenantQuery(tenantId, { _id: userId })).session(session);
        if (!userDoc) {
            throw new AppError('User not found.', 400);
        }

        if (groupDoc.admin && userDoc.role === 'groupadmin') {
            throw new AppError('Cannot assign groupadmin if the group already has one.', 400);
        }

        groupDoc.members.push(String(userId));
        groupDoc.updatedat = new Date();
        userDoc.belongsto = groupDoc.name;
        userDoc.groupId = groupDoc._id;
        await userDoc.save(opts);
        await groupDoc.save(opts);

        return { group: groupDoc, user: userDoc };
    });

    emitGroupUpdated(group);
    emitUserUpdated(user);
    return group;
};

exports.transferMember = async (tenantId, caller, groupId, userId, newGroupId) => {
    const { group, newGroup, user } = await withTransaction(async (session) => {
        const opts = sessionOpts(session);

        const groupDoc = await groupClient.findOne(tenantQuery(tenantId, { _id: groupId })).session(session);
        if (caller.role === 'groupadmin') {
            if (!groupDoc || !groupDoc.admin || groupDoc.admin.toString() !== caller._id.toString()) {
                throw new AppError('You can only transfer members from your own group.', 403);
            }
        }

        const newGroupDoc = await groupClient.findOne(tenantQuery(tenantId, { _id: newGroupId })).session(session);
        const userDoc = await userClient.findOne(tenantQuery(tenantId, { _id: userId })).session(session);

        if (!groupDoc || !newGroupDoc) {
            throw new AppError('Group not found.', 404);
        }

        if (!userDoc || !groupDoc.members.includes(String(userId))) {
            throw new AppError('User is not a member of this group.', 400);
        }

        groupDoc.members = groupDoc.members.filter((member) => member.toString() !== String(userId));
        groupDoc.updatedat = new Date();
        await groupDoc.save(opts);

        if (!newGroupDoc.members.includes(String(userId))) {
            newGroupDoc.members.push(String(userId));
        }
        newGroupDoc.updatedat = new Date();
        userDoc.belongsto = newGroupDoc.name;
        userDoc.groupId = newGroupDoc._id;
        await userDoc.save(opts);
        await newGroupDoc.save(opts);

        return { group: groupDoc, newGroup: newGroupDoc, user: userDoc };
    });

    emitGroupUpdated(group);
    emitGroupUpdated(newGroup);
    emitUserUpdated(user);

    return newGroup;
};

exports.removeMember = async (tenantId, caller, groupId, userId) => {
    const { group, user } = await withTransaction(async (session) => {
        const opts = sessionOpts(session);
        const query = tenantQuery(tenantId, { _id: groupId });
        const groupDoc = await groupClient.findOne(query).session(session);
        if (!groupDoc) {
            throw new AppError('Group not found.', 404);
        }

        if (caller.role === 'groupadmin' && (!groupDoc.admin || groupDoc.admin.toString() !== caller._id.toString())) {
            throw new AppError('You can only remove members from your own group.', 403);
        }

        const userDoc = await userClient.findOne(tenantQuery(tenantId, { _id: userId })).session(session);
        if (!userDoc || !groupDoc.members.includes(String(userId))) {
            throw new AppError('User is not a member of this group.', 400);
        }

        groupDoc.members = groupDoc.members.filter((member) => member.toString() !== String(userId));
        groupDoc.updatedat = new Date();
        userDoc.belongsto = '';
        userDoc.groupId = null;
        await userDoc.save(opts);
        await groupDoc.save(opts);

        return { group: groupDoc, user: userDoc };
    });

    emitGroupUpdated(group);
    emitUserUpdated(user);
};

exports.leaveGroup = async (tenantId, caller, userId) => {
    if (caller._id.toString() !== userId) {
        throw new AppError('You can only leave a group for yourself.', 403);
    }

    if (!caller.groupId && !caller.belongsto) {
        throw new AppError('You are not in any group.', 400);
    }

    const { group, updatedCaller } = await withTransaction(async (session) => {
        const opts = sessionOpts(session);
        const userDoc = await userClient.findById(caller._id).session(session);
        if (!userDoc) {
            throw new AppError('User not found.', 404);
        }

        const groupDoc = await resolveUserGroup(userDoc);
        if (!groupDoc) {
            throw new AppError('Group not found.', 404);
        }

        if (groupDoc.admin && groupDoc.admin.toString() === userDoc._id.toString()) {
            throw new AppError('You must transfer admin rights before leaving the group.', 400);
        }

        await groupClient.updateOne(
            { _id: groupDoc._id },
            { $pull: { members: String(userId) }, $set: { updatedat: new Date() } },
            opts
        );
        const refreshedGroup = await groupClient.findById(groupDoc._id).session(session);

        userDoc.belongsto = '';
        userDoc.groupId = null;
        await userDoc.save(opts);

        return { group: refreshedGroup || groupDoc, updatedCaller: userDoc };
    });

    emitGroupUpdated(group);
    emitUserUpdated(updatedCaller);
};
