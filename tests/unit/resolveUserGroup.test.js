/**
 * Unit tests for utils/resolveUserGroup — the groupId-first join helper that
 * underpins every groupadmin scoping / demotion / delete decision.
 * Uses the test DB (models are involved) but no HTTP server.
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, resetDatabase, stopServer } = require('../helpers/testServer');
const { resolveUserGroup, sameGroup } = require('../../utils/resolveUserGroup');
const User = require('../../models/users');
const Group = require('../../models/group');
const Tenant = require('../../models/tenant');

let tenant;

before(async () => { await startServer(); });
after(async () => { await stopServer(); });
beforeEach(async () => {
    await resetDatabase();
    tenant = await Tenant.create({ name: 'RG Jamaat', slug: 'rg-jamaat', status: 'active' });
});

test('resolves by groupId when set (source of truth)', async () => {
    const g = await Group.create({ tenantId: tenant._id, name: 'RG Party' });
    const u = await User.create({ userid: '70000001', fullname: 'A', groupId: g._id, belongsto: 'STALE NAME', tenantId: tenant._id });
    const resolved = await resolveUserGroup(u);
    assert.equal(String(resolved._id), String(g._id));
});

test('falls back to belongsto name when groupId is null (un-migrated row)', async () => {
    const g = await Group.create({ tenantId: tenant._id, name: 'Legacy Party' });
    const u = await User.create({ userid: '70000002', fullname: 'B', groupId: null, belongsto: 'Legacy Party', tenantId: tenant._id });
    const resolved = await resolveUserGroup(u);
    assert.equal(String(resolved._id), String(g._id));
});

test('falls back to name when groupId points to a deleted group', async () => {
    const gone = await Group.create({ tenantId: tenant._id, name: 'Gone' });
    const real = await Group.create({ tenantId: tenant._id, name: 'Real Party' });
    const u = await User.create({ userid: '70000003', fullname: 'C', groupId: gone._id, belongsto: 'Real Party', tenantId: tenant._id });
    await Group.deleteOne({ _id: gone._id });
    const resolved = await resolveUserGroup(u);
    assert.equal(String(resolved._id), String(real._id));
});

test('returns null for groupless user and for null user', async () => {
    const u = await User.create({ userid: '70000004', fullname: 'D', tenantId: tenant._id });
    assert.equal(await resolveUserGroup(u), null);
    assert.equal(await resolveUserGroup(null), null);
});

test('sameGroup: prefers groupId comparison (immune to name drift)', () => {
    const gid = '64b000000000000000000001';
    assert.equal(sameGroup({ groupId: gid, belongsto: 'Old Name' }, { groupId: gid, belongsto: 'New Name' }), true);
    assert.equal(sameGroup({ groupId: gid, belongsto: 'X' }, { groupId: '64b000000000000000000002', belongsto: 'X' }), false);
});

test('sameGroup: name fallback when either side lacks groupId', () => {
    assert.equal(sameGroup({ belongsto: 'P' }, { belongsto: 'P' }), true);
    assert.equal(sameGroup({ belongsto: 'P' }, { belongsto: 'Q' }), false);
    assert.equal(sameGroup({ belongsto: '' }, { belongsto: '' }), false); // groupless ≠ same group
    assert.equal(sameGroup(null, { belongsto: 'P' }), false);
});
