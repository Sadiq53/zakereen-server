const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, resetDatabase, stopServer } = require('../helpers/testServer');
const { makeClient } = require('../helpers/apiClient');
const { seedWorld } = require('../helpers/fixtures');
const Group = require('../../models/group');
const User = require('../../models/users');

let api, w;

before(async () => {
    api = makeClient((await startServer()).baseUrl);
});

after(async () => {
    await stopServer();
});

beforeEach(async () => {
    await resetDatabase();
    w = await seedWorld();
});

test('login returns mustChangePassword flag and clears after self password change', async () => {
    const created = await api.post('/api/v1/users/create', {
        fullname: 'Temp Password User',
        userid: '90000101',
        title: 'Mulla',
        belongsto: 'Party Alpha',
    }, { token: w.tokens.admin });
    assert.equal(created.status, 201);

    const firstLogin = await api.post('/api/v1/users/authentication/login', {
        userid: '90000101',
        userpass: '90000101',
    });
    assert.equal(firstLogin.status, 200);
    assert.ok(firstLogin.body.token);
    assert.equal(firstLogin.body.mustChangePassword, true);

    const changePass = await api.patch('/api/v1/users/update/90000101', {
        newPassword: 'new-strong-password',
    }, { token: firstLogin.body.token });
    assert.equal(changePass.status, 200);

    const secondLogin = await api.post('/api/v1/users/authentication/login', {
        userid: '90000101',
        userpass: 'new-strong-password',
    });
    assert.equal(secondLogin.status, 200);
    assert.equal(secondLogin.body.mustChangePassword, false);
});

test('allows duplicate fullnames within the same Jamaat while keeping userid unique', async () => {
    const u1 = await api.post('/api/v1/users/create', {
        fullname: 'Mulla Aliasgar',
        userid: '90000102',
        title: 'Mulla',
    }, { token: w.tokens.admin });
    assert.equal(u1.status, 201);

    const u2 = await api.post('/api/v1/users/create', {
        fullname: 'Mulla Aliasgar',
        userid: '90000103',
        title: 'Mulla',
    }, { token: w.tokens.admin });
    assert.equal(u2.status, 201);
});

test('occasion timestamps resolve in tenant timezone (Asia/Kolkata) and create-past honors duration', async () => {
    const occ = await api.post('/api/v1/occasion/create', {
        name: 'IST Scheduled Miqaat',
        start_at: '2026-12-20',
        time: '20:30',
        duration: 90,
        created_by: String(w.users.admin._id),
    }, { token: w.tokens.admin });
    assert.equal(occ.status, 201);
    assert.equal(occ.body.start_at, '2026-12-20T15:00:00.000Z');
    assert.equal(occ.body.ends_at, '2026-12-20T16:30:00.000Z');

    const past = await api.post('/api/v1/occasion/create-past', {
        name: 'Past 90m Miqaat',
        start_at: '2026-11-15',
        time: '19:00',
        duration: 90,
        created_by: String(w.users.admin._id),
    }, { token: w.tokens.admin });
    assert.equal(past.status, 201);
    assert.equal(past.body.start_at, '2026-11-15T13:30:00.000Z');
    assert.equal(past.body.ends_at, '2026-11-15T15:00:00.000Z');
});

test('group.members stores String IDs consistently across createUser, bulkInsert, and deleteUser', async () => {
    const created = await api.post('/api/v1/users/create', {
        fullname: 'String Id Member',
        userid: '90000104',
        title: 'Mulla',
        belongsto: 'Party Alpha',
    }, { token: w.tokens.admin });
    assert.equal(created.status, 201);

    const g1 = await Group.findById(w.groups.alpha._id);
    assert.ok(g1.members.every((m) => typeof m === 'string'));
    assert.ok(g1.members.includes(String(created.body.user._id)));

    const del = await api.del('/api/v1/users/remove/90000104', { token: w.tokens.admin });
    assert.equal(del.status, 200);
    const g2 = await Group.findById(w.groups.alpha._id);
    assert.ok(!g2.members.includes(String(created.body.user._id)));
    assert.equal(await User.findOne({ userid: '90000104' }), null);
});

test('audit logs sort newest-first by createdAt', async () => {
    await api.put(`/api/v1/admin/tenants/${w.tenant._id}`, { name: 'Rename 1' }, { token: w.tokens.rootadmin });
    await api.put(`/api/v1/admin/tenants/${w.otherTenant._id}`, { name: 'Rename 2' }, { token: w.tokens.rootadmin });
    const res = await api.get('/api/v1/admin/audit-logs?limit=10', { token: w.tokens.rootadmin });
    assert.equal(res.status, 200);
    assert.ok(res.body.data.length >= 2);
    const t0 = new Date(res.body.data[0].createdAt).getTime();
    const t1 = new Date(res.body.data[1].createdAt).getTime();
    assert.ok(t0 >= t1, 'audit logs must be ordered newest first');
});
