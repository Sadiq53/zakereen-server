const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const { startServer, resetDatabase, stopServer } = require('../helpers/testServer');
const { makeClient } = require('../helpers/apiClient');
const { seedWorld, PASS } = require('../helpers/fixtures');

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

test('invalid and expired JWTs return 401 across verifyToken, authAdmin, and authGroup', async () => {
    const expired = jwt.sign(
        { sub: String(w.users.admin._id), userid: w.users.admin.userid, role: 'admin', tenantId: String(w.tenant._id) },
        process.env.JWT_SECRET,
        { expiresIn: -10 }
    );

    for (const token of ['not-a-jwt', expired]) {
        const me = await api.get('/api/v1/users/me', { token });
        assert.equal(me.status, 401, 'verifyToken must return 401 for bad/expired token');

        const createGroup = await api.post('/api/v1/group/create', { name: 'X', adminId: '1' }, { token });
        assert.equal(createGroup.status, 401, 'authAdmin must return 401 for bad/expired token');

        const updGroup = await api.put(`/api/v1/group/update/${w.groups.alpha._id}`, { name: 'X' }, { token });
        assert.equal(updGroup.status, 401, 'authGroup must return 401 for bad/expired token');
    }
});

test('suspended tenant user is blocked at login (403)', async () => {
    const sus = await api.post(`/api/v1/admin/tenants/${w.otherTenant._id}/suspend`, {
        reason: 'non-payment suspension test',
    }, { token: w.tokens.rootadmin });
    assert.equal(sus.status, 200);

    const login = await api.post('/api/v1/users/authentication/login', {
        userid: w.users.gammaAdmin.userid,
        userpass: PASS,
    });
    assert.equal(login.status, 403);
});
