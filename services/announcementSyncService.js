const mongoose = require('mongoose');
const AnnouncementGroup = require('../models/announcementGroup');
const Tenant = require('../models/tenant');
const User = require('../models/users');
const { sessionOpts } = require('../utils/withTransaction');
const { emitAnnouncementGroupUpdated } = require('../utils/socketEmit');
const logger = require('../utils/logger');

const DEFAULT_GLOBAL_JAMIAT_DESCRIPTION =
    'Official announcements for all Jamaat members across the Jamiat.';

const indexedConnections = new WeakSet();
const indexSyncPromises = new WeakMap();

const getGlobalJamiatName = () =>
    (process.env.GLOBAL_JAMIAT_NAME || 'Indore Jamiat').trim() || 'Indore Jamiat';

const normalizeName = (name) => String(name || '').replace(/\s+/g, ' ').trim();

const buildTenantGroupName = (tenantName) => {
    const clean = String(tenantName || '').trim() || 'Jamaat';
    return `${clean} Announcements`;
};

const buildTenantGroupDescription = (tenantName) => {
    const clean = String(tenantName || '').trim() || 'Jamaat';
    return `Official announcements for ${clean} Jamaat members.`;
};

const toObjectId = (value) => {
    if (!value) return null;
    if (value instanceof mongoose.Types.ObjectId) return value;
    if (typeof value === 'object' && value._id) return toObjectId(value._id);
    if (!mongoose.Types.ObjectId.isValid(value)) return null;
    return new mongoose.Types.ObjectId(String(value));
};

const dedupeObjectIds = (values = []) => {
    const seen = new Set();
    const out = [];
    for (const v of values) {
        const oid = toObjectId(v);
        if (!oid) continue;
        const key = oid.toString();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(oid);
    }
    return out;
};

const sameId = (a, b) => Boolean(a && b && String(a) === String(b));

/**
 * Ensures AnnouncementGroup partial unique indexes are synced once per Mongoose
 * connection so upgraded databases drop stale non-unique conflicting indexes.
 */
async function ensureAnnouncementIndexes() {
    const conn = AnnouncementGroup.db;
    if (!conn || conn.readyState !== 1) return;
    if (indexedConnections.has(conn)) return;

    if (!indexSyncPromises.has(conn)) {
        const p = AnnouncementGroup.syncIndexes()
            .then(() => {
                indexedConnections.add(conn);
            })
            .catch((err) => {
                logger.warn({ err: err.message }, '[AnnouncementSync] syncIndexes failed');
                indexSyncPromises.delete(conn);
            });
        indexSyncPromises.set(conn, p);
    }

    await indexSyncPromises.get(conn);
}

/**
 * Resolves a valid User ObjectId for required `createdBy` when initializing a
 * default group, falling back cleanly to the earliest rootadmin in DB.
 */
async function resolveCreatorId(preferredCandidates = []) {
    const explicit = dedupeObjectIds(preferredCandidates);
    if (explicit.length > 0) return explicit[0];

    const rootAdmin = await User.findOne({ role: 'rootadmin' })
        .sort({ createdAt: 1, _id: 1 })
        .select('_id')
        .lean();
    return rootAdmin?._id || null;
}

/**
 * Performs an atomic upsert outside multi-document transactions, gracefully
 * retrying read+update on E11000 so concurrent first-writes never fail or
 * create duplicate singleton/per-tenant announcement groups.
 */
async function upsertSingletonGroupWithRetry(filter, setOnInsert, addToSetUpdate = null) {
    const updateDoc = { $setOnInsert: setOnInsert };
    if (addToSetUpdate && Object.keys(addToSetUpdate).length > 0) {
        updateDoc.$addToSet = addToSetUpdate;
    }

    try {
        return await AnnouncementGroup.findOneAndUpdate(filter, updateDoc, {
            upsert: true,
            new: true,
            setDefaultsOnInsert: true,
        });
    } catch (err) {
        if (err && err.code === 11000) {
            const existing = await AnnouncementGroup.findOne(filter);
            if (!existing) throw err;
            if (addToSetUpdate && Object.keys(addToSetUpdate).length > 0) {
                return await AnnouncementGroup.findOneAndUpdate(
                    { _id: existing._id },
                    { $addToSet: addToSetUpdate },
                    { new: true }
                );
            }
            return existing;
        }
        throw err;
    }
}

/**
 * Ensures the singleton `global_jamiat` announcement group exists and optionally
 * enrolls additional rootadmin/member/tenant IDs atomically.
 */
async function ensureGlobalJamiatGroup({
    actorId = null,
    tenantIds = [],
    memberIds = [],
    adminIds = [],
} = {}) {
    await ensureAnnouncementIndexes();

    const uniqueTenants = dedupeObjectIds(tenantIds);
    const uniqueAdmins = dedupeObjectIds(adminIds);
    const uniqueMembers = dedupeObjectIds([...memberIds, ...uniqueAdmins]);

    const existing = await AnnouncementGroup.findOne({ type: 'global_jamiat' })
        .select('_id')
        .lean();

    const addToSet = {};
    if (uniqueTenants.length > 0) addToSet.tenants = { $each: uniqueTenants };
    if (uniqueAdmins.length > 0) addToSet.admins = { $each: uniqueAdmins };
    if (uniqueMembers.length > 0) addToSet.members = { $each: uniqueMembers };

    if (existing) {
        if (Object.keys(addToSet).length === 0) {
            return await AnnouncementGroup.findById(existing._id);
        }
        return await AnnouncementGroup.findOneAndUpdate(
            { _id: existing._id },
            { $addToSet: addToSet },
            { new: true }
        );
    }

    const rootAdmins = await User.find({ role: 'rootadmin' }).select('_id').lean();
    const rootAdminIds = rootAdmins.map((u) => u._id);
    const creatorId = await resolveCreatorId([actorId, ...rootAdminIds]);
    if (!creatorId) {
        logger.debug('[AnnouncementSync] Skipping global_jamiat creation: no creator/rootadmin user exists yet');
        return null;
    }

    const insertAdmins = dedupeObjectIds([...uniqueAdmins, ...rootAdminIds]);
    const insertMembers = dedupeObjectIds([...uniqueMembers, ...insertAdmins]);

    const addToSetOnlyForConflict = {};
    if (uniqueTenants.length > 0) addToSetOnlyForConflict.tenants = { $each: uniqueTenants };
    if (insertAdmins.length > 0) addToSetOnlyForConflict.admins = { $each: insertAdmins };
    if (insertMembers.length > 0) addToSetOnlyForConflict.members = { $each: insertMembers };

    // On initial insert, avoid putting the same paths in both $setOnInsert and $addToSet
    try {
        return await AnnouncementGroup.findOneAndUpdate(
            { type: 'global_jamiat' },
            {
                $setOnInsert: {
                    name: getGlobalJamiatName(),
                    description: DEFAULT_GLOBAL_JAMIAT_DESCRIPTION,
                    type: 'global_jamiat',
                    tenantId: null,
                    tenants: uniqueTenants,
                    admins: insertAdmins,
                    members: insertMembers,
                    allowedSenders: [],
                    isReadOnly: true,
                    createdBy: creatorId,
                },
            },
            { upsert: true, new: true, setDefaultsOnInsert: true }
        );
    } catch (err) {
        if (err && err.code === 11000) {
            const raceExisting = await AnnouncementGroup.findOne({ type: 'global_jamiat' });
            if (raceExisting && Object.keys(addToSetOnlyForConflict).length > 0) {
                return await AnnouncementGroup.findOneAndUpdate(
                    { _id: raceExisting._id },
                    { $addToSet: addToSetOnlyForConflict },
                    { new: true }
                );
            }
            return raceExisting;
        }
        throw err;
    }
}

/**
 * Ensures a Jamaat tenant has its own `tenant_jamaat` announcement group AND is
 * enrolled in the singleton `global_jamiat` group.
 */
async function ensureTenantJamaatGroup(
    tenantOrId,
    { actorId = null, ensureGlobal = true, memberIds = [], adminIds = [] } = {}
) {
    await ensureAnnouncementIndexes();

    const tenant =
        tenantOrId && typeof tenantOrId === 'object' && tenantOrId.name
            ? tenantOrId
            : await Tenant.findById(tenantOrId).select('_id name status coordinator').lean();

    if (!tenant || tenant.status === 'deleted') {
        return null;
    }

    const extraAdminIds = dedupeObjectIds([tenant.coordinator, ...adminIds]);
    const extraMemberIds = dedupeObjectIds([...memberIds, ...extraAdminIds]);

    if (ensureGlobal) {
        await ensureGlobalJamiatGroup({
            actorId: actorId || tenant.coordinator,
            tenantIds: [tenant._id],
            memberIds: extraMemberIds,
        });
    }

    const existing = await AnnouncementGroup.findOne({
        tenantId: tenant._id,
        type: 'tenant_jamaat',
    })
        .select('_id')
        .lean();

    const addToSet = { tenants: tenant._id };
    if (extraAdminIds.length > 0) addToSet.admins = { $each: extraAdminIds };
    if (extraMemberIds.length > 0) addToSet.members = { $each: extraMemberIds };

    if (existing) {
        return await AnnouncementGroup.findOneAndUpdate(
            { _id: existing._id },
            { $addToSet: addToSet },
            { new: true }
        );
    }

    const creatorId = await resolveCreatorId([tenant.coordinator, actorId]);
    if (!creatorId) {
        logger.debug(
            { tenantId: String(tenant._id) },
            '[AnnouncementSync] Skipping tenant_jamaat creation: no creator user exists yet'
        );
        return null;
    }

    const tenantSuperAdmins = await User.find(
        { tenantId: tenant._id, role: { $in: ['superadmin', 'rootadmin'] } },
        '_id'
    ).lean();

    const initialAdmins = dedupeObjectIds([
        ...extraAdminIds,
        ...tenantSuperAdmins.map((u) => u._id),
        ...(extraAdminIds.length === 0 && tenantSuperAdmins.length === 0 ? [creatorId] : []),
    ]);

    const tenantUsers = await User.find({ tenantId: tenant._id }, '_id').lean();
    const initialMembers = dedupeObjectIds([
        ...extraMemberIds,
        ...tenantUsers.map((u) => u._id),
    ]);

    try {
        return await AnnouncementGroup.findOneAndUpdate(
            { tenantId: tenant._id, type: 'tenant_jamaat' },
            {
                $setOnInsert: {
                    name: buildTenantGroupName(tenant.name),
                    description: buildTenantGroupDescription(tenant.name),
                    type: 'tenant_jamaat',
                    tenantId: tenant._id,
                    tenants: [tenant._id],
                    admins: initialAdmins,
                    members: initialMembers,
                    allowedSenders: [],
                    isReadOnly: true,
                    createdBy: creatorId,
                },
            },
            { upsert: true, new: true, setDefaultsOnInsert: true }
        );
    } catch (err) {
        if (err && err.code === 11000) {
            const raceExisting = await AnnouncementGroup.findOne({
                tenantId: tenant._id,
                type: 'tenant_jamaat',
            });
            if (raceExisting) {
                return await AnnouncementGroup.findOneAndUpdate(
                    { _id: raceExisting._id },
                    { $addToSet: addToSet },
                    { new: true }
                );
            }
            return null;
        }
        throw err;
    }
}

/**
 * Ensures `global_jamiat` and each specified tenant's `tenant_jamaat` group exist
 * cleanly OUTSIDE a MongoDB transaction before transactional `$addToSet`/`$pull`
 * operations execute. Prevents E11000 inside transactions from aborting work.
 */
async function prepareAnnouncementSyncForTenants(tenantIds = [], actorId = null) {
    await ensureAnnouncementIndexes();

    const validTenantIds = dedupeObjectIds(tenantIds);
    await ensureGlobalJamiatGroup({ actorId, tenantIds: validTenantIds });

    if (validTenantIds.length === 0) return;

    const tenants = await Tenant.find({
        _id: { $in: validTenantIds },
        status: { $ne: 'deleted' },
    })
        .select('_id name status coordinator')
        .lean();

    for (const tenant of tenants) {
        await ensureTenantJamaatGroup(tenant, { actorId, ensureGlobal: false });
    }
}

/**
 * Atomically synchronizes one or more users' membership and admin privileges across
 * `global_jamiat` and their respective `tenant_jamaat` groups inside an optional
 * MongoDB transaction session.
 *
 * Caller should invoke `prepareAnnouncementSyncForTenants` before starting the
 * transaction so singleton/tenant groups are guaranteed to exist.
 */
async function syncUsersInTransaction(
    users = [],
    {
        session = null,
        previousTenantIdsByUser = null,
        removeFromOldCustomGroups = false,
        reconcileTenantAdmins = false,
    } = {}
) {
    if (!Array.isArray(users) || users.length === 0) return;
    const opts = sessionOpts(session);

    const globalMembersAdd = [];
    const globalAdminsAdd = [];
    const globalAdminsPull = [];
    const tenantBuckets = new Map();
    const touchedTenantIds = [];
    const pullOtherTenantsOps = [];

    for (const u of users) {
        const uid = toObjectId(u?._id);
        if (!uid) continue;

        const tid = toObjectId(u.tenantId);
        const role = u.role;

        globalMembersAdd.push(uid);
        if (role === 'rootadmin') {
            globalAdminsAdd.push(uid);
        } else if (reconcileTenantAdmins) {
            globalAdminsPull.push(uid);
        }

        if (tid) {
            const tidStr = tid.toString();
            touchedTenantIds.push(tid);
            if (!tenantBuckets.has(tidStr)) {
                tenantBuckets.set(tidStr, {
                    tenantId: tid,
                    membersAdd: [],
                    adminsAdd: [],
                    adminsPull: [],
                });
            }
            const bucket = tenantBuckets.get(tidStr);
            bucket.membersAdd.push(uid);
            if (role === 'superadmin' || role === 'rootadmin') {
                bucket.adminsAdd.push(uid);
            } else if (reconcileTenantAdmins) {
                bucket.adminsPull.push(uid);
            }
        }

        const prevTid =
            previousTenantIdsByUser instanceof Map
                ? toObjectId(previousTenantIdsByUser.get(uid.toString()))
                : null;
        if (prevTid && !sameId(prevTid, tid)) {
            pullOtherTenantsOps.push({ uid, prevTid, newTid: tid });
        }
    }

    const writePromises = [];

    // 1. Sync Global Jamiat (members, rootadmin admins, enrolled tenants)
    const uniqueGlobalMembersAdd = dedupeObjectIds(globalMembersAdd);
    const uniqueGlobalAdminsAdd = dedupeObjectIds(globalAdminsAdd);
    const uniqueTouchedTenants = dedupeObjectIds(touchedTenantIds);

    const globalAddToSet = {};
    if (uniqueGlobalMembersAdd.length > 0) globalAddToSet.members = { $each: uniqueGlobalMembersAdd };
    if (uniqueGlobalAdminsAdd.length > 0) globalAddToSet.admins = { $each: uniqueGlobalAdminsAdd };
    if (uniqueTouchedTenants.length > 0) globalAddToSet.tenants = { $each: uniqueTouchedTenants };

    if (Object.keys(globalAddToSet).length > 0) {
        writePromises.push(
            AnnouncementGroup.updateOne(
                { type: 'global_jamiat' },
                { $addToSet: globalAddToSet },
                opts
            )
        );
    }

    const uniqueGlobalAdminsPull = dedupeObjectIds(globalAdminsPull);
    if (uniqueGlobalAdminsPull.length > 0) {
        writePromises.push(
            AnnouncementGroup.updateOne(
                { type: 'global_jamiat' },
                { $pull: { admins: { $in: uniqueGlobalAdminsPull } } },
                opts
            )
        );
    }

    // 2. Sync each tenant's Jamaat announcement group in O(T) batch updates
    for (const bucket of tenantBuckets.values()) {
        const membersAdd = dedupeObjectIds(bucket.membersAdd);
        const adminsAdd = dedupeObjectIds(bucket.adminsAdd);
        const adminsPull = dedupeObjectIds(bucket.adminsPull);

        const addToSet = {};
        if (membersAdd.length > 0) addToSet.members = { $each: membersAdd };
        if (adminsAdd.length > 0) addToSet.admins = { $each: adminsAdd };

        if (Object.keys(addToSet).length > 0) {
            writePromises.push(
                AnnouncementGroup.updateOne(
                    { tenantId: bucket.tenantId, type: 'tenant_jamaat' },
                    { $addToSet: addToSet },
                    opts
                )
            );
        }

        if (adminsPull.length > 0) {
            writePromises.push(
                AnnouncementGroup.updateOne(
                    { tenantId: bucket.tenantId, type: 'tenant_jamaat' },
                    { $pull: { admins: { $in: adminsPull } } },
                    opts
                )
            );
        }
    }

    // 3. Remove transferred users from previous tenant's jamaat & custom groups
    for (const { uid, prevTid, newTid } of pullOtherTenantsOps) {
        const otherTenantFilter = newTid
            ? { type: 'tenant_jamaat', tenantId: { $ne: newTid } }
            : { type: 'tenant_jamaat', tenantId: prevTid };
        writePromises.push(
            AnnouncementGroup.updateMany(
                {
                    ...otherTenantFilter,
                    $or: [{ members: uid }, { admins: uid }, { allowedSenders: uid }],
                },
                { $pull: { members: uid, admins: uid, allowedSenders: uid } },
                opts
            )
        );

        if (removeFromOldCustomGroups) {
            writePromises.push(
                AnnouncementGroup.updateMany(
                    {
                        type: 'custom',
                        tenantId: prevTid,
                        $or: [{ members: uid }, { admins: uid }, { allowedSenders: uid }],
                    },
                    { $pull: { members: uid, admins: uid, allowedSenders: uid } },
                    opts
                )
            );
        }
    }

    await Promise.all(writePromises);
}

/**
 * Removes a deleted user from all announcement group arrays cleanly inside a transaction.
 */
async function removeUserFromAnnouncementGroups(userId, session = null) {
    const uid = toObjectId(userId);
    if (!uid) return;

    await AnnouncementGroup.updateMany(
        { $or: [{ members: uid }, { admins: uid }, { allowedSenders: uid }] },
        { $pull: { members: uid, admins: uid, allowedSenders: uid } },
        sessionOpts(session)
    );
}

/**
 * Removes a user from any `tenant_jamaat` group that does not match their
 * current `tenantId` (e.g., when a coordinator moves from one Jamaat to another).
 */
async function removeUserFromStaleTenantGroups(userId, activeTenantId, session = null) {
    const uid = toObjectId(userId);
    if (!uid) return;
    const activeTid = toObjectId(activeTenantId);
    const tenantFilter = activeTid ? { $ne: activeTid } : { $ne: null };

    await AnnouncementGroup.updateMany(
        {
            type: 'tenant_jamaat',
            tenantId: tenantFilter,
            $or: [{ members: uid }, { admins: uid }, { allowedSenders: uid }],
        },
        { $pull: { members: uid, admins: uid, allowedSenders: uid } },
        sessionOpts(session)
    );
}

/**
 * Updates default-named `tenant_jamaat` group name & description when a Jamaat
 * tenant is renamed, preserving manually customized group names.
 */
async function syncTenantRename(tenant, previousName) {
    if (!tenant || !tenant._id) return null;

    const ensured = await ensureTenantJamaatGroup(tenant, { ensureGlobal: true });
    if (!ensured) return null;

    if (!previousName || normalizeName(previousName) === normalizeName(tenant.name)) {
        return ensured;
    }

    const expectedOldDefault = normalizeName(buildTenantGroupName(previousName));
    if (normalizeName(ensured.name) === expectedOldDefault) {
        ensured.name = buildTenantGroupName(tenant.name);
        ensured.description = buildTenantGroupDescription(tenant.name);
        await ensured.save();

        const payload = await AnnouncementGroup.findById(ensured._id)
            .populate('admins', 'fullname profileImage role title belongsto')
            .populate('allowedSenders', 'fullname profileImage role title belongsto')
            .lean();
        if (payload) {
            emitAnnouncementGroupUpdated(ensured._id, payload);
        }
    }

    return ensured;
}

/**
 * Un-enrolls a soft-deleted Jamaat tenant and its members from `global_jamiat`.
 */
async function handleTenantSoftDeleted(tenantId) {
    const tid = toObjectId(tenantId);
    if (!tid) return;

    const tenantUsers = await User.find({ tenantId: tid }, '_id').lean();
    const userIds = tenantUsers.map((u) => u._id);

    const pullUpdate = { tenants: tid };
    if (userIds.length > 0) {
        pullUpdate.members = { $in: userIds };
    }

    await AnnouncementGroup.updateOne(
        { type: 'global_jamiat' },
        { $pull: pullUpdate }
    );
}

/**
 * Restores a reactivated Jamaat tenant's enrollment in `global_jamiat` and
 * re-syncs all of its members into both `tenant_jamaat` and `global_jamiat`.
 */
async function handleTenantReactivated(tenant) {
    if (!tenant || !tenant._id) return null;

    const group = await ensureTenantJamaatGroup(tenant, { ensureGlobal: true });
    const users = await User.find({ tenantId: tenant._id }, '_id tenantId role').lean();
    if (users.length > 0) {
        await syncUsersInTransaction(users, { reconcileTenantAdmins: true });
    }
    return group;
}

/**
 * Full idempotent reconciliation across the entire database:
 *  - Guarantees `global_jamiat` exists with all active/non-deleted tenants and
 *    members (and all `rootadmin`s as admins).
 *  - Guarantees every non-deleted tenant has its own `tenant_jamaat` group with
 *    accurate coordinator/superadmin `admins` and all Jamaat `members`.
 *  - Optionally normalizes whitespace in default tenant group names and prunes
 *    deleted/stale tenant or user IDs without overwriting custom settings.
 *
 * Used by server `bootstrap()` and `scripts/seedAnnouncements.js`.
 */
async function reconcileAllAnnouncementGroups({
    dryRun = false,
    pruneStale = true,
    normalizeDefaultNames = false,
} = {}) {
    await ensureAnnouncementIndexes();

    const [rootAdmins, activeTenants, deletedTenants, allUsers] = await Promise.all([
        User.find({ role: 'rootadmin' }).sort({ createdAt: 1, _id: 1 }).select('_id tenantId role').lean(),
        Tenant.find({ status: { $ne: 'deleted' } }).select('_id name status coordinator').lean(),
        Tenant.find({ status: 'deleted' }).select('_id name').lean(),
        User.find({}, '_id tenantId role').lean(),
    ]);

    const activeTenantIds = activeTenants.map((t) => t._id);
    const activeTenantIdSet = new Set(activeTenantIds.map((id) => id.toString()));
    const deletedTenantIdSet = new Set(deletedTenants.map((t) => t._id.toString()));

    const rootAdminIds = dedupeObjectIds(rootAdmins.map((u) => u._id));
    const creatorFallbackId = rootAdminIds[0] || allUsers[0]?._id || null;

    const usersByTenant = new Map();
    const activeUsersForGlobal = [];

    for (const u of allUsers) {
        const tidStr = u.tenantId ? u.tenantId.toString() : null;
        if (tidStr && deletedTenantIdSet.has(tidStr)) {
            continue;
        }
        if (tidStr && activeTenantIdSet.has(tidStr)) {
            if (!usersByTenant.has(tidStr)) usersByTenant.set(tidStr, []);
            usersByTenant.get(tidStr).push(u);
            activeUsersForGlobal.push(u);
        } else if (!tidStr) {
            activeUsersForGlobal.push(u);
        }
    }

    const report = {
        dryRun,
        creatorFallbackId: creatorFallbackId ? creatorFallbackId.toString() : null,
        globalGroup: null,
        tenantGroups: [],
        warnings: [],
    };

    if (!creatorFallbackId) {
        report.warnings.push('No rootadmin or user found; skipped creating missing groups.');
        return report;
    }

    // 1. Reconcile Global Jamiat group
    const existingGlobal = await AnnouncementGroup.findOne({ type: 'global_jamiat' }).lean();
    const desiredGlobalMembers = dedupeObjectIds(activeUsersForGlobal.map((u) => u._id));
    const desiredGlobalAdmins = rootAdminIds;

    if (!existingGlobal) {
        report.globalGroup = {
            action: dryRun ? 'would_create' : 'created',
            name: getGlobalJamiatName(),
            tenantsCount: activeTenantIds.length,
            membersCount: desiredGlobalMembers.length,
            adminsCount: desiredGlobalAdmins.length,
        };
        if (!dryRun) {
            await ensureGlobalJamiatGroup({
                actorId: creatorFallbackId,
                tenantIds: activeTenantIds,
                memberIds: desiredGlobalMembers,
                adminIds: desiredGlobalAdmins,
            });
        }
    } else {
        const curTenants = new Set((existingGlobal.tenants || []).map(String));
        const curMembers = new Set((existingGlobal.members || []).map(String));
        const curAdmins = new Set((existingGlobal.admins || []).map(String));

        const missingTenants = activeTenantIds.filter((id) => !curTenants.has(id.toString()));
        const missingMembers = desiredGlobalMembers.filter((id) => !curMembers.has(id.toString()));
        const missingAdmins = desiredGlobalAdmins.filter((id) => !curAdmins.has(id.toString()));

        const desiredTenantSet = new Set(activeTenantIds.map(String));
        const desiredMemberSet = new Set(desiredGlobalMembers.map(String));

        const staleTenants = pruneStale
            ? (existingGlobal.tenants || []).filter((id) => !desiredTenantSet.has(String(id)))
            : [];
        const staleMembers = pruneStale
            ? (existingGlobal.members || []).filter((id) => !desiredMemberSet.has(String(id)))
            : [];

        report.globalGroup = {
            action:
                missingTenants.length || missingMembers.length || missingAdmins.length || staleTenants.length || staleMembers.length
                    ? dryRun ? 'would_update' : 'updated'
                    : 'unchanged',
            _id: existingGlobal._id.toString(),
            name: existingGlobal.name,
            addedTenants: missingTenants.length,
            addedMembers: missingMembers.length,
            addedAdmins: missingAdmins.length,
            removedTenants: staleTenants.length,
            removedMembers: staleMembers.length,
        };

        if (!dryRun) {
            const addToSet = {};
            if (missingTenants.length) addToSet.tenants = { $each: missingTenants };
            if (missingMembers.length) addToSet.members = { $each: missingMembers };
            if (missingAdmins.length) addToSet.admins = { $each: missingAdmins };
            if (Object.keys(addToSet).length > 0) {
                await AnnouncementGroup.updateOne({ _id: existingGlobal._id }, { $addToSet: addToSet });
            }

            const pull = {};
            if (staleTenants.length) pull.tenants = { $in: staleTenants };
            if (staleMembers.length) pull.members = { $in: staleMembers };
            if (Object.keys(pull).length > 0) {
                await AnnouncementGroup.updateOne({ _id: existingGlobal._id }, { $pull: pull });
            }
        }
    }

    // 2. Reconcile per-tenant Jamaat groups
    const existingTenantGroups = await AnnouncementGroup.find({
        type: 'tenant_jamaat',
        tenantId: { $in: activeTenantIds },
    }).lean();
    const existingTenantGroupMap = new Map(
        existingTenantGroups.map((g) => [g.tenantId.toString(), g])
    );

    for (const tenant of activeTenants) {
        const tidStr = tenant._id.toString();
        const tenantUsers = usersByTenant.get(tidStr) || [];
        const desiredMembers = dedupeObjectIds([
            ...tenantUsers.map((u) => u._id),
            tenant.coordinator,
        ]);

        const tenantSuperOrRootAdmins = tenantUsers
            .filter((u) => u.role === 'superadmin' || u.role === 'rootadmin')
            .map((u) => u._id);

        const desiredAdmins = dedupeObjectIds([
            tenant.coordinator,
            ...tenantSuperOrRootAdmins,
            ...(tenant.coordinator || tenantSuperOrRootAdmins.length > 0 ? [] : [creatorFallbackId]),
        ]);

        const existingGroup = existingTenantGroupMap.get(tidStr);

        if (!existingGroup) {
            report.tenantGroups.push({
                tenantId: tidStr,
                tenantName: tenant.name.trim(),
                action: dryRun ? 'would_create' : 'created',
                name: buildTenantGroupName(tenant.name),
                membersCount: desiredMembers.length,
                adminsCount: desiredAdmins.length,
            });
            if (!dryRun) {
                await ensureTenantJamaatGroup(tenant, {
                    actorId: creatorFallbackId,
                    ensureGlobal: false,
                    memberIds: desiredMembers,
                    adminIds: desiredAdmins,
                });
            }
            continue;
        }

        const curMembers = new Set((existingGroup.members || []).map(String));
        const curAdmins = new Set((existingGroup.admins || []).map(String));
        const curTenants = new Set((existingGroup.tenants || []).map(String));

        const missingMembers = desiredMembers.filter((id) => !curMembers.has(id.toString()));
        const missingAdmins = desiredAdmins.filter((id) => !curAdmins.has(id.toString()));
        const missingSelfTenant = !curTenants.has(tidStr);

        const desiredMemberSet = new Set(desiredMembers.map(String));
        const staleMembers = pruneStale
            ? (existingGroup.members || []).filter((id) => !desiredMemberSet.has(String(id)))
            : [];

        let renamedTo = null;
        if (
            normalizeDefaultNames &&
            normalizeName(existingGroup.name) === normalizeName(buildTenantGroupName(tenant.name)) &&
            existingGroup.name !== buildTenantGroupName(tenant.name)
        ) {
            renamedTo = buildTenantGroupName(tenant.name);
        }

        const hasChanges =
            missingMembers.length ||
            missingAdmins.length ||
            missingSelfTenant ||
            staleMembers.length ||
            renamedTo;

        report.tenantGroups.push({
            tenantId: tidStr,
            tenantName: tenant.name.trim(),
            _id: existingGroup._id.toString(),
            name: renamedTo || existingGroup.name,
            action: hasChanges ? (dryRun ? 'would_update' : 'updated') : 'unchanged',
            addedMembers: missingMembers.length,
            addedAdmins: missingAdmins.length,
            removedMembers: staleMembers.length,
        });

        if (!dryRun && hasChanges) {
            const updateOps = {};
            const addToSet = {};
            if (missingMembers.length) addToSet.members = { $each: missingMembers };
            if (missingAdmins.length) addToSet.admins = { $each: missingAdmins };
            if (missingSelfTenant) addToSet.tenants = tenant._id;
            if (Object.keys(addToSet).length > 0) updateOps.$addToSet = addToSet;
            if (renamedTo) {
                updateOps.$set = {
                    name: renamedTo,
                    description: buildTenantGroupDescription(tenant.name),
                };
            }
            if (Object.keys(updateOps).length > 0) {
                await AnnouncementGroup.updateOne({ _id: existingGroup._id }, updateOps);
            }
            if (staleMembers.length > 0) {
                await AnnouncementGroup.updateOne(
                    { _id: existingGroup._id },
                    { $pull: { members: { $in: staleMembers } } }
                );
            }
        }
    }

    return report;
}

module.exports = {
    getGlobalJamiatName,
    buildTenantGroupName,
    buildTenantGroupDescription,
    ensureAnnouncementIndexes,
    ensureGlobalJamiatGroup,
    ensureTenantJamaatGroup,
    prepareAnnouncementSyncForTenants,
    syncUsersInTransaction,
    removeUserFromAnnouncementGroups,
    removeUserFromStaleTenantGroups,
    syncTenantRename,
    handleTenantSoftDeleted,
    handleTenantReactivated,
    reconcileAllAnnouncementGroups,
};
