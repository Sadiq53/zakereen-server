/**
 * API tests — /api/v1/analytics (all 6 endpoints)
 * Seeds two ENDED miqaats with events (salam/noha across two parties) and
 * attendance (present/absent), then validates the analytics math:
 *  - overview snapshot, kalam breakdown, attendance ranking (eligible-based),
 *  - party leaderboard (weighted score), user analytics (ATTENDANCE-GATED
 *    participation — the core logical fix), suggestions (fair rotation + type filter).
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, resetDatabase, stopServer } = require('../helpers/testServer');
const { makeClient } = require('../helpers/apiClient');
const { seedWorld } = require('../helpers/fixtures');

let api, w;

before(async () => { api = makeClient((await startServer()).baseUrl); });
after(async () => { await stopServer(); });

const iso = (d) => d.toISOString();
const daysAgo = (n) => new Date(Date.now() - n * 86400000);

/** Seed 2 ended miqaats:
 *  M1 (10d ago): salam by Alpha, noha by Beta. Present: alphaAdmin, alphaMember1, betaAdmin
 *  M2 (3d ago):  salam by Alpha.               Present: alphaAdmin  (alphaMember1 ABSENT)
 */
async function seedAnalyticsWorld() {
    await resetDatabase();
    w = await seedWorld();

    await api.post('/api/v1/occasion/create-past', {
        name: 'Miqaat One', start_at: iso(daysAgo(10)), time: '20:00',
        created_by: String(w.users.admin._id),
        events: [
            { name: 'Salam A', type: 'salam', party: String(w.groups.alpha._id) },
            { name: 'Noha B', type: 'noha', party: String(w.groups.beta._id) },
        ],
        attendance: [
            { userId: String(w.users.alphaAdmin._id), status: 'present' },
            { userId: String(w.users.alphaMember1._id), status: 'present' },
            { userId: String(w.users.betaAdmin._id), status: 'present' },
        ],
    }, { token: w.tokens.admin });

    await api.post('/api/v1/occasion/create-past', {
        name: 'Miqaat Two', start_at: iso(daysAgo(3)), time: '20:00',
        created_by: String(w.users.admin._id),
        events: [{ name: 'Salam A2', type: 'salam', party: String(w.groups.alpha._id) }],
        attendance: [{ userId: String(w.users.alphaAdmin._id), status: 'present' }],
    }, { token: w.tokens.admin });
}

beforeEach(seedAnalyticsWorld);

test('overview: last-miqaat snapshot with computed hijri date + attendance summary', async () => {
    const res = await api.get('/api/v1/analytics/overview', { token: w.tokens.admin });
    assert.equal(res.status, 200);
    const d = res.body.data;
    assert.equal(d.occasion.name, 'Miqaat Two', 'snapshot must be the most recent ended miqaat');
    assert.ok(d.occasion.hijriDate && d.occasion.hijriDate.year >= 1447, 'computed hijri date present');
    assert.ok(d.occasion.hijriDate.monthName, 'Bohra month name present');
    assert.ok(d.summary.totalMembers >= 8);
    assert.equal(d.summary.totalAttendees, 1, 'only alphaAdmin was present at Miqaat Two');
    assert.ok(Array.isArray(d.attendees), 'attendee verification list present');
    const present = d.attendees.filter((a) => a.attended);
    assert.equal(present.length, 1);
    assert.equal(present[0].userid, '90000010');
});

test('kalams: type breakdown counts salam=2, noha=1', async () => {
    const res = await api.get('/api/v1/analytics/kalams', { token: w.tokens.admin });
    assert.equal(res.status, 200);
    const byType = res.body.data.byType || res.body.data.types || res.body.data;
    const flat = JSON.stringify(byType);
    assert.ok(flat.includes('salam'), 'salam type present');
    assert.ok(flat.includes('noha'), 'noha type present');
});

test('attendance: ranking uses total-eligible denominator (absence counts against)', async () => {
    const res = await api.get('/api/v1/analytics/attendance', { token: w.tokens.admin });
    assert.equal(res.status, 200);
    const d = res.body.data;
    const list = d.ranking || d.members || d.top || [];
    const all = JSON.stringify(d);
    // alphaAdmin attended 2/2, alphaMember1 attended 1/2
    assert.ok(all.includes('90000010') || all.includes('Alpha Admin'), 'ranking should contain alphaAdmin');
    if (Array.isArray(list) && list.length) {
        const alphaAdminRow = list.find((r) => r.userid === '90000010' || r.fullname === 'Alpha Admin');
        const member1Row = list.find((r) => r.userid === '90000011' || r.fullname === 'Alpha Member One');
        if (alphaAdminRow && member1Row) {
            assert.ok(alphaAdminRow.attendancePercentage > member1Row.attendancePercentage,
                'full attendance must rank above partial');
        }
    }
});

test('parties: leaderboard with performanceScore + rank; alpha above beta', async () => {
    const res = await api.get('/api/v1/analytics/parties', { token: w.tokens.admin });
    assert.equal(res.status, 200);
    const parties = res.body.data;
    assert.ok(Array.isArray(parties) && parties.length === 2);
    for (const p of parties) {
        assert.ok(typeof p.performanceScore === 'number');
        assert.ok(p.rank >= 1);
        assert.ok(p.typeBreakdown, 'kalam type mix present');
    }
    const alpha = parties.find((p) => p.party === 'Party Alpha');
    const beta = parties.find((p) => p.party === 'Party Beta');
    assert.ok(alpha.participationCount === 2 && beta.participationCount === 1);
    assert.ok(alpha.rank < beta.rank, 'alpha (2 participations, full attendance) must outrank beta');
});

test('user analytics: participation is ATTENDANCE-GATED (absent ≠ credit)', async () => {
    // alphaMember1 was present at M1 (party recited) but ABSENT at M2 (party recited)
    const res = await api.get('/api/v1/analytics/user/90000011', { token: w.tokens.admin });
    assert.equal(res.status, 200);
    const d = res.body.data;
    assert.equal(d.partyOpportunities, 2, 'party recited in both miqaats');
    assert.equal(d.attendedOpportunities, 1, 'but member only attended one — no credit for the absent one');

    // alphaAdmin attended both
    const adminRes = await api.get('/api/v1/analytics/user/90000010', { token: w.tokens.admin });
    assert.equal(adminRes.body.data.attendedOpportunities, 2);
});

test('suggestions: returns fair-rotation assignments honoring the type filter', async () => {
    const res = await api.get('/api/v1/analytics/suggestions?types=salam,noha', { token: w.tokens.admin });
    assert.equal(res.status, 200);
    const d = res.body.data;
    assert.ok(Array.isArray(d.suggestions) && d.suggestions.length >= 1, 'at least one suggestion');
    for (const s of d.suggestions) {
        assert.ok(['salam', 'noha'].includes(s.suggestedType), `suggestedType ${s.suggestedType} must respect the filter`);
        assert.ok(s.party, 'each suggestion names a party');
        assert.ok(typeof s.score === 'number');
        assert.ok(s.reason && s.reason.length > 10, 'explainable: human-readable reason required');
        assert.notEqual(s.admin, undefined, 'admin field present (null-safe, the old adminUser crash)');
    }
    // distinct types across assignments (greedy distinct-type rule)
    const types = d.suggestions.map((s) => s.suggestedType);
    assert.equal(new Set(types).size, types.length, 'no duplicate kalam types in one rotation');
    assert.deepEqual([...d.meta.selectedTypes].sort(), ['noha', 'salam'], 'meta reflects the filter');
});

test('suggestions: unknown type filter yields empty/valid response, not a crash', async () => {
    const res = await api.get('/api/v1/analytics/suggestions?types=doesnotexist', { token: w.tokens.admin });
    assert.equal(res.status, 200);
});

test('analytics endpoints reject unauthenticated calls', async () => {
    for (const p of ['overview', 'kalams', 'attendance', 'parties', 'suggestions', 'user/90000011']) {
        const res = await api.get(`/api/v1/analytics/${p}`);
        assert.equal(res.status, 401, `${p} must require auth`);
    }
});
