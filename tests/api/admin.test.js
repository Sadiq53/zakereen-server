/**
 * API tests — /api/v1/admin (rootadmin panel)
 * Covers: root-only guard, tenant CRUD, coordinator assignment (activates the
 * tenant + creates the superadmin), SUSPEND blocking tenant members at
 * resolveTenant, reactivate, stats + audit-log endpoints, soft delete.
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, resetDatabase, stopServer } = require('../helpers/testServer');
const { makeClient } = require('../helpers/apiClient');
const { seedWorld } = require('../helpers/fixtures');
const User = require('../../models/users');
const Tenant = require('../../models/tenant');

let api, w;

before(async () => { api = makeClient((await startServer()).baseUrl); });
after(async () => { await stopServer(); });
beforeEach(async () => { await resetDatabase(); w = await seedWorld(); });

test('admin routes are rootadmin-only (superadmin/admin/member all 403)', async () => {
    for (const t of [w.tokens.superadmin, w.tokens.admin, w.tokens.alphaMember1]) {
        const res = await api.get('/api/v1/admin/tenants', { token: t });
        assert.equal(res.status, 403);
    }
});

test('tenant lifecycle: create (pending) → assign coordinator (activates + superadmin)', async () => {
    const created = await api.post('/api/v1/admin/tenants', {
        name: 'Lifecycle Jamaat', slug: 'lifecycle-jamaat',
    }, { token: w.tokens.rootadmin });
    assert.equal(created.status, 201);
    assert.equal(created.body.data.status, 'pending_setup');
    const tid = created.body.data._id;

    const dupSlug = await api.post('/api/v1/admin/tenants', {
        name: 'Duplicate', slug: 'lifecycle-jamaat',
    }, { token: w.tokens.rootadmin });
    assert.equal(dupSlug.status, 409);

    const coord = await api.post(`/api/v1/admin/tenants/${tid}/coordinator`, {
        userid: '90000090', fullname: 'New Coordinator',
    }, { token: w.tokens.rootadmin });
    assert.equal(coord.status, 200);
    assert.equal(coord.body.data.tenant.status, 'active');

    const coordUser = await User.findOne({ userid: '90000090' });
    assert.equal(coordUser.role, 'superadmin');
    assert.equal(String(coordUser.tenantId), String(tid));
});

test('list / get / update tenant', async () => {
    const list = await api.get('/api/v1/admin/tenants', { token: w.tokens.rootadmin });
    assert.equal(list.status, 200);
    assert.ok(list.body.data.some((t) => t.slug === 'test-jamaat'));

    const one = await api.get(`/api/v1/admin/tenants/${w.tenant._id}`, { token: w.tokens.rootadmin });
    assert.equal(one.status, 200);
    assert.equal(one.body.data.name, 'Test Jamaat');

    const upd = await api.put(`/api/v1/admin/tenants/${w.tenant._id}`, {
        name: 'Test Jamaat Renamed',
    }, { token: w.tokens.rootadmin });
    assert.equal(upd.status, 200);
    assert.equal(upd.body.data.name, 'Test Jamaat Renamed');
});

test('SUSPEND blocks every member of that tenant; reactivate restores access', async () => {
    const sus = await api.post(`/api/v1/admin/tenants/${w.otherTenant._id}/suspend`, {
        reason: 'testing suspension flow',
    }, { token: w.tokens.rootadmin });
    assert.equal(sus.status, 200);

    const blocked = await api.get('/api/v1/users/me', { token: w.tokens.gammaAdmin });
    assert.equal(blocked.status, 403, 'suspended tenant members must be locked out');

    const react = await api.post(`/api/v1/admin/tenants/${w.otherTenant._id}/reactivate`, {}, { token: w.tokens.rootadmin });
    assert.equal(react.status, 200);

    const restored = await api.get('/api/v1/users/me', { token: w.tokens.gammaAdmin });
    assert.equal(restored.status, 200);
});

test('suspend requires a reason (validation)', async () => {
    const res = await api.post(`/api/v1/admin/tenants/${w.otherTenant._id}/suspend`, {}, { token: w.tokens.rootadmin });
    assert.equal(res.status, 400);
});

test('stats endpoints: global, comparison, per-tenant, miqaats', async () => {
    for (const p of ['stats/global', 'stats/tenants-comparison', `tenants/${w.tenant._id}/stats`, `tenants/${w.tenant._id}/miqaats`]) {
        const res = await api.get(`/api/v1/admin/${p}`, { token: w.tokens.rootadmin });
        assert.equal(res.status, 200, `${p} must return 200`);
        assert.equal(res.body.success, true);
    }
});

test('audit logs record admin actions', async () => {
    await api.put(`/api/v1/admin/tenants/${w.tenant._id}`, { name: 'Audited Rename' }, { token: w.tokens.rootadmin });
    const res = await api.get('/api/v1/admin/audit-logs', { token: w.tokens.rootadmin });
    assert.equal(res.status, 200);
    assert.ok(JSON.stringify(res.body.data).includes('tenant.update'), 'the rename must be audited');
});

test('soft delete: tenant marked deleted, hidden from list', async () => {
    const res = await api.del(`/api/v1/admin/tenants/${w.otherTenant._id}`, { token: w.tokens.rootadmin });
    assert.equal(res.status, 200);

    const t = await Tenant.findById(w.otherTenant._id);
    assert.equal(t.status, 'deleted');

    const list = await api.get('/api/v1/admin/tenants', { token: w.tokens.rootadmin });
    assert.ok(!list.body.data.some((x) => String(x._id) === String(w.otherTenant._id)), 'deleted tenant hidden');
});

test('admin tenant search', async () => {
    const res = await api.get('/api/v1/admin/tenants/search?q=Test', { token: w.tokens.rootadmin });
    assert.equal(res.status, 200);
    // searchTenants projects only {_id, name}
    assert.ok(res.body.tenants.some((t) => t.name === 'Test Jamaat'));
});
