/**
 * API tests — /api/v1/group
 * Covers: list/get, create (adminId + userDetails variants), RENAME CASCADE
 * (belongsto sync — the drift bug fix), delete (member clearing), transfer-role
 * (including the EMPTY group.admin direct-assign path), add/remove/transfer
 * member, leave, and permission scoping.
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, resetDatabase, stopServer } = require('../helpers/testServer');
const { makeClient } = require('../helpers/apiClient');
const { seedWorld } = require('../helpers/fixtures');
const User = require('../../models/users');
const Group = require('../../models/group');

let api, w;

before(async () => { api = makeClient((await startServer()).baseUrl); });
after(async () => { await stopServer(); });
beforeEach(async () => { await resetDatabase(); w = await seedWorld(); });

// ── Read ─────────────────────────────────────────────────────────────────────

test('GET / lists tenant groups only; GET /:groupId returns one', async () => {
    const list = await api.get('/api/v1/group/', { token: w.tokens.admin });
    assert.equal(list.status, 200);
    const names = list.body.map((g) => g.name);
    assert.deepEqual(names.sort(), ['Party Alpha', 'Party Beta']);

    const one = await api.get(`/api/v1/group/${w.groups.alpha._id}`, { token: w.tokens.alphaMember1 });
    assert.equal(one.status, 200);
    assert.equal(one.body.name, 'Party Alpha');
});

// ── Create ───────────────────────────────────────────────────────────────────

test('create with existing member as admin: promotes to groupadmin, links groupId', async () => {
    const res = await api.post('/api/v1/group/create', {
        name: 'Party New', adminId: String(w.users.freeMember._id),
    }, { token: w.tokens.admin });
    assert.equal(res.status, 201);
    const g = res.body.group;
    assert.equal(g.name, 'Party New');

    const adminUser = await User.findById(w.users.freeMember._id);
    assert.equal(adminUser.role, 'groupadmin');
    assert.equal(adminUser.belongsto, 'Party New');
    assert.equal(String(adminUser.groupId), String(g._id), 'createGroup must dual-write groupId');
});

test('create with new userDetails: creates the groupadmin user', async () => {
    const res = await api.post('/api/v1/group/create', {
        name: 'Party Fresh',
        userDetails: { fullname: 'Fresh Tipper', userid: '90000070', title: 'tipper' },
    }, { token: w.tokens.superadmin });
    assert.equal(res.status, 201);

    const u = await User.findOne({ userid: '90000070' });
    assert.equal(u.role, 'groupadmin');
    assert.equal(u.belongsto, 'Party Fresh');
    assert.equal(String(u.groupId), String(res.body.group._id));
    assert.equal(String(res.body.group.admin), String(u._id));
});

test('create: duplicate name 400; groupadmin forbidden 403; needs adminId or userDetails 400', async () => {
    const dup = await api.post('/api/v1/group/create', { name: 'Party Alpha', adminId: String(w.users.freeMember._id) }, { token: w.tokens.admin });
    assert.equal(dup.status, 400);

    const ga = await api.post('/api/v1/group/create', { name: 'X', adminId: String(w.users.freeMember._id) }, { token: w.tokens.alphaAdmin });
    assert.equal(ga.status, 403);

    const neither = await api.post('/api/v1/group/create', { name: 'Y' }, { token: w.tokens.admin });
    assert.equal(neither.status, 400);
});

// ── THE RENAME CASCADE (drift-bug fix) ───────────────────────────────────────

test('RENAME group cascades belongsto to every member; groupId joins survive', async () => {
    const res = await api.put(`/api/v1/group/update/${w.groups.alpha._id}`, { name: 'Party Renamed' }, { token: w.tokens.admin });
    assert.equal(res.status, 200);
    assert.equal(res.body.name, 'Party Renamed');

    // Every member's denormalized label must be updated (the historical orphaning bug)
    const members = await User.find({ groupId: w.groups.alpha._id });
    assert.equal(members.length, 3);
    for (const m of members) assert.equal(m.belongsto, 'Party Renamed', `${m.userid} belongsto must cascade`);

    // And the groupadmin can still act on their group (join by groupId, immune to rename)
    const stillWorks = await api.put(`/api/v1/group/${w.groups.alpha._id}/add/member`, {
        userId: String(w.users.freeMember._id),
    }, { token: w.tokens.alphaAdmin });
    assert.equal(stillWorks.status, 200);
});

test('rename by the group\'s own groupadmin works; other groupadmin 403', async () => {
    const own = await api.put(`/api/v1/group/update/${w.groups.alpha._id}`, { name: 'Alpha 2' }, { token: w.tokens.alphaAdmin });
    assert.equal(own.status, 200);

    const foreign = await api.put(`/api/v1/group/update/${w.groups.beta._id}`, { name: 'Hijack' }, { token: w.tokens.alphaAdmin });
    assert.equal(foreign.status, 403);
});

// ── Transfer role (group admin succession) ───────────────────────────────────

test('transfer-role: old admin demoted to member, new admin promoted + linked', async () => {
    const res = await api.post(`/api/v1/group/${w.groups.alpha._id}/transfer/role`, {
        newAdminId: String(w.users.alphaMember1._id),
    }, { token: w.tokens.admin });
    assert.equal(res.status, 200);

    const oldAdmin = await User.findOne({ userid: '90000010' });
    const newAdmin = await User.findOne({ userid: '90000011' });
    assert.equal(oldAdmin.role, 'member');
    assert.equal(newAdmin.role, 'groupadmin');

    const g = await Group.findById(w.groups.alpha._id);
    assert.equal(String(g.admin), String(newAdmin._id));
    assert.equal(newAdmin.belongsto, 'Party Alpha');
    assert.equal(String(newAdmin.groupId), String(w.groups.alpha._id));
});

test('transfer-role with EMPTY group.admin: direct assign, no crash, no demotion', async () => {
    // Simulate the state after a true demotion cleared group.admin
    await Group.updateOne({ _id: w.groups.alpha._id }, { $unset: { admin: '' } });
    await User.updateOne({ userid: '90000010' }, { role: 'member' });

    const res = await api.post(`/api/v1/group/${w.groups.alpha._id}/transfer/role`, {
        newAdminId: String(w.users.alphaMember1._id),
    }, { token: w.tokens.admin });
    assert.equal(res.status, 200, 'empty group.admin must not 500');

    const g = await Group.findById(w.groups.alpha._id);
    assert.equal(String(g.admin), String(w.users.alphaMember1._id));
    const newAdmin = await User.findOne({ userid: '90000011' });
    assert.equal(newAdmin.role, 'groupadmin');
    // the former admin must NOT be touched (nobody to demote)
    const former = await User.findOne({ userid: '90000010' });
    assert.equal(former.role, 'member');
});

test('transfer-role: caller groupadmin of ANOTHER group is rejected', async () => {
    const res = await api.post(`/api/v1/group/${w.groups.alpha._id}/transfer/role`, {
        newAdminId: String(w.users.alphaMember1._id),
    }, { token: w.tokens.betaAdmin });
    assert.equal(res.status, 403);
});

// ── Members: add / remove / transfer / leave ────────────────────────────────

test('add member: user gains belongsto + groupId; duplicate add 400', async () => {
    const res = await api.put(`/api/v1/group/${w.groups.beta._id}/add/member`, {
        userId: String(w.users.freeMember._id),
    }, { token: w.tokens.admin });
    assert.equal(res.status, 200);

    const u = await User.findOne({ userid: '90000030' });
    assert.equal(u.belongsto, 'Party Beta');
    assert.equal(String(u.groupId), String(w.groups.beta._id));

    const dup = await api.put(`/api/v1/group/${w.groups.beta._id}/add/member`, {
        userId: String(w.users.freeMember._id),
    }, { token: w.tokens.admin });
    assert.equal(dup.status, 400);
});

test('remove member: both fields cleared, group.members shrinks', async () => {
    const res = await api.post(`/api/v1/group/${w.groups.alpha._id}/remove/member`, {
        userId: String(w.users.alphaMember2._id),
    }, { token: w.tokens.alphaAdmin });
    assert.equal(res.status, 204);

    const u = await User.findOne({ userid: '90000012' });
    assert.equal(u.belongsto, '');
    assert.equal(u.groupId, null);
    const g = await Group.findById(w.groups.alpha._id);
    assert.ok(!g.members.includes(String(w.users.alphaMember2._id)));
});

test('transfer member between groups: both groups + user fields updated', async () => {
    const res = await api.post(`/api/v1/group/${w.groups.alpha._id}/transfer/member`, {
        userId: String(w.users.alphaMember1._id),
        newGroupId: String(w.groups.beta._id),
    }, { token: w.tokens.admin });
    assert.equal(res.status, 200);

    const u = await User.findOne({ userid: '90000011' });
    assert.equal(u.belongsto, 'Party Beta');
    assert.equal(String(u.groupId), String(w.groups.beta._id));

    const alpha = await Group.findById(w.groups.alpha._id);
    const beta = await Group.findById(w.groups.beta._id);
    assert.ok(!alpha.members.includes(String(u._id)));
    assert.ok(beta.members.includes(String(u._id)));
});

test('leave group: member leaves cleanly; group admin blocked until transfer', async () => {
    const member = await api.put(`/api/v1/group/leave/${w.users.alphaMember1._id}`, undefined, { token: w.tokens.alphaMember1 });
    assert.equal(member.status, 200);
    const u = await User.findOne({ userid: '90000011' });
    assert.equal(u.belongsto, '');
    assert.equal(u.groupId, null);

    const adminBlocked = await api.put(`/api/v1/group/leave/${w.users.alphaAdmin._id}`, undefined, { token: w.tokens.alphaAdmin });
    assert.equal(adminBlocked.status, 400, 'group admin must transfer rights before leaving');

    const notSelf = await api.put(`/api/v1/group/leave/${w.users.alphaMember2._id}`, undefined, { token: w.tokens.alphaMember1 });
    assert.equal(notSelf.status, 403);
});

// ── Delete group ─────────────────────────────────────────────────────────────

test('delete group: members cleared (belongsto + groupId), admin demoted', async () => {
    const res = await api.del(`/api/v1/group/remove/${w.groups.alpha._id}`, { token: w.tokens.admin });
    assert.equal(res.status, 204);

    assert.equal(await Group.findById(w.groups.alpha._id), null);
    const members = await User.find({ userid: { $in: ['90000010', '90000011', '90000012'] } });
    for (const m of members) {
        assert.equal(m.belongsto, '', `${m.userid} belongsto cleared`);
        assert.equal(m.groupId, null, `${m.userid} groupId cleared`);
    }
    const exAdmin = members.find((m) => m.userid === '90000010');
    assert.equal(exAdmin.role, 'member', 'group admin demoted when group deleted');
});

test('groupadmin cannot delete a group (403)', async () => {
    const res = await api.del(`/api/v1/group/remove/${w.groups.alpha._id}`, { token: w.tokens.alphaAdmin });
    assert.equal(res.status, 403);
});
