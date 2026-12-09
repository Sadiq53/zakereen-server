const groupClient = require('../models/group');

/**
 * Resolve the Group a user belongs to.
 *
 * groupId (ObjectId) is the SOURCE OF TRUTH; `belongsto` (name) is a legacy /
 * denormalized fallback for rows not yet migrated. Always prefer groupId.
 *
 * @param {Object} user - a user doc/lean object with { groupId, belongsto, tenantId }
 * @param {import('mongoose').ClientSession | null} [session=null]
 * @returns {Promise<Object|null>} the Group doc, or null if the user has no group
 */
async function resolveUserGroup(user, session = null) {
    if (!user) return null;
    if (user.groupId) {
        const byId = await groupClient.findById(user.groupId).session(session);
        if (byId) return byId;
    }
    if (user.belongsto) {
        return groupClient.findOne({ tenantId: user.tenantId, name: user.belongsto }).session(session);
    }
    return null;
}

/**
 * Do two users belong to the SAME group? Prefers groupId comparison; falls back
 * to name comparison when either side is not yet migrated.
 */
function sameGroup(a, b) {
    if (!a || !b) return false;
    if (a.groupId && b.groupId) return String(a.groupId) === String(b.groupId);
    return !!a.belongsto && a.belongsto === b.belongsto;
}

module.exports = { resolveUserGroup, sameGroup };
