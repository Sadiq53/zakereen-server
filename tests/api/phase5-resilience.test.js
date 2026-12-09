const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, resetDatabase, stopServer } = require('../helpers/testServer');
const { makeClient } = require('../helpers/apiClient');
const { seedWorld } = require('../helpers/fixtures');
const Occasion = require('../../models/occassion');
const { sweepStaleOccasions } = require('../../jobs/bullQueue');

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

test('unknown routes return structured JSON 404 instead of HTML', async () => {
    const res = await api.get('/api/v1/this-route-does-not-exist');
    assert.equal(res.status, 404);
    assert.equal(res.body.success, false);
    assert.match(res.body.error, /Route not found/);
});

test('health liveness, readiness, and root probe endpoints respond 200', async () => {
    const rootGet = await api.get('/');
    assert.equal(rootGet.status, 200);
    assert.equal(rootGet.body.status, 'OK');

    const live = await api.get('/api/v1/health/liveness');
    assert.equal(live.status, 200);
    assert.equal(live.body.status, 'OK');

    const ready = await api.get('/api/v1/health');
    assert.equal(ready.status, 200);
    assert.equal(ready.body.status, 'HEALTHY');
    assert.equal(ready.body.database, 'CONNECTED');
    assert.equal(ready.body.cache, 'CONNECTED');
});

test('sweepStaleOccasions auto-ends past active/pending occasions cleanly', async () => {
    const pastEnd = new Date(Date.now() - 60 * 60 * 1000);
    const occ = await Occasion.create({
        tenantId: w.tenant._id,
        name: 'Stale Miqaat',
        start_at: new Date(Date.now() - 3 * 60 * 60 * 1000),
        ends_at: pastEnd,
        status: 'started',
        created_by: String(w.users.admin._id),
    });

    await sweepStaleOccasions();

    const updated = await Occasion.findById(occ._id).lean();
    assert.equal(updated.status, 'ended');
});

test('Socket.IO handshake middleware rejects suspended tenant and accepts active tenant', async () => {
    const { getIO } = require('../../config/socket');
    const io = getIO();
    const middlewares = io.of('/')._fns;
    assert.ok(middlewares.length > 0);
    const authMw = middlewares[0];

    await new Promise((resolve) => {
        authMw({ handshake: { auth: { token: w.tokens.gammaAdmin } } }, (err) => {
            assert.equal(err, undefined);
            resolve();
        });
    });

    await api.post(`/api/v1/admin/tenants/${w.otherTenant._id}/suspend`, {
        reason: 'socket suspend check',
    }, { token: w.tokens.rootadmin });

    await new Promise((resolve) => {
        authMw({ handshake: { auth: { token: w.tokens.gammaAdmin } } }, (err) => {
            assert.ok(err instanceof Error);
            assert.match(err.message, /suspended or inactive/);
            resolve();
        });
    });
});
