/**
 * Harness smoke test: proves the test server boots against the _test DB,
 * seeds a world, and a real login round-trips a JWT. If this passes, the
 * whole suite's infrastructure is sound.
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, resetDatabase, stopServer } = require('./helpers/testServer');
const { makeClient } = require('./helpers/apiClient');
const { seedWorld, PASS } = require('./helpers/fixtures');

let api;
let world;

before(async () => {
    const { baseUrl } = await startServer();
    api = makeClient(baseUrl);
});

after(async () => {
    await stopServer();
});

beforeEach(async () => {
    await resetDatabase();
    world = await seedWorld();
});

test('health endpoint responds 200', async () => {
    const res = await api.get('/api/v1/health');
    assert.equal(res.status, 200);
});

test('seedWorld created the expected users and groups', async () => {
    assert.ok(world.users.rootadmin._id);
    assert.equal(world.groups.alpha.name, 'Party Alpha');
    // groupId dual-write linkage is in place
    assert.equal(String(world.users.alphaMember1.groupId), String(world.groups.alpha._id));
    assert.equal(world.users.alphaMember1.belongsto, 'Party Alpha');
});

test('login with correct password returns a token', async () => {
    const res = await api.post('/api/v1/users/authentication/login', {
        userid: '90000003',
        userpass: PASS,
    });
    assert.equal(res.status, 200);
    assert.ok(typeof res.body.token === 'string' && res.body.token.length > 20);
});

test('login with wrong password is rejected 401', async () => {
    const res = await api.post('/api/v1/users/authentication/login', {
        userid: '90000003',
        userpass: 'wrong-password',
    });
    assert.equal(res.status, 401);
});

test('protected route rejects missing token', async () => {
    const res = await api.get('/api/v1/users/me');
    assert.equal(res.status, 401);
});

test('protected route accepts a seeded token', async () => {
    const res = await api.get('/api/v1/users/me', { token: world.tokens.admin });
    assert.equal(res.status, 200);
    assert.equal(res.body.userid, '90000003');
});
