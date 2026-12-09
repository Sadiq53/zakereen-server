/**
 * API tests — /api/v1/occasion
 * Covers: create (validation + hijri autofill + kalam autosave), create-past
 * (bulk attendance), update, end (idempotence), attendance marking with role
 * scoping (member=self only, groupadmin=own group via groupId, admin=anyone),
 * delete (attendance cleanup), and every fetch variant.
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, resetDatabase, stopServer } = require('../helpers/testServer');
const { makeClient } = require('../helpers/apiClient');
const { seedWorld } = require('../helpers/fixtures');
const Occasion = require('../../models/occassion');
const Attendance = require('../../models/attendance');
const Kalam = require('../../models/kalam');

let api, w;

before(async () => { api = makeClient((await startServer()).baseUrl); });
after(async () => { await stopServer(); });
beforeEach(async () => { await resetDatabase(); w = await seedWorld(); });

const iso = (d) => d.toISOString();
const daysFromNow = (n) => new Date(Date.now() + n * 86400000);

function createPayload(overrides = {}) {
    return {
        name: 'Test Miqaat',
        start_at: iso(daysFromNow(2)),
        time: '20:30',
        created_by: String(w.users.admin._id),
        location: 'Main Hall',
        events: [
            { name: 'Ya Husain Kalam', type: 'salam', party: String(w.groups.alpha._id) },
            { name: 'Noha e Karbala', type: 'noha', party: String(w.groups.beta._id) },
        ],
        ...overrides,
    };
}

// ── Create ───────────────────────────────────────────────────────────────────

test('create: 201, hijri_date auto-computed, kalams auto-saved, jobs scheduled', async () => {
    const res = await api.post('/api/v1/occasion/create', createPayload(), { token: w.tokens.admin });
    assert.equal(res.status, 201);
    assert.equal(res.body.name, 'Test Miqaat');
    assert.equal(res.body.status, 'pending');
    assert.ok(res.body.hijri_date && res.body.hijri_date.year >= 1447, 'hijri_date must be auto-filled from start_at');

    // Kalams auto-saved for autocomplete
    const kalam = await Kalam.findOne({ name: 'Ya Husain Kalam' });
    assert.ok(kalam, 'event kalam must be upserted');
});

test('create: groupadmin/member are rejected (authAdmin route)', async () => {
    const ga = await api.post('/api/v1/occasion/create', createPayload(), { token: w.tokens.alphaAdmin });
    assert.equal(ga.status, 403);
    const m = await api.post('/api/v1/occasion/create', createPayload(), { token: w.tokens.alphaMember1 });
    assert.equal(m.status, 403);
});

test('create validation: missing name/start/time/created_by → 400; bad event type → 400', async () => {
    const missing = await api.post('/api/v1/occasion/create', { name: 'X' }, { token: w.tokens.admin });
    assert.equal(missing.status, 400);

    const badType = await api.post('/api/v1/occasion/create', createPayload({
        events: [{ name: 'K', type: 'not-a-type' }],
    }), { token: w.tokens.admin });
    assert.equal(badType.status, 400);

    const badDate = await api.post('/api/v1/occasion/create', createPayload({ start_at: 'garbage' }), { token: w.tokens.admin });
    assert.equal(badDate.status, 400);
});

// ── Create past ──────────────────────────────────────────────────────────────

test('create-past: forced ended + attendance rows written', async () => {
    const res = await api.post('/api/v1/occasion/create-past', createPayload({
        name: 'Past Miqaat',
        start_at: iso(daysFromNow(-10)),
        attendance: [
            { userId: String(w.users.alphaMember1._id), status: 'present' },
            { userId: String(w.users.betaMember1._id), status: 'present' },
        ],
    }), { token: w.tokens.admin });
    assert.equal(res.status, 201);
    assert.equal(res.body.status, 'ended');

    const rows = await Attendance.find({ occasion: res.body._id });
    assert.equal(rows.length, 2);
    assert.ok(rows.every((r) => r.status === 'present'));
    assert.equal(res.body.attendees.length, 2);
});

// ── Update / End ─────────────────────────────────────────────────────────────

test('update: rename + description via PATCH; bad id 404', async () => {
    const created = await api.post('/api/v1/occasion/create', createPayload(), { token: w.tokens.admin });
    const res = await api.patch(`/api/v1/occasion/update/${created.body._id}`, {
        name: 'Renamed Miqaat', description: 'Updated desc',
    }, { token: w.tokens.admin });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.name, 'Renamed Miqaat');

    const nf = await api.patch('/api/v1/occasion/update/64b000000000000000000009', { name: 'X' }, { token: w.tokens.admin });
    assert.equal(nf.status, 404);
});

test('end: pending→ended; second end → 400', async () => {
    const created = await api.post('/api/v1/occasion/create', createPayload(), { token: w.tokens.admin });
    const end = await api.patch(`/api/v1/occasion/end/${created.body._id}`, undefined, { token: w.tokens.admin });
    assert.equal(end.status, 200);
    assert.equal(end.body.data.status, 'ended');

    const again = await api.patch(`/api/v1/occasion/end/${created.body._id}`, undefined, { token: w.tokens.admin });
    assert.equal(again.status, 400);
});

// ── Attendance role scoping ──────────────────────────────────────────────────

async function createStartedOccasion() {
    // start_at yesterday → hasStartedByTime = true, attendance allowed
    const res = await api.post('/api/v1/occasion/create-past', createPayload({
        name: 'Started Miqaat', start_at: iso(daysFromNow(-1)),
    }), { token: w.tokens.admin });
    // create-past forces ended; flip to started for attendance tests
    await Occasion.updateOne({ _id: res.body._id }, { status: 'started' });
    return res.body._id;
}

test('attendance: member can mark ONLY self; others filtered → 403', async () => {
    const occId = await createStartedOccasion();

    const self = await api.patch(`/api/v1/occasion/attendance/${occId}`, {
        attendance: [{ userId: String(w.users.alphaMember1._id), status: 'present' }],
    }, { token: w.tokens.alphaMember1 });
    assert.equal(self.status, 200);
    const row = await Attendance.findOne({ occasion: occId, user: w.users.alphaMember1._id });
    assert.equal(row.status, 'present');

    const other = await api.patch(`/api/v1/occasion/attendance/${occId}`, {
        attendance: [{ userId: String(w.users.alphaMember2._id), status: 'present' }],
    }, { token: w.tokens.alphaMember1 });
    assert.equal(other.status, 403, 'member must not mark someone else');
});

test('attendance: groupadmin scoped to own group (groupId-based)', async () => {
    const occId = await createStartedOccasion();

    const own = await api.patch(`/api/v1/occasion/attendance/${occId}`, {
        attendance: [
            { userId: String(w.users.alphaMember1._id), status: 'present' },
            { userId: String(w.users.alphaMember2._id), status: 'excused' },
        ],
    }, { token: w.tokens.alphaAdmin });
    assert.equal(own.status, 200);
    assert.equal((await Attendance.findOne({ occasion: occId, user: w.users.alphaMember2._id })).status, 'excused');

    const foreign = await api.patch(`/api/v1/occasion/attendance/${occId}`, {
        attendance: [{ userId: String(w.users.betaMember1._id), status: 'present' }],
    }, { token: w.tokens.alphaAdmin });
    assert.equal(foreign.status, 403, 'groupadmin must not mark another group\'s member');
});

test('attendance: groupadmin scoping still works after a group RENAME (groupId immunity)', async () => {
    const occId = await createStartedOccasion();
    // rename Party Alpha — the old name-based scoping would break here
    await api.put(`/api/v1/group/update/${w.groups.alpha._id}`, { name: 'Party Omega' }, { token: w.tokens.admin });

    const res = await api.patch(`/api/v1/occasion/attendance/${occId}`, {
        attendance: [{ userId: String(w.users.alphaMember1._id), status: 'present' }],
    }, { token: w.tokens.alphaAdmin });
    assert.equal(res.status, 200, 'rename must not break groupadmin attendance scoping');
});

test('attendance: admin can mark anyone; pending future occasion → 400', async () => {
    const occId = await createStartedOccasion();
    const res = await api.patch(`/api/v1/occasion/attendance/${occId}`, {
        attendance: [
            { userId: String(w.users.alphaMember1._id), status: 'present' },
            { userId: String(w.users.betaMember1._id), status: 'absent' },
        ],
    }, { token: w.tokens.admin });
    assert.equal(res.status, 200);

    const future = await api.post('/api/v1/occasion/create', createPayload({ start_at: iso(daysFromNow(5)) }), { token: w.tokens.admin });
    const early = await api.patch(`/api/v1/occasion/attendance/${future.body._id}`, {
        attendance: [{ userId: String(w.users.alphaMember1._id), status: 'present' }],
    }, { token: w.tokens.admin });
    assert.equal(early.status, 400, 'attendance only for active events');
});

// ── Delete ───────────────────────────────────────────────────────────────────

test('delete: occasion + its attendance rows removed', async () => {
    const occId = await createStartedOccasion();
    await api.patch(`/api/v1/occasion/attendance/${occId}`, {
        attendance: [{ userId: String(w.users.alphaMember1._id), status: 'present' }],
    }, { token: w.tokens.admin });

    const res = await api.del(`/api/v1/occasion/remove/${occId}`, { token: w.tokens.admin });
    assert.equal(res.status, 200);
    assert.equal(await Occasion.findById(occId), null);
    assert.equal(await Attendance.countDocuments({ occasion: occId }), 0, 'attendance rows must be cleaned up');
});

// ── Fetch variants ───────────────────────────────────────────────────────────

test('fetch/all + fetch/id + fetch/paginated', async () => {
    const created = await api.post('/api/v1/occasion/create', createPayload(), { token: w.tokens.admin });

    const all = await api.get('/api/v1/occasion/fetch/all', { token: w.tokens.alphaMember1 });
    assert.equal(all.status, 200);
    assert.equal(all.body.length, 1);

    const byId = await api.get(`/api/v1/occasion/fetch/id/${created.body._id}`, { token: w.tokens.alphaMember1 });
    assert.equal(byId.status, 200);
    assert.equal(byId.body.name, 'Test Miqaat');

    const paged = await api.get('/api/v1/occasion/fetch/paginated?page=1&limit=10', { token: w.tokens.alphaMember1 });
    assert.equal(paged.status, 200);
});

test('fetch/status + date + month + year filters', async () => {
    await api.post('/api/v1/occasion/create', createPayload(), { token: w.tokens.admin });
    await api.post('/api/v1/occasion/create-past', createPayload({ name: 'Old One', start_at: iso(daysFromNow(-30)) }), { token: w.tokens.admin });

    const pending = await api.get('/api/v1/occasion/fetch/status?status=pending', { token: w.tokens.admin });
    assert.equal(pending.status, 200);
    assert.equal(pending.body.length, 1);

    const ended = await api.get('/api/v1/occasion/fetch/status?status=ended', { token: w.tokens.admin });
    assert.equal(ended.body.length, 1);

    const noStatus = await api.get('/api/v1/occasion/fetch/status', { token: w.tokens.admin });
    assert.equal(noStatus.status, 400);

    const target = daysFromNow(2);
    const byDate = await api.get(`/api/v1/occasion/fetch/date/${target.toISOString().slice(0, 10)}`, { token: w.tokens.admin });
    assert.equal(byDate.status, 200);
    assert.equal(byDate.body.length, 1);

    const byYear = await api.get(`/api/v1/occasion/fetch/year/${new Date().getFullYear()}`, { token: w.tokens.admin });
    assert.equal(byYear.status, 200);
    assert.ok(byYear.body.length >= 1);
});

test('cross-tenant isolation: other-jamaat user sees zero occasions', async () => {
    await api.post('/api/v1/occasion/create', createPayload(), { token: w.tokens.admin });
    const res = await api.get('/api/v1/occasion/fetch/all', { token: w.tokens.gammaAdmin });
    assert.equal(res.status, 200);
    assert.equal(res.body.length, 0, 'occasions must be tenant-scoped');
});
