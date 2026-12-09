/**
 * API tests — kalam library, vocal sessions, saved locations, tenant search.
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, resetDatabase, stopServer } = require('../helpers/testServer');
const { makeClient } = require('../helpers/apiClient');
const { seedWorld } = require('../helpers/fixtures');

let api, w;

before(async () => { api = makeClient((await startServer()).baseUrl); });
after(async () => { await stopServer(); });
beforeEach(async () => { await resetDatabase(); w = await seedWorld(); });

// ── Kalam library ────────────────────────────────────────────────────────────

test('kalam sync: creates new kalams; fuzzy re-sync does not duplicate', async () => {
    const first = await api.post('/api/v1/kalam/sync', {
        items: [{ name: 'Hussain Tera Matam', type: 'noha' }],
    }, { token: w.tokens.admin });
    assert.equal(first.status, 201);

    // near-identical (case/punctuation) must fuzzy-match, not duplicate
    const again = await api.post('/api/v1/kalam/sync', {
        items: [{ name: 'hussain tera matam!!', type: 'noha' }],
    }, { token: w.tokens.admin });
    assert.equal(again.status, 201);

    const found = await api.get('/api/v1/kalam/fetch?q=Hussain Tera', { token: w.tokens.alphaMember1 });
    assert.equal(found.status, 200);
    const matches = found.body.filter((k) => k.name.toLowerCase().includes('hussain tera matam'));
    assert.equal(matches.length, 1, 'fuzzy sync must not create a duplicate kalam');
});

test('kalam fetch: search filter + auth required', async () => {
    await api.post('/api/v1/kalam/sync', { items: [{ name: 'Zikr e Husain', type: 'salam' }] }, { token: w.tokens.admin });
    const res = await api.get('/api/v1/kalam/fetch?q=Zikr', { token: w.tokens.alphaMember1 });
    assert.equal(res.status, 200);
    assert.ok(res.body.some((k) => k.name === 'Zikr e Husain'));

    const noAuth = await api.get('/api/v1/kalam/fetch');
    assert.equal(noAuth.status, 401);
});

// ── Vocal sessions ───────────────────────────────────────────────────────────

const vocalPayload = {
    title: 'Warmup Scale',
    description: 'Basic C scale warmup',
    instructions: ['Breathe deeply', 'Follow the notes'],
    sequence: ['C3', 'D3', 'G#4', 'Tick'],
};

test('vocal: admin creates; invalid note rejected; member forbidden', async () => {
    const ok = await api.post('/api/v1/vocal-sessions/create', vocalPayload, { token: w.tokens.admin });
    assert.equal(ok.status, 201);
    assert.equal(ok.body.data.title, 'Warmup Scale');

    const badNote = await api.post('/api/v1/vocal-sessions/create', {
        ...vocalPayload, sequence: ['X9'],
    }, { token: w.tokens.admin });
    assert.equal(badNote.status, 400);

    const member = await api.post('/api/v1/vocal-sessions/create', vocalPayload, { token: w.tokens.alphaMember1 });
    assert.equal(member.status, 403);
});

test('vocal: update, fetch active/all/id, delete; role gates on fetch/all', async () => {
    const created = await api.post('/api/v1/vocal-sessions/create', vocalPayload, { token: w.tokens.admin });
    const id = created.body.data._id;

    const upd = await api.patch(`/api/v1/vocal-sessions/update/${id}`, { title: 'Advanced Scale' }, { token: w.tokens.admin });
    assert.equal(upd.status, 200);
    assert.equal(upd.body.data.title, 'Advanced Scale');

    const active = await api.get('/api/v1/vocal-sessions/fetch/active', { token: w.tokens.alphaMember1 });
    assert.equal(active.status, 200);
    assert.ok(active.body.data.some((s) => s._id === id));

    const allAsMember = await api.get('/api/v1/vocal-sessions/fetch/all', { token: w.tokens.alphaMember1 });
    assert.equal(allAsMember.status, 403);
    const allAsAdmin = await api.get('/api/v1/vocal-sessions/fetch/all', { token: w.tokens.admin });
    assert.equal(allAsAdmin.status, 200);

    const byId = await api.get(`/api/v1/vocal-sessions/fetch/id/${id}`, { token: w.tokens.alphaMember1 });
    assert.equal(byId.status, 200);

    const del = await api.del(`/api/v1/vocal-sessions/remove/${id}`, { token: w.tokens.admin });
    assert.equal(del.status, 200);
    const gone = await api.get('/api/v1/vocal-sessions/fetch/active', { token: w.tokens.alphaMember1 });
    assert.ok(!gone.body.data.some((s) => s._id === id));
});

// ── Saved locations ──────────────────────────────────────────────────────────

test('saved locations: create/list/delete (admin), validation, member forbidden', async () => {
    const created = await api.post('/api/v1/saved-locations/', {
        name: 'Markaz Hall', address: '12 Street', latitude: 22.7196, longitude: 75.8577,
    }, { token: w.tokens.admin });
    assert.equal(created.status, 201);

    const missing = await api.post('/api/v1/saved-locations/', { name: 'No Coords' }, { token: w.tokens.admin });
    assert.equal(missing.status, 400);

    const member = await api.post('/api/v1/saved-locations/', {
        name: 'X', latitude: 1, longitude: 2,
    }, { token: w.tokens.alphaMember1 });
    assert.equal(member.status, 403);

    const list = await api.get('/api/v1/saved-locations/', { token: w.tokens.admin });
    assert.equal(list.status, 200);
    assert.equal(list.body.length, 1);

    const del = await api.del(`/api/v1/saved-locations/${created.body._id}`, { token: w.tokens.admin });
    assert.equal(del.status, 200);
    const after = await api.get('/api/v1/saved-locations/', { token: w.tokens.admin });
    assert.equal(after.body.length, 0);
});

// ── Tenant search (mobile) ───────────────────────────────────────────────────

test('tenant search: any authenticated user; empty query returns empty list', async () => {
    const res = await api.get('/api/v1/tenants/search?q=Test', { token: w.tokens.alphaMember1 });
    assert.equal(res.status, 200);
    assert.ok(res.body.tenants.some((t) => t.name === 'Test Jamaat'));

    const empty = await api.get('/api/v1/tenants/search', { token: w.tokens.alphaMember1 });
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.body.tenants, []);

    const noAuth = await api.get('/api/v1/tenants/search?q=Test');
    assert.equal(noAuth.status, 401);
});
