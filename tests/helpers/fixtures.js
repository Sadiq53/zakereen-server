/**
 * Fixture factory: seeds a complete, realistic tenant world directly through
 * the models (fast, deterministic), and returns JWTs for every role level.
 *
 * World layout:
 *   Tenant "Test Jamaat" (active)
 *     rootadmin  (global, tenantId=null)  userid 90000001
 *     superadmin (coordinator)            userid 90000002
 *     admin                               userid 90000003
 *     Group "Party Alpha"  admin: alphaAdmin (groupadmin, 90000010)
 *         members: alphaAdmin, alphaMember1 (90000011), alphaMember2 (90000012)
 *     Group "Party Beta"   admin: betaAdmin (groupadmin, 90000020)
 *         members: betaAdmin, betaMember1 (90000021)
 *     freeMember (no group)               userid 90000030
 *   Tenant "Other Jamaat" (active) — for cross-tenant/jamaat-transfer tests
 *     Group "Party Gamma" admin: gammaAdmin (90000040)
 */
const User = require('../../models/users');
const Group = require('../../models/group');
const Tenant = require('../../models/tenant');
const { hashPassword, generateToken } = require('../../middlewares/auth');

const PASS = 'test-pass-1234';
let cachedHash = null; // bcrypt is ~100ms/hash; one hash serves every fixture user

async function makeUser(overrides) {
    if (!cachedHash) cachedHash = await hashPassword(PASS);
    const user = await User.create({
        fullname: 'Fixture User',
        title: 'Mulla',
        userpass: cachedHash,
        ...overrides,
    });
    return user;
}

async function makeGroup(tenantId, name, adminUser, memberUsers = []) {
    const allMembers = [adminUser, ...memberUsers];
    const group = await Group.create({
        tenantId,
        name,
        admin: String(adminUser._id),
        members: allMembers.map((u) => String(u._id)),
    });
    // Dual-write linkage: groupId is the source of truth, belongsto the label.
    await Promise.all(allMembers.map((u) => {
        u.belongsto = name;
        u.groupId = group._id;
        return u.save();
    }));
    return group;
}

/**
 * Seed the standard world. Returns users/groups/tenants + a token per actor.
 */
async function seedWorld() {
    const tenant = await Tenant.create({ name: 'Test Jamaat', slug: 'test-jamaat', status: 'active' });
    const otherTenant = await Tenant.create({ name: 'Other Jamaat', slug: 'other-jamaat', status: 'active' });

    const rootadmin = await makeUser({ fullname: 'Root Admin', userid: '90000001', role: 'rootadmin', tenantId: null });
    const superadmin = await makeUser({ fullname: 'Super Admin', userid: '90000002', role: 'superadmin', tenantId: tenant._id });
    const admin = await makeUser({ fullname: 'Admin User', userid: '90000003', role: 'admin', tenantId: tenant._id });

    const alphaAdmin = await makeUser({ fullname: 'Alpha Admin', userid: '90000010', role: 'groupadmin', tenantId: tenant._id, title: 'tipper' });
    const alphaMember1 = await makeUser({ fullname: 'Alpha Member One', userid: '90000011', role: 'member', tenantId: tenant._id });
    const alphaMember2 = await makeUser({ fullname: 'Alpha Member Two', userid: '90000012', role: 'member', tenantId: tenant._id });
    const alpha = await makeGroup(tenant._id, 'Party Alpha', alphaAdmin, [alphaMember1, alphaMember2]);

    const betaAdmin = await makeUser({ fullname: 'Beta Admin', userid: '90000020', role: 'groupadmin', tenantId: tenant._id, title: 'tipper' });
    const betaMember1 = await makeUser({ fullname: 'Beta Member One', userid: '90000021', role: 'member', tenantId: tenant._id });
    const beta = await makeGroup(tenant._id, 'Party Beta', betaAdmin, [betaMember1]);

    const freeMember = await makeUser({ fullname: 'Free Member', userid: '90000030', role: 'member', tenantId: tenant._id });

    const gammaAdmin = await makeUser({ fullname: 'Gamma Admin', userid: '90000040', role: 'groupadmin', tenantId: otherTenant._id, title: 'tipper' });
    const gamma = await makeGroup(otherTenant._id, 'Party Gamma', gammaAdmin, []);

    const users = { rootadmin, superadmin, admin, alphaAdmin, alphaMember1, alphaMember2, betaAdmin, betaMember1, freeMember, gammaAdmin };
    const tokens = {};
    for (const [key, u] of Object.entries(users)) tokens[key] = generateToken(u);

    return {
        tenant, otherTenant,
        groups: { alpha, beta, gamma },
        users,
        tokens,
        PASS,
    };
}

module.exports = { seedWorld, makeUser, makeGroup, PASS };
