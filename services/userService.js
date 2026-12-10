const mongoose = require('mongoose');
const userClient = require('../models/users');
const groupClient = require('../models/group');
const Tenant = require('../models/tenant');
const { validatePassword, hashPassword, generateToken } = require('../middlewares/auth');
const { ALL_ROLES, canManageRole, isAtLeast } = require('../middlewares/validateUtils');
const AppError = require('../utils/AppError');
const { emitUserCreated, emitUserUpdated, emitUserDeleted, emitGroupUpdated } = require('../utils/socketEmit');
const auditService = require('./auditService');
const { invalidateTenantStats } = require('./tenantService');
const { tenantQuery, tenantMatch } = require('../utils/tenantScope');
const { resolveUserGroup, sameGroup } = require('../utils/resolveUserGroup');
const { escapeRegex } = require('../utils/regexUtils');
const { withTransaction, sessionOpts } = require('../utils/withTransaction');
const {
    prepareAnnouncementSyncForTenants,
    syncUsersInTransaction,
    removeUserFromAnnouncementGroups,
} = require('./announcementSyncService');

exports.getMe = async (user) => {
    return user;
};

exports.getAllUsers = async (tenantId) => {
    const query = tenantQuery(tenantId);
    return await userClient.find(query).select('-attendence -fcmTokens -userpass').lean();
};

exports.fetchPaginatedUsers = async (tenantId, options) => {
    const page = Math.max(1, parseInt(options.page, 10) || 1);
    const limit = Math.min(Math.max(1, parseInt(options.limit, 10) || 20), 100);
    const { search, jamaat, role, sort, party } = options;
    const skip = (page - 1) * limit;

    const matchStage = tenantMatch(tenantId);

    if (search) {
        const safeSearch = escapeRegex(search);
        matchStage.$or = [
            { fullname: { $regex: safeSearch, $options: 'i' } },
            { userid: { $regex: safeSearch, $options: 'i' } }
        ];
    }

    if (party) {
        matchStage.belongsto = { $regex: escapeRegex(party), $options: 'i' };
    }

    if (jamaat) {
        const matchingTenants = await Tenant.find({ name: { $regex: escapeRegex(jamaat), $options: 'i' } }).select('_id').lean();
        const tenantIds = matchingTenants.map(t => t._id);
        if (matchStage.tenantId) {
            if (!tenantIds.find(id => id.toString() === matchStage.tenantId.toString())) {
                matchStage.tenantId = new mongoose.Types.ObjectId(); 
            }
        } else {
            matchStage.tenantId = { $in: tenantIds };
        }
    }

    if (role) {
        matchStage.role = role;
    }

    const pipeline = [
        { $match: matchStage },
        {
            $addFields: {
                attendanceCount: {
                    $cond: {
                        if: { $isArray: "$attendence" },
                        then: { $size: "$attendence" },
                        else: 0
                    }
                }
            }
        }
    ];

    if (!tenantId) {
        pipeline.push(
            {
                $lookup: {
                    from: "tenants",
                    localField: "tenantId",
                    foreignField: "_id",
                    as: "tenantInfo"
                }
            },
            {
                $addFields: {
                    jamaatName: { $arrayElemAt: ["$tenantInfo.name", 0] }
                }
            },
            {
                $project: {
                    tenantInfo: 0
                }
            }
        );
    }

    // Sorting
    let sortStage = { createdat: -1 };
    if (sort) {
        if (sort === 'attendance_high') sortStage = { attendanceCount: -1 };
        else if (sort === 'attendance_low') sortStage = { attendanceCount: 1 };
        else if (sort === 'oldest') sortStage = { createdat: 1 };
        else if (sort === 'name_asc') sortStage = { fullname: 1 };
        else if (sort === 'name_desc') sortStage = { fullname: -1 };
    }
    pipeline.push({ $sort: sortStage });

    const countPipeline = [...pipeline];
    countPipeline.push({ $count: 'total' });
    const countResult = await userClient.aggregate(countPipeline);
    const totalCount = countResult.length > 0 ? countResult[0].total : 0;

    pipeline.push({ $skip: skip }, { $limit: limit }, { $project: { userpass: 0, fcmTokens: 0 } });
    
    // Add populate-like lookup for belongsto if needed, but we keep it fast
    const users = await userClient.aggregate(pipeline);

    return {
        users,
        totalCount,
        totalPages: Math.ceil(totalCount / limit),
        currentPage: page
    };
};

exports.updateUserTitle = async (id, title, caller) => {
    const query = tenantQuery(caller.role === 'rootadmin' ? null : caller.tenantId, { _id: id });
    const userToUpdate = await userClient.findOne(query);
    if (!userToUpdate) {
        throw new AppError("User not found.", 404);
    }

    const isSelf = caller.userid === userToUpdate.userid;
    const isHighestRoleManagingSame = caller.role === userToUpdate.role && isAtLeast(caller.role, 'superadmin');
    if (!isSelf && !isHighestRoleManagingSame && !canManageRole(caller.role, userToUpdate.role)) {
        throw new AppError("You do not have permission to modify this user.", 403);
    }

    if (!isSelf && caller.role === 'groupadmin' && !sameGroup(userToUpdate, caller)) {
        throw new AppError("You can only update members from your own group.", 403);
    }

    userToUpdate.title = title;
    await userToUpdate.save();
    emitUserUpdated(userToUpdate);
    return userToUpdate;
};

exports.getUserById = async (tenantId, id) => {
    const query = tenantQuery(tenantId, { _id: id });
    const user = await userClient.findOne(query);
    if (!user) {
        throw new AppError("User not found.", 404);
    }
    return user;
};

exports.getUserCount = async (tenantId) => {
    const query = tenantQuery(tenantId);
    return await userClient.countDocuments(query);
};

exports.getGroupUserCount = async (tenantId, groupIdOrName) => {
    // Accept either a group _id (source of truth) or a name (legacy). Resolve the
    // group, then count by groupId with a name fallback for un-migrated rows.
    const group = mongoose.Types.ObjectId.isValid(groupIdOrName)
        ? await groupClient.findOne(tenantQuery(tenantId, { _id: groupIdOrName }))
        : await groupClient.findOne(tenantQuery(tenantId, { name: groupIdOrName }));
    if (!group) {
        return await userClient.countDocuments(tenantQuery(tenantId, { belongsto: groupIdOrName }));
    }
    return await userClient.countDocuments(
        tenantQuery(tenantId, { $or: [{ groupId: group._id }, { belongsto: group.name }] })
    );
};

exports.deleteUser = async (id, replacementAdminId, creator) => {
    const idFilter = mongoose.Types.ObjectId.isValid(id)
        ? { $or: [{ userid: String(id) }, { _id: id }] }
        : { userid: String(id) };
    const deleteQuery = tenantQuery(creator.role === 'rootadmin' ? null : creator.tenantId, idFilter);
    const preCheck = await userClient.findOne(deleteQuery);
    if (!preCheck) {
        throw new AppError("User not found.", 404);
    }

    if (String(preCheck._id) === String(creator._id)) {
        throw new AppError("You cannot delete your own account.", 400);
    }

    if (!canManageRole(creator.role, preCheck.role)) {
        throw new AppError("You do not have permission to delete this user.", 403);
    }

    if (creator.role === 'groupadmin' && !sameGroup(preCheck, creator)) {
        throw new AppError("You can only delete members from your own group.", 403);
    }

    const { userObjectId, userTenantId, groupIdForEmit, newAdminDoc } = await withTransaction(async (session) => {
        const opts = sessionOpts(session);
        const userToDelete = await userClient.findOne(deleteQuery).session(session);
        if (!userToDelete) {
            throw new AppError("User not found.", 404);
        }

        const { belongsto, groupId, _id: objId, tenantId: uTenantId } = userToDelete;
        let group = null;

        if (groupId) {
            group = await groupClient.findById(groupId).session(session);
        } else if (belongsto) {
            group = await groupClient.findOne({ tenantId: uTenantId, name: belongsto }).session(session);
        }

        let updatedNewAdmin = null;
        if (group) {
            const remainingMembers = (group.members || [])
                .map(String)
                .filter((memberId) => memberId !== String(objId));
            const isDeletingGroupAdmin = Boolean(group.admin && String(group.admin) === String(objId));

            if (replacementAdminId) {
                if (String(replacementAdminId) === String(objId)) {
                    throw new AppError("Replacement admin cannot be the user being deleted.", 400);
                }
                const newAdmin = await userClient.findOne({ _id: replacementAdminId, tenantId: uTenantId }).session(session);
                if (!newAdmin || !remainingMembers.includes(String(replacementAdminId))) {
                    throw new AppError("Replacement admin not found in this group.", 400);
                }
                if (newAdmin.role === 'member') {
                    newAdmin.role = 'groupadmin';
                }
                newAdmin.groupId = group._id;
                newAdmin.belongsto = group.name;
                await newAdmin.save(opts);
                updatedNewAdmin = newAdmin;

                await groupClient.updateOne(
                    { _id: group._id },
                    { $pull: { members: String(objId) }, $set: { admin: String(replacementAdminId) } },
                    opts
                );
            } else {
                if (isDeletingGroupAdmin && remainingMembers.length > 0) {
                    throw new AppError("Select a replacement admin before deleting this group admin.", 400);
                }
                const pullSetUpdate = isDeletingGroupAdmin
                    ? { $pull: { members: String(objId) }, $set: { admin: '' } }
                    : { $pull: { members: String(objId) } };
                await groupClient.updateOne({ _id: group._id }, pullSetUpdate, opts);
            }
        }

        await removeUserFromAnnouncementGroups(objId, session);

        const deletionResult = await userClient.deleteOne({ _id: objId }, opts);
        if (deletionResult.deletedCount === 0) {
            throw new AppError("Failed to delete user.", 500);
        }

        return {
            userObjectId: objId,
            userTenantId: uTenantId,
            groupIdForEmit: group ? group._id : null,
            newAdminDoc: updatedNewAdmin,
        };
    });

    if (newAdminDoc) {
        emitUserUpdated(newAdminDoc);
    }
    emitUserDeleted(creator.tenantId || userTenantId, userObjectId);
    if (groupIdForEmit) {
        const updatedGroup = await groupClient.findById(groupIdForEmit);
        if (updatedGroup) {
            emitGroupUpdated(updatedGroup);
        }
    }

    invalidateTenantStats(userTenantId);

    const updatedUsers = await userClient.find(tenantQuery(creator.tenantId)).select('-attendence -fcmTokens -userpass').lean();
    const updatedGroups = await groupClient.find(tenantQuery(creator.tenantId)).lean();

    return { user: updatedUsers, group: updatedGroups };
};

exports.updateUserStatus = async (caller, idOrUserid, isActive) => {
    const idFilter = mongoose.Types.ObjectId.isValid(idOrUserid)
        ? { $or: [{ _id: idOrUserid }, { userid: String(idOrUserid) }] }
        : { userid: String(idOrUserid) };
    const query = tenantQuery(caller.role === 'rootadmin' ? null : caller.tenantId, idFilter);
    const target = await userClient.findOne(query).select('-attendence -fcmTokens -userpass');

    if (!target) {
        throw new AppError("User not found.", 404);
    }

    if (String(target._id) === String(caller._id)) {
        throw new AppError("You cannot disable or enable your own account.", 400);
    }

    if (target.role === 'rootadmin') {
        throw new AppError("Root admin accounts cannot be disabled.", 403);
    }

    if (!canManageRole(caller.role, target.role)) {
        throw new AppError("You do not have permission to change this user's status.", 403);
    }

    if (caller.role === 'groupadmin' && !sameGroup(target, caller)) {
        throw new AppError("You can only change status for members in your own group.", 403);
    }

    const nextActive = Boolean(isActive);
    const updatedUser = await withTransaction(async (session) => {
        const opts = sessionOpts(session);
        const doc = await userClient.findById(target._id).select('-attendence -fcmTokens -userpass').session(session);
        if (!doc) {
            throw new AppError("User not found.", 404);
        }

        doc.isActive = nextActive;
        doc.disabledAt = nextActive ? null : new Date();
        doc.updatedat = new Date();
        await doc.save(opts);

        await auditService.logAudit(
            caller,
            nextActive ? 'USER_ENABLED' : 'USER_DISABLED',
            'USER',
            doc._id,
            { userid: doc.userid, isActive: nextActive },
            '',
            '',
            session
        );

        return doc;
    });

    emitUserUpdated(updatedUser);
    invalidateTenantStats(updatedUser.tenantId);
    return updatedUser;
};

exports.loginUser = async (userid, userpass) => {
    if (!userid || !userpass) {
        throw new AppError("Username and password are required.", 400);
    }

    const ITS = String(userid).trim();
    const user = await userClient.findOne({ userid: ITS }).select('+userpass');

    if (!user) {
        throw new AppError("Username or password is not valid.", 401);
    }

    if (typeof userpass !== 'string') {
        throw new AppError("Invalid password format.", 400);
    }

    if (!user.userpass || typeof user.userpass !== 'string') {
        throw new AppError("Username or password is not valid.", 401);
    }

    const passwordMatch = await validatePassword(userpass, user.userpass);
    if (!passwordMatch) {
        throw new AppError("Username or password is not valid.", 401);
    }

    if (user.isActive === false) {
        throw new AppError("Your account has been disabled. Please contact your Jamaat admin.", 403);
    }

    // Block login for users belonging to suspended/inactive/deleted tenants
    if (user.role !== 'rootadmin' && user.tenantId) {
        const tenant = await Tenant.findById(user.tenantId).select('status').lean();
        if (!tenant || tenant.status === 'deleted') {
            throw new AppError("Your organization was not found.", 403);
        }
        if (tenant.status === 'suspended') {
            throw new AppError("Your organization has been suspended. Please contact support.", 403);
        }
        if (tenant.status !== 'active') {
            throw new AppError("Your organization is not currently active.", 403);
        }
    }

    const token = generateToken(user);
    return {
        token,
        mustChangePassword: Boolean(user.mustChangePassword),
    };
};

exports.createUser = async (creator, userData) => {
    if (!userData.role) userData.role = 'member';
    let { fullname, phone, userid, belongsto, role, title } = userData;

    if (!ALL_ROLES.includes(role)) {
        throw new AppError(`Invalid role '${role}'. Must be one of: ${ALL_ROLES.join(', ')}`, 400);
    }

    if (creator.role === 'groupadmin') {
        if (role !== 'member' && role !== 'groupadmin') {
            throw new AppError("Group admins can only create members or transfer admin rights.", 403);
        }
        belongsto = creator.belongsto;
        userData.belongsto = creator.belongsto;
    }

    const isTransfer = creator.role === 'groupadmin' && role === 'groupadmin';
    if (!isTransfer && !canManageRole(creator.role, role)) {
        throw new AppError("You cannot create a user with a role equal to or higher than your own.", 403);
    }

    if (!fullname || !userid || !title) {
        throw new AppError("All required fields (fullname, userid, title) must be provided.", 400);
    }

    let tenantId = creator.tenantId;
    if (creator.role === 'rootadmin') {
        if (!userData.tenantId) {
            if (creator.tenantId) {
                tenantId = creator.tenantId;
            } else {
                throw new AppError('Root admin must specify a tenantId when creating users.', 400);
            }
        } else {
            tenantId = userData.tenantId;
        }
    } else if (userData.tenantId && String(userData.tenantId) !== String(creator.tenantId)) {
        throw new AppError("You cannot create a user in a different Jamaat.", 403);
    }

    if (tenantId) {
        const tenant = await Tenant.findById(tenantId);
        if (tenant) {
            const currentUserCount = await userClient.countDocuments({ tenantId });
            if (currentUserCount >= tenant.maxUsers) {
                throw new AppError(`Cannot create user. This Jamaat has reached its maximum user limit of ${tenant.maxUsers}.`, 403);
            }
        }
    }

    const globalExistingUser = await userClient.findOne({ userid });
    if (globalExistingUser) {
        throw new AppError("A user with this userid already exists on the platform. Userid must be globally unique.", 400);
    }

    const { phone: userPhone, email: userEmail } = userData;
    const conflictOr = [];
    if (userPhone) conflictOr.push({ phone: userPhone });
    if (userEmail) conflictOr.push({ email: userEmail });

    if (conflictOr.length > 0) {
        const existingUser = await userClient.findOne({
            tenantId,
            $or: conflictOr,
        });
        if (existingUser) {
            throw new AppError("A user with the same email or phone already exists in your Jamaat.", 400);
        }
    }

    const hashedPass = await hashPassword(String(userid));
    await prepareAnnouncementSyncForTenants(tenantId ? [tenantId] : [], creator?._id);

    const { newUser, targetGroupId } = await withTransaction(async (session) => {
        const opts = sessionOpts(session);
        let targetGroup = null;
        if (belongsto) {
            targetGroup = await groupClient.findOne({ tenantId, name: belongsto }).session(session);
            if (!targetGroup) {
                throw new AppError(`Group '${belongsto}' does not exist in the selected Jamaat.`, 400);
            }
        }

        const userDoc = new userClient({
            ...userData,
            tenantId,
            groupId: targetGroup ? targetGroup._id : null,
            userpass: hashedPass,
            mustChangePassword: true,
            createdat: new Date(),
            updatedat: new Date(),
        });

        await userDoc.save(opts);
        await syncUsersInTransaction([userDoc], { session });

        if (targetGroup && role !== 'member') {
            const groupAdminData = targetGroup.admin
                ? await userClient.findById(targetGroup.admin).session(session)
                : null;

            if (groupAdminData && groupAdminData.role === 'groupadmin') {
                groupAdminData.role = 'member';
                await groupAdminData.save(opts);
            }

            targetGroup.admin = String(userDoc._id);
            await targetGroup.save(opts);
        }

        if (targetGroup) {
            await groupClient.updateOne(
                { _id: targetGroup._id },
                { $addToSet: { members: String(userDoc._id) } },
                opts
            );
        }

        await auditService.logAudit(
            creator,
            'USER_CREATED',
            'USER',
            userDoc._id,
            { newUser: { userid: userDoc.userid, role: userDoc.role, belongsto: userDoc.belongsto } },
            '',
            '',
            session
        );

        return { newUser: userDoc, targetGroupId: targetGroup ? targetGroup._id : null };
    });

    invalidateTenantStats(tenantId);

    emitUserCreated(newUser);
    if (targetGroupId) {
        const updatedGroup = await groupClient.findById(targetGroupId);
        if (updatedGroup) emitGroupUpdated(updatedGroup);
    }

    return newUser;
};

exports.updateUser = async (updater, userid, updatePayload) => {
    const query = tenantQuery(updater.role === 'rootadmin' ? null : updater.tenantId, { userid });
    const userToUpdate = await userClient.findOne(query);
    if (!userToUpdate) {
        throw new AppError("User not found.", 404);
    }

    const isSelf = updater.userid === userid;

    if (isSelf) {
        const allowedSelfFields = ['fullname', 'phone', 'email', 'address', 'title'];
        const updateData = {};
        for (const field of allowedSelfFields) {
            if (updatePayload[field] !== undefined) {
                updateData[field] = updatePayload[field];
            }
        }

        if (updatePayload.newPassword && updatePayload.newPassword.trim().length >= 4) {
            updateData.userpass = await hashPassword(updatePayload.newPassword.trim());
            updateData.mustChangePassword = false;
        }

        const { email, phone } = updateData;
        if (email || phone) {
            const conflictQuery = [];
            if (email) conflictQuery.push({ email, userid: { $ne: userid } });
            if (phone) conflictQuery.push({ phone, userid: { $ne: userid } });

            if (conflictQuery.length > 0) {
                const existingUser = await userClient.findOne({
                    tenantId: userToUpdate.tenantId,
                    $or: conflictQuery,
                });
                if (existingUser) {
                    throw new AppError("User with the same email or phone already exists.", 400);
                }
            }
        }

        Object.assign(userToUpdate, updateData);
        userToUpdate.updatedat = Date.now();
        await userToUpdate.save();
        
        emitUserUpdated(userToUpdate);
        invalidateTenantStats(userToUpdate.tenantId);
        
        return userToUpdate;
    }

    if (!canManageRole(updater.role, userToUpdate.role)) {
        throw new AppError("You do not have permission to update this user.", 403);
    }

    if (updater.role === 'groupadmin' && !sameGroup(userToUpdate, updater)) {
        throw new AppError("You can only update members in your own group.", 403);
    }

    if (updatePayload.role) {
        if (updater.role === 'groupadmin') {
            if (!['member', 'groupadmin'].includes(updatePayload.role)) {
                throw new AppError("Group admins can only assign member or groupadmin roles.", 403);
            }
        } else if (!canManageRole(updater.role, updatePayload.role)) {
            throw new AppError("You cannot assign a role equal to or higher than your own.", 403);
        }
    }

    const { email, phone } = updatePayload;
    if (email || phone) {
        const conflictQuery = [];
        if (email) conflictQuery.push({ email, userid: { $ne: userid } });
        if (phone) conflictQuery.push({ phone, userid: { $ne: userid } });

        if (conflictQuery.length > 0) {
            const existingUser = await userClient.findOne({
                tenantId: userToUpdate.tenantId,
                $or: conflictQuery,
            });
            if (existingUser) {
                throw new AppError("User with the same email or phone already exists in your Jamaat.", 400);
            }
        }
    }

    const adminNewPassword = updatePayload.newPassword;

    const forbiddenFields = ['userpass', 'userid', '_id', '__v', 'newPassword'];
    for (const field of forbiddenFields) {
        delete updatePayload[field];
    }

    const newHashedAdminPass = (adminNewPassword && adminNewPassword.trim().length >= 4)
        ? await hashPassword(adminNewPassword.trim())
        : null;

    await prepareAnnouncementSyncForTenants(
        userToUpdate.tenantId ? [userToUpdate.tenantId] : [],
        updater?._id
    );

    const { savedUser, unsetAdminGroupId } = await withTransaction(async (session) => {
        const opts = sessionOpts(session);
        const target = await userClient.findOne(query).session(session);
        if (!target) {
            throw new AppError("User not found.", 404);
        }

        if (newHashedAdminPass) {
            target.userpass = newHashedAdminPass;
            target.mustChangePassword = true;
        }

        const oldRole = target.role;
        const nextPayload = { ...updatePayload };

        if (['admin', 'superadmin'].includes(oldRole) && nextPayload.role && !['admin', 'superadmin', 'rootadmin'].includes(nextPayload.role)) {
            if (target.groupId || target.belongsto) {
                const group = await resolveUserGroup(target, session);
                if (group && String(group.admin) === String(target._id)) {
                    nextPayload.role = 'groupadmin';
                } else {
                    nextPayload.role = 'member';
                }
            } else {
                nextPayload.role = 'member';
            }
        }

        if (Object.prototype.hasOwnProperty.call(nextPayload, 'belongsto')) {
            if (nextPayload.belongsto) {
                const newGroup = await groupClient.findOne({ tenantId: target.tenantId, name: nextPayload.belongsto }).session(session);
                nextPayload.groupId = newGroup ? newGroup._id : null;
            } else {
                nextPayload.groupId = null;
            }
        }

        Object.assign(target, nextPayload);
        target.updatedat = Date.now();
        await target.save(opts);
        await syncUsersInTransaction([target], {
            session,
            reconcileTenantAdmins: updatePayload.role !== undefined,
        });

        let clearedGroupId = null;
        if (nextPayload.role === 'member' && oldRole === 'groupadmin' && (target.groupId || target.belongsto)) {
            const group = await resolveUserGroup(target, session);
            if (group && String(group.admin) === String(target._id)) {
                await groupClient.updateOne(
                    { _id: group._id },
                    { $unset: { admin: "" } },
                    opts
                );
                clearedGroupId = group._id;
            }
        }

        return { savedUser: target, unsetAdminGroupId: clearedGroupId };
    });

    if (unsetAdminGroupId) {
        const updatedGroup = await groupClient.findById(unsetAdminGroupId);
        if (updatedGroup) emitGroupUpdated(updatedGroup);
    }

    emitUserUpdated(savedUser);
    invalidateTenantStats(savedUser.tenantId);

    return savedUser;
};

// ── Party / Jamaat transfers ─────────────────────────────────────────────────
// Called by the admin panel with the user's Mongo _id in the URL param; accept
// either _id or ITS userid for robustness.

const findUserByIdOrUserid = async (idOrUserid) => {
    if (mongoose.Types.ObjectId.isValid(idOrUserid)) {
        const byId = await userClient.findById(idOrUserid);
        if (byId) return byId;
    }
    return userClient.findOne({ userid: String(idOrUserid) });
};

/**
 * Detach a user from their CURRENT group, handling group-admin succession.
 * If the user is the group's designated admin, a successor (newAdminId) must be
 * promoted first — unless the group has no other members, in which case the
 * admin slot is left empty (the transfer-role flow now supports direct assign).
 */
const detachFromCurrentGroup = async (user, newAdminId, session = null) => {
    const opts = sessionOpts(session);
    const group = await resolveUserGroup(user, session);
    if (!group) return { updatedGroup: null, updatedSuccessor: null };

    const isCurrentAdmin = group.admin && String(group.admin) === String(user._id);
    let updatedSuccessor = null;

    if (isCurrentAdmin) {
        const otherMembers = (group.members || []).filter((m) => String(m) !== String(user._id));
        if (newAdminId) {
            if (!otherMembers.includes(String(newAdminId))) {
                throw new AppError('The chosen successor is not a member of the current group.', 400);
            }
            const successor = await userClient.findById(newAdminId).session(session);
            if (!successor) throw new AppError('Successor user not found.', 400);
            if (successor.role === 'member') successor.role = 'groupadmin';
            successor.groupId = group._id;
            successor.belongsto = group.name;
            await successor.save(opts);
            group.admin = String(newAdminId);
            updatedSuccessor = successor;
        } else if (otherMembers.length > 0) {
            throw new AppError('This user is the Group Admin. Assign a successor (newAdminId) before transferring.', 400);
        } else {
            group.admin = '';
        }
    }

    group.members = (group.members || []).filter((m) => String(m) !== String(user._id));
    await group.save(opts);
    return { updatedGroup: group, updatedSuccessor };
};

exports.transferParty = async (caller, idOrUserid, newPartyName, newAdminId) => {
    if (!isAtLeast(caller.role, 'groupadmin')) {
        throw new AppError('Access denied.', 403);
    }

    const { user, newGroup, detachResult } = await withTransaction(async (session) => {
        const opts = sessionOpts(session);
        const userDoc = mongoose.Types.ObjectId.isValid(idOrUserid)
            ? (await userClient.findById(idOrUserid).session(session)) || (await userClient.findOne({ userid: String(idOrUserid) }).session(session))
            : await userClient.findOne({ userid: String(idOrUserid) }).session(session);
        if (!userDoc) throw new AppError('User not found.', 404);

        if (caller.role !== 'rootadmin' && String(userDoc.tenantId || '') !== String(caller.tenantId || '')) {
            throw new AppError('You cannot transfer users from another Jamaat.', 403);
        }
        if (caller.role === 'groupadmin' && !sameGroup(userDoc, caller)) {
            throw new AppError('You can only transfer members of your own group.', 403);
        }

        const targetGroup = await groupClient.findOne({ tenantId: userDoc.tenantId, name: newPartyName }).session(session);
        if (!targetGroup) {
            throw new AppError(`Party '${newPartyName}' does not exist in this Jamaat.`, 404);
        }
        if (userDoc.groupId && String(userDoc.groupId) === String(targetGroup._id)) {
            throw new AppError('User is already in this party.', 400);
        }

        const detached = await detachFromCurrentGroup(userDoc, newAdminId, session);

        if (!targetGroup.members.includes(String(userDoc._id))) {
            targetGroup.members.push(String(userDoc._id));
        }
        await targetGroup.save(opts);

        userDoc.belongsto = targetGroup.name;
        userDoc.groupId = targetGroup._id;
        if (userDoc.role === 'groupadmin') userDoc.role = 'member';
        userDoc.updatedat = new Date();
        await userDoc.save(opts);

        return { user: userDoc, newGroup: targetGroup, detachResult: detached };
    });

    if (detachResult.updatedSuccessor) emitUserUpdated(detachResult.updatedSuccessor);
    if (detachResult.updatedGroup) emitGroupUpdated(detachResult.updatedGroup);
    emitGroupUpdated(newGroup);
    emitUserUpdated(user);
    invalidateTenantStats(user.tenantId);
    return user;
};

exports.transferJamaat = async (caller, idOrUserid, newTenantId, newPartyName, newAdminId) => {
    if (caller.role !== 'rootadmin') {
        throw new AppError('Only the root admin can transfer users between Jamaats.', 403);
    }

    await prepareAnnouncementSyncForTenants([newTenantId], caller?._id);

    const { user, newGroup, oldTenantId, detachResult } = await withTransaction(async (session) => {
        const opts = sessionOpts(session);
        const userDoc = mongoose.Types.ObjectId.isValid(idOrUserid)
            ? (await userClient.findById(idOrUserid).session(session)) || (await userClient.findOne({ userid: String(idOrUserid) }).session(session))
            : await userClient.findOne({ userid: String(idOrUserid) }).session(session);
        if (!userDoc) throw new AppError('User not found.', 404);

        const tenant = await Tenant.findById(newTenantId).session(session).lean();
        if (!tenant || tenant.status === 'deleted') {
            throw new AppError('Target Jamaat not found.', 404);
        }
        if (String(userDoc.tenantId || '') === String(newTenantId)) {
            throw new AppError('User is already in this Jamaat.', 400);
        }

        let targetGroup = null;
        if (newPartyName) {
            targetGroup = await groupClient.findOne({ tenantId: newTenantId, name: newPartyName }).session(session);
            if (!targetGroup) {
                throw new AppError(`Party '${newPartyName}' does not exist in the target Jamaat.`, 404);
            }
        }

        const detached = await detachFromCurrentGroup(userDoc, newAdminId, session);

        const prevTenantId = userDoc.tenantId;
        userDoc.tenantId = newTenantId;

        if (targetGroup) {
            if (!targetGroup.members.includes(String(userDoc._id))) {
                targetGroup.members.push(String(userDoc._id));
            }
            await targetGroup.save(opts);
            userDoc.belongsto = targetGroup.name;
            userDoc.groupId = targetGroup._id;
        } else {
            userDoc.belongsto = '';
            userDoc.groupId = null;
        }

        if (userDoc.role === 'groupadmin') userDoc.role = 'member';
        userDoc.updatedat = new Date();
        await userDoc.save(opts);

        await syncUsersInTransaction([userDoc], {
            session,
            previousTenantIdsByUser: prevTenantId
                ? new Map([[userDoc._id.toString(), prevTenantId]])
                : null,
            removeFromOldCustomGroups: userDoc.role !== 'rootadmin',
            reconcileTenantAdmins: true,
        });

        return { user: userDoc, newGroup: targetGroup, oldTenantId: prevTenantId, detachResult: detached };
    });

    if (detachResult.updatedSuccessor) emitUserUpdated(detachResult.updatedSuccessor);
    if (detachResult.updatedGroup) emitGroupUpdated(detachResult.updatedGroup);
    if (newGroup) emitGroupUpdated(newGroup);
    emitUserUpdated(user);
    if (oldTenantId) invalidateTenantStats(oldTenantId);
    invalidateTenantStats(newTenantId);
    return user;
};

exports.addFcmToken = async (user, token) => {
    if (!token) {
        throw new AppError("Token is required.", 400);
    }

    await userClient.findByIdAndUpdate(
        user._id,
        { $addToSet: { fcmTokens: token }, updatedat: new Date() }
    );
};

exports.removeFcmToken = async (user, token) => {
    if (!token) {
        throw new AppError("Token is required.", 400);
    }

    await userClient.findByIdAndUpdate(
        user._id,
        { $pull: { fcmTokens: token }, updatedat: new Date() }
    );
};

exports.bulkInsertUsers = async (caller, usersArray) => {
    if (!Array.isArray(usersArray) || usersArray.length === 0) {
        throw new AppError("No users provided for bulk insert.", 400);
    }

    // 1. Preparation
    const userids = [];
    const groupnames = new Set();
    const validUsers = [];
    const result = {
        successCount: 0,
        updatedCount: 0,
        skippedCount: 0,
        skippedDetails: [],
        errors: []
    };

    // Filter missing required fields and collect IDs/groups
    for (const u of usersArray) {
        if (!u.userid || !u.fullname || !u.role) {
            result.skippedCount++;
            result.skippedDetails.push(`Row missing required fields (userid, fullname, role): ${JSON.stringify(u)}`);
            continue;
        }

        const targetTenantId = caller.role === 'rootadmin' ? (u.tenantId || caller.tenantId || caller.userTenantId) : caller.tenantId;
        
        if (!targetTenantId) {
            result.skippedCount++;
            result.skippedDetails.push(`User ${u.userid}: Could not determine Jamaat/Tenant.`);
            continue;
        }

        const isAllowedRole = caller.role === 'rootadmin' || u.role === 'member' || canManageRole(caller.role, u.role);
        if (!isAllowedRole) {
            result.skippedCount++;
            result.skippedDetails.push(`User ${u.userid}: Insufficient permissions to assign role '${u.role}'.`);
            continue;
        }

        const formattedUser = {
            ...u,
            targetTenantId: new mongoose.Types.ObjectId(targetTenantId)
        };

        userids.push(formattedUser.userid);
        if (formattedUser.groupname) {
            groupnames.add(formattedUser.groupname);
            formattedUser.belongsto = formattedUser.groupname;
        } else if (formattedUser.belongsto) {
            groupnames.add(formattedUser.belongsto);
        }

        validUsers.push(formattedUser);
    }

    if (validUsers.length === 0) {
        return result;
    }

    // 2.5 Batch Hash Passwords for NEW users outside transaction (CPU intensive)
    const preExistingUsers = await userClient.find({ userid: { $in: userids } }, 'userid').lean();
    const preExistingSet = new Set(preExistingUsers.map((u) => String(u.userid)));
    const newUsersToHash = validUsers.filter((u) => !preExistingSet.has(String(u.userid)));
    const hashedPasswordsMap = new Map();
    const BATCH_SIZE = 20;

    for (let i = 0; i < newUsersToHash.length; i += BATCH_SIZE) {
        const batch = newUsersToHash.slice(i, i + BATCH_SIZE);
        const hashes = await Promise.all(
            batch.map((u) => hashPassword(String(u.userid)))
        );
        batch.forEach((u, idx) => hashedPasswordsMap.set(String(u.userid), hashes[idx]));
    }

    const tenantIds = Array.from(new Set(validUsers.map((u) => String(u.targetTenantId))));
    await prepareAnnouncementSyncForTenants(tenantIds, caller?._id);

    // 3. Build & execute DB writes atomically inside a transaction
    const finalCounts = await withTransaction(async (session) => {
        const opts = sessionOpts(session);
        const existingUsersList = await userClient.find({ userid: { $in: userids } }).session(session).lean();
        const existingUsersMap = new Map();
        existingUsersList.forEach((user) => existingUsersMap.set(String(user.userid), user));

        const existingGroupsList = await groupClient.find({
            name: { $in: Array.from(groupnames).map((name) => new RegExp(`^${escapeRegex(name)}$`, 'i')) },
            tenantId: { $in: tenantIds },
        }).session(session);

        const existingGroupsMap = new Map();
        existingGroupsList.forEach((g) => existingGroupsMap.set(`${g.tenantId.toString()}_${g.name.toLowerCase()}`, g));

        const bulkUserOps = [];
        const groupUpdates = new Map();
        const syncedAnnouncementUsers = [];
        let successCount = 0;
        let updatedCount = 0;

        for (const u of validUsers) {
            const tenantKey = u.targetTenantId.toString();
            const existingUser = existingUsersMap.get(String(u.userid));

            let groupName = u.belongsto;
            let groupKey = groupName ? `${tenantKey}_${groupName.toLowerCase()}` : null;
            let groupObj = groupKey ? (groupUpdates.get(groupKey) || existingGroupsMap.get(groupKey)) : null;

            if (groupName && !groupObj) {
                groupObj = new groupClient({
                    tenantId: u.targetTenantId,
                    name: groupName,
                    members: [],
                    admin: '',
                });
                groupUpdates.set(groupKey, groupObj);
                existingGroupsMap.set(groupKey, groupObj);
            }

            const isTipper = u.title && u.title.toLowerCase() === 'tipper';
            let finalRole = u.role;

            if (existingUser) {
                const updateDoc = {
                    fullname: u.fullname,
                    role: finalRole,
                    title: u.title,
                    belongsto: groupName,
                    groupId: groupObj ? groupObj._id : null,
                };
                if (u.phone) updateDoc.phone = u.phone;
                if (u.address) updateDoc.address = u.address;

                if (groupObj && isTipper) {
                    updateDoc.role = 'groupadmin';
                    finalRole = 'groupadmin';

                    if (groupObj.admin && String(groupObj.admin) !== String(existingUser._id)) {
                        bulkUserOps.push({
                            updateOne: {
                                filter: { _id: groupObj.admin },
                                update: { $set: { role: 'member', title: 'co-tipper' } },
                            },
                        });
                    }
                    groupObj.admin = String(existingUser._id);
                }

                bulkUserOps.push({
                    updateOne: {
                        filter: { userid: u.userid },
                        update: { $set: updateDoc, $currentDate: { updatedat: true } },
                    },
                });

                if (groupObj) {
                    const memberIdStr = String(existingUser._id);
                    if (!groupObj.members.includes(memberIdStr)) {
                        groupObj.members.push(memberIdStr);
                    }
                }

                syncedAnnouncementUsers.push({
                    _id: existingUser._id,
                    tenantId: existingUser.tenantId || u.targetTenantId,
                    role: finalRole,
                });

                updatedCount++;
            } else {
                const newUser_id = new mongoose.Types.ObjectId();

                if (groupObj && isTipper) {
                    finalRole = 'groupadmin';
                    if (groupObj.admin) {
                        bulkUserOps.push({
                            updateOne: {
                                filter: { _id: groupObj.admin },
                                update: { $set: { role: 'member', title: 'co-tipper' } },
                            },
                        });
                    }
                    groupObj.admin = String(newUser_id);
                }

                const hashedPass = hashedPasswordsMap.get(String(u.userid)) || await hashPassword(String(u.userid));

                bulkUserOps.push({
                    insertOne: {
                        document: {
                            _id: newUser_id,
                            userid: u.userid,
                            fullname: u.fullname,
                            phone: u.phone,
                            address: u.address,
                            role: finalRole,
                            title: u.title,
                            belongsto: groupName,
                            groupId: groupObj ? groupObj._id : null,
                            tenantId: u.targetTenantId,
                            userpass: hashedPass,
                            mustChangePassword: true,
                            createdat: new Date(),
                            updatedat: new Date(),
                        },
                    },
                });

                if (groupObj) {
                    groupObj.members.push(String(newUser_id));
                }

                syncedAnnouncementUsers.push({
                    _id: newUser_id,
                    tenantId: u.targetTenantId,
                    role: finalRole,
                });

                successCount++;
            }
        }

        if (bulkUserOps.length > 0) {
            await userClient.bulkWrite(bulkUserOps, opts);
        }

        const groupSavePromises = [];
        for (const group of groupUpdates.values()) {
            groupSavePromises.push(group.save(opts));
        }
        for (const group of existingGroupsMap.values()) {
            if (!group.isNew && group.isModified && group.isModified()) {
                groupSavePromises.push(group.save(opts));
            }
        }

        await Promise.all(groupSavePromises);
        await syncUsersInTransaction(syncedAnnouncementUsers, { session });
        return { successCount, updatedCount };
    });

    result.successCount = finalCounts.successCount;
    result.updatedCount = finalCounts.updatedCount;
    for (const tid of tenantIds) {
        invalidateTenantStats(tid);
    }

    return result;
};
