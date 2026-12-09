const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, resetDatabase, stopServer } = require('../helpers/testServer');
const { makeClient } = require('../helpers/apiClient');
const { seedWorld } = require('../helpers/fixtures');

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

test('attendance analytics honors startDate and endDate query filters with distinct cache keys', async () => {
    await api.post('/api/v1/occasion/create-past', {
        name: 'Old Miqaat',
        start_at: '2026-01-10',
        time: '20:00',
        created_by: String(w.users.admin._id),
        events: [{ name: 'Salam 1', type: 'salam', party: String(w.groups.alpha._id) }],
        attendance: [{ userId: String(w.users.alphaAdmin._id), status: 'present' }],
    }, { token: w.tokens.admin });

    await api.post('/api/v1/occasion/create-past', {
        name: 'Recent Miqaat',
        start_at: '2026-11-10',
        time: '20:00',
        created_by: String(w.users.admin._id),
        events: [{ name: 'Salam 2', type: 'salam', party: String(w.groups.alpha._id) }],
        attendance: [
            { userId: String(w.users.alphaAdmin._id), status: 'present' },
            { userId: String(w.users.alphaMember1._id), status: 'present' },
        ],
    }, { token: w.tokens.admin });

    const allRes = await api.get('/api/v1/analytics/attendance', { token: w.tokens.admin });
    assert.equal(allRes.status, 200);
    assert.equal(allRes.body.data.overall.totalMiqaatsHeld, 2);

    const filteredRes = await api.get(
        '/api/v1/analytics/attendance?startDate=2026-11-01&endDate=2026-11-30',
        { token: w.tokens.admin }
    );
    assert.equal(filteredRes.status, 200);
    assert.equal(filteredRes.body.data.overall.totalMiqaatsHeld, 1);
    assert.equal(filteredRes.body.data.trend[0].name, 'Recent Miqaat');
});

test('versioned cache invalidation busts arbitrary limit parameters on tenant miqaats', async () => {
    // Prime cache with non-standard limit=7 (previously un-invalidatable)
    const initial = await api.get(`/api/v1/admin/tenants/${w.tenant._id}/miqaats?limit=7`, {
        token: w.tokens.rootadmin,
    });
    assert.equal(initial.status, 200);
    assert.equal(initial.body.data.length, 0);

    // Create a miqaat -> must bust cache for limit=7 via version bump
    const created = await api.post('/api/v1/occasion/create-past', {
        name: 'Cache Bust Miqaat',
        start_at: '2026-11-20',
        time: '20:00',
        created_by: String(w.users.admin._id),
    }, { token: w.tokens.admin });
    assert.equal(created.status, 201);

    const refreshed = await api.get(`/api/v1/admin/tenants/${w.tenant._id}/miqaats?limit=7`, {
        token: w.tokens.rootadmin,
    });
    assert.equal(refreshed.status, 200);
    assert.equal(refreshed.body.data.length, 1);
    assert.equal(refreshed.body.data[0].name, 'Cache Bust Miqaat');
});

test('tenant stats $facet returns accurate topAttendees and lowestAttendees', async () => {
    const res = await api.post('/api/v1/occasion/create-past', {
        name: 'Stats Facet Miqaat',
        start_at: '2026-11-22',
        time: '20:00',
        created_by: String(w.users.admin._id),
        attendance: [
            { userId: String(w.users.alphaAdmin._id), status: 'present' },
            { userId: String(w.users.alphaMember1._id), status: 'absent' },
        ],
    }, { token: w.tokens.admin });
    assert.equal(res.status, 201);

    const stats = await api.get(`/api/v1/admin/tenants/${w.tenant._id}/stats`, {
        token: w.tokens.rootadmin,
    });
    assert.equal(stats.status, 200);
    assert.equal(stats.body.data.topAttendees[0].its, '90000010');
    assert.equal(stats.body.data.topAttendees[0].ratio, 100);
    assert.equal(stats.body.data.lowestAttendees[0].its, '90000011');
    assert.equal(stats.body.data.lowestAttendees[0].ratio, 0);
});
