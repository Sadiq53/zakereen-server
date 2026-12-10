/**
 * API tests — /api/v1/users
 * Covers: login, me, listing/pagination, create (role rules, belongsto→groupId
 * dual-write), update (self vs admin, PROMOTE→DEMOTE restore arc), title,
 * delete (with replacement admin), fcm tokens, counts, bulk-insert,
 * transfer-party and transfer-jamaat.
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, resetDatabase, stopServer } = require('../helpers/testServer');
const { makeClient } = require('../helpers/apiClient');
const { seedWorld, PASS } = require('../helpers/fixtures');
const User = require('../../models/users');
const Group = require('../../models/group');

let api, w;

before(async () => { api = makeClient((await startServer()).baseUrl); });
after(async () => { await stopServer(); });
beforeEach(async () => { await resetDatabase(); w = await seedWorld(); });

// ── Auth ─────────────────────────────────────────────────────────────────────

test('login: valid → token; wrong pass → 401; missing fields → 400', async () => {
    const ok = await api.post('/api/v1/users/authentication/login', { userid: '90000011', userpass: PASS });
    assert.equal(ok.status, 200);
    assert.ok(ok.body.token);

    const bad = await api.post('/api/v1/users/authentication/login', { userid: '90000011', userpass: 'nope' });
    assert.equal(bad.status, 401);

    const missing = await api.post('/api/v1/users/authentication/login', { userid: '90000011' });
    assert.equal(missing.status, 400);
});

test('GET /me returns own profile without password', async () => {
    const res = await api.get('/api/v1/users/me', { token: w.tokens.alphaMember1 });
    assert.equal(res.status, 200);
    assert.equal(res.body.userid, '90000011');
    assert.equal(res.body.userpass, undefined);
});

// ── Listing ──────────────────────────────────────────────────────────────────

test('GET / lists only the caller tenant users', async () => {
    const res = await api.get('/api/v1/users/', { token: w.tokens.admin });
    assert.equal(res.status, 200);
    const ids = res.body.map((u) => u.userid);
    assert.ok(ids.includes('90000011'));
    assert.ok(!ids.includes('90000040'), 'must not leak Other Jamaat users');
});

test('GET /fetch/paginated filters by party name', async () => {
    const res = await api.get('/api/v1/users/fetch/paginated?party=Party Alpha&limit=50', { token: w.tokens.admin });
    assert.equal(res.status, 200);
    assert.ok(res.body.users.length >= 3);
    for (const u of res.body.users) assert.equal(u.belongsto, 'Party Alpha');
});

test('GET /count and /count/:group (by name AND by id)', async () => {
    const total = await api.get('/api/v1/users/count', { token: w.tokens.admin });
    assert.equal(total.status, 200);
    assert.equal(total.body.count, 8); // tenant-scoped: all except rootadmin(null) and gammaAdmin(other)

    const byName = await api.get('/api/v1/users/count/Party Alpha', { token: w.tokens.admin });
    assert.equal(byName.body.count, 3);

    const byId = await api.get(`/api/v1/users/count/${w.groups.alpha._id}`, { token: w.tokens.admin });
    assert.equal(byId.body.count, 3, 'count/:group must also accept a group _id');
});

// ── Create ───────────────────────────────────────────────────────────────────

test('admin creates a member into a party → belongsto AND groupId both set, group.members updated', async () => {
    const res = await api.post('/api/v1/users/create', {
        fullname: 'New Member', userid: '90000050', title: 'Mulla', role: 'member', belongsto: 'Party Alpha',
    }, { token: w.tokens.admin });
    assert.equal(res.status, 201);

    const dbUser = await User.findOne({ userid: '90000050' });
    assert.equal(dbUser.belongsto, 'Party Alpha');
    assert.equal(String(dbUser.groupId), String(w.groups.alpha._id), 'groupId dual-write on create');

    const g = await Group.findById(w.groups.alpha._id);
    assert.ok(g.members.includes(String(dbUser._id)));
});

test('create validation: only fullname/userid/title required; duplicate userid rejected', async () => {
    const minimal = await api.post('/api/v1/users/create', {
        fullname: 'Bare Minimum', userid: '90000051', title: 'Bhai',
    }, { token: w.tokens.admin });
    assert.equal(minimal.status, 201);

    const dup = await api.post('/api/v1/users/create', {
        fullname: 'Duplicate', userid: '90000011', title: 'Mulla',
    }, { token: w.tokens.admin });
    assert.equal(dup.status, 400);
});

test('groupadmin creating a user is forced into their own party', async () => {
    const res = await api.post('/api/v1/users/create', {
        fullname: 'Forced Alpha', userid: '90000052', title: 'Mulla', role: 'member', belongsto: 'Party Beta',
    }, { token: w.tokens.alphaAdmin });
    assert.equal(res.status, 201);
    const dbUser = await User.findOne({ userid: '90000052' });
    assert.equal(dbUser.belongsto, 'Party Alpha', 'groupadmin cannot create into another party');
    assert.equal(String(dbUser.groupId), String(w.groups.alpha._id));
});

test('member cannot create users (403); cannot create role >= own', async () => {
    const member = await api.post('/api/v1/users/create', {
        fullname: 'X', userid: '90000053', title: 'M',
    }, { token: w.tokens.alphaMember1 });
    assert.equal(member.status, 403);

    const escalate = await api.post('/api/v1/users/create', {
        fullname: 'Escalate', userid: '90000054', title: 'M', role: 'admin',
    }, { token: w.tokens.admin });
    assert.equal(escalate.status, 403);
});

// ── Update: the promote → demote restore arc ────────────────────────────────

test('PROMOTE groupadmin→admin keeps group.admin; DEMOTE restores groupadmin', async () => {
    // Promote alphaAdmin to admin
    const up = await api.patch('/api/v1/users/update/90000010', { role: 'admin' }, { token: w.tokens.superadmin });
    assert.equal(up.status, 200);
    assert.equal(up.body.user.role, 'admin');

    // group.admin must be PRESERVED (the historical bug cleared it)
    let g = await Group.findById(w.groups.alpha._id);
    assert.equal(String(g.admin), String(w.users.alphaAdmin._id), 'promotion must NOT clear group.admin');

    // Demote back → intercept restores groupadmin (not member)
    const down = await api.patch('/api/v1/users/update/90000010', { role: 'member' }, { token: w.tokens.superadmin });
    assert.equal(down.status, 200);
    assert.equal(down.body.user.role, 'groupadmin', 'demotion must restore groupadmin via group.admin record');

    g = await Group.findById(w.groups.alpha._id);
    assert.equal(String(g.admin), String(w.users.alphaAdmin._id));
});

test('PROMOTE member→admin then demote → lands on member (never was group admin)', async () => {
    await api.patch('/api/v1/users/update/90000011', { role: 'admin' }, { token: w.tokens.superadmin });
    const down = await api.patch('/api/v1/users/update/90000011', { role: 'member' }, { token: w.tokens.superadmin });
    assert.equal(down.status, 200);
    assert.equal(down.body.user.role, 'member');
});

test('true demotion groupadmin→member clears group.admin (leadership loss)', async () => {
    const res = await api.patch('/api/v1/users/update/90000010', { role: 'member' }, { token: w.tokens.superadmin });
    assert.equal(res.status, 200);
    assert.equal(res.body.user.role, 'member');
    const g = await Group.findById(w.groups.alpha._id);
    assert.ok(!g.admin, 'group.admin must be cleared on true demotion to member');
});

test('update belongsto (party change) keeps groupId in sync', async () => {
    const res = await api.patch('/api/v1/users/update/90000030', { belongsto: 'Party Beta' }, { token: w.tokens.admin });
    assert.equal(res.status, 200);
    const dbUser = await User.findOne({ userid: '90000030' });
    assert.equal(dbUser.belongsto, 'Party Beta');
    assert.equal(String(dbUser.groupId), String(w.groups.beta._id), 'groupId must follow belongsto changes');
});

test('self-update: allowed fields only; role change ignored for self scope', async () => {
    const res = await api.patch('/api/v1/users/update/90000011', { fullname: 'Renamed Self', address: 'New Addr' }, { token: w.tokens.alphaMember1 });
    assert.equal(res.status, 200);
    assert.equal(res.body.user.fullname, 'Renamed Self');
    assert.equal(res.body.user.role, 'member');
});

test('groupadmin cannot update a user of another group', async () => {
    const res = await api.patch('/api/v1/users/update/90000021', { title: 'Hijacked' }, { token: w.tokens.alphaAdmin });
    assert.equal(res.status, 403);
});

test('PUT /update/:id/title updates title (groupadmin, own group member)', async () => {
    const res = await api.put(`/api/v1/users/update/${w.users.alphaMember1._id}/title`, { title: 'Shaikh' }, { token: w.tokens.alphaAdmin });
    assert.equal(res.status, 200);
    assert.equal(res.body.title, 'Shaikh');
});

// ── Delete ───────────────────────────────────────────────────────────────────

test('delete member: removed from users AND group.members', async () => {
    const res = await api.del('/api/v1/users/remove/90000012', { token: w.tokens.admin });
    assert.equal(res.status, 200);
    assert.equal(await User.findOne({ userid: '90000012' }), null);
    const g = await Group.findById(w.groups.alpha._id);
    assert.ok(!g.members.includes(String(w.users.alphaMember2._id)));
});

test('delete groupadmin with replacement: successor promoted + becomes group.admin', async () => {
    const res = await api.del('/api/v1/users/remove/90000010', {
        token: w.tokens.admin,
        body: { admin: String(w.users.alphaMember1._id) },
    });
    assert.equal(res.status, 200);
    assert.equal(await User.findOne({ userid: '90000010' }), null);

    const successor = await User.findOne({ userid: '90000011' });
    assert.equal(successor.role, 'groupadmin');
    const g = await Group.findById(w.groups.alpha._id);
    assert.equal(String(g.admin), String(successor._id));
    assert.ok(!g.members.includes(String(w.users.alphaAdmin._id)));
});

test('groupadmin cannot delete a member of another group', async () => {
    const res = await api.del('/api/v1/users/remove/90000021', { token: w.tokens.alphaAdmin });
    assert.equal(res.status, 403);
});

// ── FCM tokens ───────────────────────────────────────────────────────────────

test('fcm-token add + remove round-trip', async () => {
    const add = await api.put('/api/v1/users/fcm-token', { token: 'fcm-abc-123' }, { token: w.tokens.alphaMember1 });
    assert.equal(add.status, 200);
    let dbUser = await User.findOne({ userid: '90000011' }).select('+fcmTokens');
    assert.ok(dbUser.fcmTokens.includes('fcm-abc-123'));

    const del = await api.del('/api/v1/users/fcm-token', { token: w.tokens.alphaMember1, body: { token: 'fcm-abc-123' } });
    assert.equal(del.status, 200);
    dbUser = await User.findOne({ userid: '90000011' }).select('+fcmTokens');
    assert.ok(!dbUser.fcmTokens.includes('fcm-abc-123'));
});

// ── Bulk insert ──────────────────────────────────────────────────────────────

test('bulk-insert: creates users + groups, tipper becomes groupadmin, groupId set', async () => {
    const res = await api.post('/api/v1/users/bulk-insert', {
        users: [
            { userid: '90000060', fullname: 'Bulk Tipper', role: 'member', title: 'tipper', belongsto: 'Party Delta' },
            { userid: '90000061', fullname: 'Bulk Member', role: 'member', title: 'Mulla', belongsto: 'Party Delta' },
            { fullname: 'Missing Fields' }, // skipped
        ],
    }, { token: w.tokens.admin });
    assert.equal(res.status, 200);
    assert.equal(res.body.result.successCount, 2);
    assert.equal(res.body.result.skippedCount, 1);

    const delta = await Group.findOne({ tenantId: w.tenant._id, name: 'Party Delta' });
    assert.ok(delta, 'group auto-created');
    const tipper = await User.findOne({ userid: '90000060' });
    assert.equal(tipper.role, 'groupadmin');
    assert.equal(String(delta.admin), String(tipper._id));
    assert.equal(String(tipper.groupId), String(delta._id), 'bulk insert must set groupId');
    const memberDoc = await User.findOne({ userid: '90000061' });
    assert.equal(String(memberDoc.groupId), String(delta._id));
});

// ── Transfer party / jamaat ──────────────────────────────────────────────────

test('transfer-party: member moves Alpha→Beta; both groups + both user fields updated', async () => {
    const res = await api.post(`/api/v1/users/${w.users.alphaMember1._id}/transfer-party`, {
        newPartyName: 'Party Beta',
    }, { token: w.tokens.admin });
    assert.equal(res.status, 200);

    const dbUser = await User.findOne({ userid: '90000011' });
    assert.equal(dbUser.belongsto, 'Party Beta');
    assert.equal(String(dbUser.groupId), String(w.groups.beta._id));

    const alpha = await Group.findById(w.groups.alpha._id);
    const beta = await Group.findById(w.groups.beta._id);
    assert.ok(!alpha.members.includes(String(dbUser._id)));
    assert.ok(beta.members.includes(String(dbUser._id)));
});

test('transfer-party: groupadmin must name a successor when others remain', async () => {
    const blocked = await api.post(`/api/v1/users/${w.users.alphaAdmin._id}/transfer-party`, {
        newPartyName: 'Party Beta',
    }, { token: w.tokens.admin });
    assert.equal(blocked.status, 400, 'admin with other members needs newAdminId');

    const ok = await api.post(`/api/v1/users/${w.users.alphaAdmin._id}/transfer-party`, {
        newPartyName: 'Party Beta',
        newAdminId: String(w.users.alphaMember1._id),
    }, { token: w.tokens.admin });
    assert.equal(ok.status, 200);

    const successor = await User.findOne({ userid: '90000011' });
    assert.equal(successor.role, 'groupadmin');
    const alpha = await Group.findById(w.groups.alpha._id);
    assert.equal(String(alpha.admin), String(successor._id));

    const moved = await User.findOne({ userid: '90000010' });
    assert.equal(moved.role, 'member', 'transferred admin joins new party as member');
    assert.equal(moved.belongsto, 'Party Beta');
});

test('transfer-party: unknown party 404; same party 400', async () => {
    const nf = await api.post(`/api/v1/users/${w.users.alphaMember1._id}/transfer-party`, { newPartyName: 'No Such Party' }, { token: w.tokens.admin });
    assert.equal(nf.status, 404);
    const same = await api.post(`/api/v1/users/${w.users.alphaMember1._id}/transfer-party`, { newPartyName: 'Party Alpha' }, { token: w.tokens.admin });
    assert.equal(same.status, 400);
});

test('transfer-jamaat: rootadmin moves user across tenants into a party', async () => {
    const res = await api.post(`/api/v1/users/${w.users.freeMember._id}/transfer-jamaat`, {
        newTenantId: String(w.otherTenant._id),
        newPartyName: 'Party Gamma',
    }, { token: w.tokens.rootadmin });
    assert.equal(res.status, 200);

    const dbUser = await User.findOne({ userid: '90000030' });
    assert.equal(String(dbUser.tenantId), String(w.otherTenant._id));
    assert.equal(dbUser.belongsto, 'Party Gamma');
    assert.equal(String(dbUser.groupId), String(w.groups.gamma._id));
});

test('transfer-jamaat: non-rootadmin rejected 403', async () => {
    const res = await api.post(`/api/v1/users/${w.users.freeMember._id}/transfer-jamaat`, {
        newTenantId: String(w.otherTenant._id),
    }, { token: w.tokens.admin });
    assert.equal(res.status, 403);
});

// ── Delete edge cases & Disable / Enable Status ─────────────────────────────

test('delete groupadmin: blocks without successor when members remain; clears admin slot when solo', async () => {
    // Party Alpha has other members -> omitting replacement admin returns 400
    const blocked = await api.del('/api/v1/users/remove/90000010', { token: w.tokens.admin });
    assert.equal(blocked.status, 400);

    // Party Gamma only has gammaAdmin (0 other members) -> deleting clears admin without requiring successor
    const solo = await api.del(`/api/v1/users/remove/${w.users.gammaAdmin._id}`, { token: w.tokens.rootadmin });
    assert.equal(solo.status, 200);
    assert.equal(await User.findById(w.users.gammaAdmin._id), null);
    const gamma = await Group.findById(w.groups.gamma._id);
    assert.equal(gamma.admin, '');
    assert.equal(gamma.members.length, 0);
});

test('disable & re-enable user: blocks login + existing JWT when disabled, enforces RBAC, restores access on enable', async () => {
    // 1. Admin disables alphaMember1
    const disableRes = await api.patch(`/api/v1/users/${w.users.alphaMember1.userid}/status`, {
        isActive: false,
    }, { token: w.tokens.admin });
    assert.equal(disableRes.status, 200);
    assert.equal(disableRes.body.user.isActive, false);
    assert.ok(disableRes.body.user.disabledAt);

    // 2. Disabled user cannot log in (with right password -> 403, wrong password still -> 401)
    const loginBlocked = await api.post('/api/v1/users/authentication/login', {
        userid: '90000011',
        userpass: PASS,
    });
    assert.equal(loginBlocked.status, 403);

    const wrongPassBlocked = await api.post('/api/v1/users/authentication/login', {
        userid: '90000011',
        userpass: 'wrong-pass',
    });
    assert.equal(wrongPassBlocked.status, 401);

    // 3. Disabled user's existing JWT is rejected
    const meBlocked = await api.get('/api/v1/users/me', { token: w.tokens.alphaMember1 });
    assert.equal(meBlocked.status, 403);

    // 4. RBAC checks: self blocked (400), cross-group groupadmin blocked (403), equal/higher role blocked (403)
    const selfRes = await api.patch(`/api/v1/users/${w.users.admin._id}/status`, {
        isActive: false,
    }, { token: w.tokens.admin });
    assert.equal(selfRes.status, 400);

    const crossGroup = await api.patch(`/api/v1/users/${w.users.betaMember1._id}/status`, {
        isActive: false,
    }, { token: w.tokens.alphaAdmin });
    assert.equal(crossGroup.status, 403);

    const higherRole = await api.patch(`/api/v1/users/${w.users.superadmin._id}/status`, {
        isActive: false,
    }, { token: w.tokens.admin });
    assert.equal(higherRole.status, 403);

    // 5. Re-enabling restores login & API access
    const enableRes = await api.patch(`/api/v1/users/${w.users.alphaMember1.userid}/status`, {
        isActive: true,
    }, { token: w.tokens.admin });
    assert.equal(enableRes.status, 200);
    assert.equal(enableRes.body.user.isActive, true);
    assert.equal(enableRes.body.user.disabledAt, null);

    const loginRestored = await api.post('/api/v1/users/authentication/login', {
        userid: '90000011',
        userpass: PASS,
    });
    assert.equal(loginRestored.status, 200);

    const meRestored = await api.get('/api/v1/users/me', { token: loginRestored.body.token });
    assert.equal(meRestored.status, 200);
});
