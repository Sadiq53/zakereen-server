/**
 * API tests — Strict Per-Member Geo-Verified Attendance & Super/Root Admin Override
 * Covers:
 *   1. GroupAdmin at venue marks [self, unverifiedMember1, unverifiedMember2] present ->
 *      ONLY self is marked present; unverified members (no GPS / no permission) are auto-rejected & stay absent
 *   2. GroupAdmin at venue marks [self, verifiedOnSiteMember, awayMember, unverifiedMember] ->
 *      self + verifiedOnSiteMember succeed; awayMember & unverifiedMember auto-rejected & stay absent
 *   3. Member with mocked GPS ping is auto-rejected (MOCK_LOCATION) and stays absent
 *   4. ONLY superadmin and rootadmin bypass geo checks & mark anyone without coordinates;
 *      regular admin CANNOT bypass (both /attendance/:id and /update/:id enforce geo for admin)
 *   5. GET /api/v1/occasion/:id/presence-status accurately reports verified/outside/mocked/unverified
 *   6. GroupAdmin outside geofence / mock / stale / low-accuracy GPS is denied 403/400;
 *      bounded indoor GPS accuracy slack (<= 60m -> +25m max) works accurately
 *   7. Legacy group without user.groupId (resolved via Group.admin + Group.members) works cleanly
 *   8. Concurrent saves by two on-site GroupAdmins preserve all accepted attendees atomically
 *   9. Previously superadmin-overridden present member stays preserved when groupadmin saves self
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, resetDatabase, stopServer } = require('../helpers/testServer');
const { makeClient } = require('../helpers/apiClient');
const { seedWorld, makeUser } = require('../helpers/fixtures');
const Occasion = require('../../models/occassion');
const Attendance = require('../../models/attendance');
const Group = require('../../models/group');
const presenceService = require('../../services/presenceService');
const { generateToken } = require('../../middlewares/auth');

const VENUE_LAT = 22.6968864;
const VENUE_LON = 75.8604169;
// ~25m north of venue (well inside 150m radius)
const ON_SITE_LAT = 22.69711;
const ON_SITE_LON = 75.86042;
// ~850m north of venue (well outside 150m radius)
const AWAY_LAT = 22.7045;
const AWAY_LON = 75.8604169;
// ~165m north of venue (slightly beyond 150m, within 150 + 25m accuracy slack)
const BOUNDARY_LAT = 22.69837;
const BOUNDARY_LON = 75.8604169;

let api, w;

before(async () => {
    api = makeClient((await startServer()).baseUrl);
});

after(async () => {
    await stopServer();
});

beforeEach(async () => {
    await resetDatabase();
    presenceService.__clearMemoryPresenceForTests();
    w = await seedWorld();
    const allIds = Object.values(w.users).map((u) => String(u._id));
    await Promise.all([
        ...allIds.map((id) => presenceService.clearPresence(w.tenant._id, id)),
        ...allIds.map((id) => presenceService.clearPresence(w.otherTenant._id, id)),
    ]);
});

async function createGeoStartedOccasion(radius = 150) {
    const now = new Date();
    const startAt = new Date(now.getTime() - 60 * 60 * 1000);
    const endsAt = new Date(now.getTime() + 2 * 60 * 60 * 1000);
    return await Occasion.create({
        tenantId: w.tenant._id,
        name: 'Geo Miqaat Test',
        start_at: startAt,
        time: startAt,
        ends_at: endsAt,
        location: 'Office Venue',
        locationName: 'Office Venue',
        latitude: VENUE_LAT,
        longitude: VENUE_LON,
        geofenceRadius: radius,
        geoRestrictionEnabled: true,
        status: 'started',
        created_by: String(w.users.admin._id),
        attendees: [],
        events: [],
    });
}

test('groupadmin at location marks self + unverified members -> ONLY self marked present, others stay absent', async () => {
    const occ = await createGeoStartedOccasion(150);

    // GroupAdmin tries to mark self AND both group members (neither member registered location)
    const res = await api.patch(`/api/v1/occasion/attendance/${occ._id}`, {
        callerLocation: {
            latitude: ON_SITE_LAT,
            longitude: ON_SITE_LON,
            accuracy: 12,
            mocked: false,
            timestamp: Date.now(),
        },
        attendance: [
            { userId: String(w.users.alphaAdmin._id), status: 'present', location: { latitude: ON_SITE_LAT, longitude: ON_SITE_LON, mocked: false, timestamp: Date.now() } },
            { userId: String(w.users.alphaMember1._id), status: 'present' },
            { userId: String(w.users.alphaMember2._id), status: 'present' },
        ],
    }, { token: w.tokens.alphaAdmin });

    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.attendanceResult.accepted.length, 1);
    assert.equal(res.body.attendanceResult.accepted[0].userId, String(w.users.alphaAdmin._id));
    assert.equal(res.body.attendanceResult.rejected.length, 2);
    assert.ok(res.body.attendanceResult.rejected.every((r) => r.reason === 'LOCATION_NOT_VERIFIED' && r.status === 'absent'));

    // ONLY groupadmin must be present in both Occasion.attendees and Attendance collection
    assert.deepEqual(res.body.data.attendees.map(String), [String(w.users.alphaAdmin._id)]);
    const saved = await Attendance.find({ occasion: occ._id, status: 'present' }).lean();
    assert.equal(saved.length, 1);
    assert.equal(String(saved[0].user), String(w.users.alphaAdmin._id));
    assert.equal(saved[0].geoValidated, true);
});

test('strict per-member verification: on-site pinged member accepted, away/unverified members auto-rejected', async () => {
    const occ = await createGeoStartedOccasion(150);

    // Member1 registers live GPS inside venue; Member2 registers GPS from away; Member3 never shares GPS
    const p1 = await api.post('/api/v1/occasion/presence', {
        latitude: ON_SITE_LAT,
        longitude: ON_SITE_LON,
        accuracy: 10,
        mocked: false,
        timestamp: Date.now(),
    }, { token: w.tokens.alphaMember1 });
    assert.equal(p1.status, 200);

    const p2 = await api.post('/api/v1/occasion/presence', {
        latitude: AWAY_LAT,
        longitude: AWAY_LON,
        accuracy: 10,
        mocked: false,
        timestamp: Date.now(),
    }, { token: w.tokens.alphaMember2 });
    assert.equal(p2.status, 200);

    const alphaMember3 = await makeUser({
        fullname: 'Alpha Member Three',
        userid: '90000013',
        role: 'member',
        tenantId: w.tenant._id,
        groupId: w.groups.alpha._id,
        belongsto: 'Party Alpha',
    });
    await Group.updateOne({ _id: w.groups.alpha._id }, { $addToSet: { members: String(alphaMember3._id) } });

    const res = await api.patch(`/api/v1/occasion/attendance/${occ._id}`, {
        callerLocation: {
            latitude: ON_SITE_LAT,
            longitude: ON_SITE_LON,
            accuracy: 15,
            mocked: false,
            timestamp: Date.now(),
        },
        attendance: [
            { userId: String(w.users.alphaAdmin._id), status: 'present' },
            { userId: String(w.users.alphaMember1._id), status: 'present' },
            { userId: String(w.users.alphaMember2._id), status: 'present' },
            { userId: String(alphaMember3._id), status: 'present' },
        ],
    }, { token: w.tokens.alphaAdmin });

    assert.equal(res.status, 200);
    assert.equal(res.body.attendanceResult.accepted.length, 2);
    assert.equal(res.body.attendanceResult.rejected.length, 2);

    const reasonsByUser = new Map(res.body.attendanceResult.rejected.map((r) => [r.userId, r.reason]));
    assert.equal(reasonsByUser.get(String(w.users.alphaMember2._id)), 'OUTSIDE_GEOFENCE');
    assert.equal(reasonsByUser.get(String(alphaMember3._id)), 'LOCATION_NOT_VERIFIED');

    const occAttendeeIds = res.body.data.attendees.map(String);
    assert.ok(occAttendeeIds.includes(String(w.users.alphaAdmin._id)));
    assert.ok(occAttendeeIds.includes(String(w.users.alphaMember1._id)));
    assert.ok(!occAttendeeIds.includes(String(w.users.alphaMember2._id)));
    assert.ok(!occAttendeeIds.includes(String(alphaMember3._id)));

    // Batch presence-status endpoint matches exact states
    const statusRes = await api.get(`/api/v1/occasion/${occ._id}/presence-status`, { token: w.tokens.alphaAdmin });
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.body.statuses[String(w.users.alphaMember1._id)].state, 'verified');
    assert.equal(statusRes.body.statuses[String(w.users.alphaMember2._id)].state, 'outside');
    assert.equal(statusRes.body.statuses[String(alphaMember3._id)].state, 'unverified');
});

test('mocked GPS ping on member device is auto-rejected (MOCK_LOCATION) and stays absent', async () => {
    const occ = await createGeoStartedOccasion(150);

    await api.post('/api/v1/occasion/presence', {
        latitude: ON_SITE_LAT,
        longitude: ON_SITE_LON,
        mocked: false,
        timestamp: Date.now(),
    }, { token: w.tokens.alphaMember1 });

    const spoofPing = await api.post('/api/v1/occasion/presence', {
        latitude: ON_SITE_LAT,
        longitude: ON_SITE_LON,
        mocked: true,
        timestamp: Date.now(),
    }, { token: w.tokens.alphaMember2 });
    assert.equal(spoofPing.status, 200);
    assert.equal(spoofPing.body.status, 'mocked');

    const res = await api.patch(`/api/v1/occasion/attendance/${occ._id}`, {
        callerLocation: { latitude: ON_SITE_LAT, longitude: ON_SITE_LON, mocked: false, timestamp: Date.now() },
        attendance: [
            { userId: String(w.users.alphaAdmin._id), status: 'present' },
            { userId: String(w.users.alphaMember1._id), status: 'present' },
            { userId: String(w.users.alphaMember2._id), status: 'present' },
        ],
    }, { token: w.tokens.alphaAdmin });

    assert.equal(res.status, 200);
    assert.equal(res.body.attendanceResult.accepted.length, 2);
    assert.equal(res.body.attendanceResult.rejected.length, 1);
    assert.equal(res.body.attendanceResult.rejected[0].reason, 'MOCK_LOCATION');
});

test('superadmin and rootadmin overcome location restriction; regular admin CANNOT bypass', async () => {
    const occ = await createGeoStartedOccasion(150);

    // Regular admin without GPS cannot mark unverified members present
    const adminAttempt = await api.patch(`/api/v1/occasion/attendance/${occ._id}`, {
        attendance: [{ userId: String(w.users.alphaMember1._id), status: 'present' }],
    }, { token: w.tokens.admin });
    assert.equal(adminAttempt.status, 400);

    // Regular admin cannot bypass via /occasion/update/:id either
    const adminBypassAttempt = await api.patch(`/api/v1/occasion/update/${occ._id}`, {
        attendance: [{ userId: String(w.users.alphaMember1._id), status: 'present' }],
    }, { token: w.tokens.admin });
    assert.equal(adminBypassAttempt.status, 403);

    // Regular admin AT venue still cannot mark unverified alphaMember1 present
    const adminOnSite = await api.patch(`/api/v1/occasion/attendance/${occ._id}`, {
        callerLocation: { latitude: ON_SITE_LAT, longitude: ON_SITE_LON, mocked: false, timestamp: Date.now() },
        attendance: [
            { userId: String(w.users.admin._id), status: 'present' },
            { userId: String(w.users.alphaMember1._id), status: 'present' },
        ],
    }, { token: w.tokens.admin });
    assert.equal(adminOnSite.status, 200);
    assert.equal(adminOnSite.body.attendanceResult.accepted.length, 1);
    assert.equal(adminOnSite.body.attendanceResult.rejected[0].reason, 'LOCATION_NOT_VERIFIED');

    // Superadmin marks ANYONE present WITHOUT any coordinates even if member had an away ping
    await api.post('/api/v1/occasion/presence', {
        latitude: AWAY_LAT,
        longitude: AWAY_LON,
        mocked: false,
        timestamp: Date.now(),
    }, { token: w.tokens.alphaMember2 });

    const superRes = await api.patch(`/api/v1/occasion/attendance/${occ._id}`, {
        attendance: [
            { userId: String(w.users.alphaMember1._id), status: 'present' },
            { userId: String(w.users.alphaMember2._id), status: 'present' },
        ],
    }, { token: w.tokens.superadmin });
    assert.equal(superRes.status, 200);
    assert.equal(superRes.body.attendanceResult.accepted.length, 2);
    assert.equal(superRes.body.attendanceResult.rejected.length, 0);

    // Rootadmin marks betaMember1 present without any coordinates (with X-Tenant-Id header)
    const rootRes = await api.patch(`/api/v1/occasion/attendance/${occ._id}`, {
        attendance: [{ userId: String(w.users.betaMember1._id), status: 'present' }],
    }, { token: w.tokens.rootadmin });
    assert.equal(rootRes.status, 200);
    assert.equal(rootRes.body.attendanceResult.accepted.length, 1);
    assert.equal(rootRes.body.data.attendees.length, 4);

    // If groupadmin later saves self as present alongside already-overridden members, overrides are preserved
    const laterAdminSave = await api.patch(`/api/v1/occasion/attendance/${occ._id}`, {
        callerLocation: { latitude: ON_SITE_LAT, longitude: ON_SITE_LON, mocked: false, timestamp: Date.now() },
        attendance: [
            { userId: String(w.users.alphaAdmin._id), status: 'present' },
            { userId: String(w.users.alphaMember1._id), status: 'present' },
        ],
    }, { token: w.tokens.alphaAdmin });
    assert.equal(laterAdminSave.status, 200);
    assert.equal(laterAdminSave.body.attendanceResult.rejected.length, 0);
    assert.equal(laterAdminSave.body.data.attendees.length, 5);
});

test('groupadmin outside geofence or using mock/stale/low-accuracy GPS is denied 403/400', async () => {
    const occ = await createGeoStartedOccasion(150);

    const outside = await api.patch(`/api/v1/occasion/attendance/${occ._id}`, {
        callerLocation: { latitude: AWAY_LAT, longitude: AWAY_LON, mocked: false, timestamp: Date.now() },
        attendance: [{ userId: String(w.users.alphaAdmin._id), status: 'present' }],
    }, { token: w.tokens.alphaAdmin });
    assert.equal(outside.status, 403);

    const mocked = await api.patch(`/api/v1/occasion/attendance/${occ._id}`, {
        callerLocation: { latitude: ON_SITE_LAT, longitude: ON_SITE_LON, mocked: true, timestamp: Date.now() },
        attendance: [{ userId: String(w.users.alphaAdmin._id), status: 'present' }],
    }, { token: w.tokens.alphaAdmin });
    assert.equal(mocked.status, 403);

    const stale = await api.patch(`/api/v1/occasion/attendance/${occ._id}`, {
        callerLocation: { latitude: ON_SITE_LAT, longitude: ON_SITE_LON, mocked: false, timestamp: Date.now() - 10 * 60 * 1000 },
        attendance: [{ userId: String(w.users.alphaAdmin._id), status: 'present' }],
    }, { token: w.tokens.alphaAdmin });
    assert.equal(stale.status, 400);

    const coarse = await api.patch(`/api/v1/occasion/attendance/${occ._id}`, {
        callerLocation: { latitude: ON_SITE_LAT, longitude: ON_SITE_LON, accuracy: 500, mocked: false, timestamp: Date.now() },
        attendance: [{ userId: String(w.users.alphaAdmin._id), status: 'present' }],
    }, { token: w.tokens.alphaAdmin });
    assert.equal(coarse.status, 400);

    // Bounded indoor GPS accuracy buffer (distance ~165m, accuracy 25m on 150m fence => accepted)
    const boundaryOk = await api.patch(`/api/v1/occasion/attendance/${occ._id}`, {
        callerLocation: { latitude: BOUNDARY_LAT, longitude: BOUNDARY_LON, accuracy: 25, mocked: false, timestamp: Date.now() },
        attendance: [{ userId: String(w.users.alphaAdmin._id), status: 'present' }],
    }, { token: w.tokens.alphaAdmin });
    assert.equal(boundaryOk.status, 200);
});

test('groupadmin without user.groupId marks self & verified on-site member while rejecting unverified', async () => {
    const occ = await createGeoStartedOccasion(150);

    const legacyAdmin = await makeUser({
        fullname: 'Legacy GroupAdmin',
        userid: '90000050',
        role: 'groupadmin',
        tenantId: w.tenant._id,
        groupId: null,
        belongsto: 'Legacy Party',
    });
    const legacyMemberOnSite = await makeUser({
        fullname: 'Legacy Member OnSite',
        userid: '90000051',
        role: 'member',
        tenantId: w.tenant._id,
        groupId: null,
        belongsto: 'Legacy Party',
    });
    const legacyMemberAbsent = await makeUser({
        fullname: 'Legacy Member Absent',
        userid: '90000052',
        role: 'member',
        tenantId: w.tenant._id,
        groupId: null,
        belongsto: 'Legacy Party',
    });
    await Group.create({
        tenantId: w.tenant._id,
        name: 'Legacy Party',
        admin: String(legacyAdmin._id),
        members: [String(legacyAdmin._id), String(legacyMemberOnSite._id), String(legacyMemberAbsent._id)],
    });

    await api.post('/api/v1/occasion/presence', {
        latitude: ON_SITE_LAT,
        longitude: ON_SITE_LON,
        mocked: false,
        timestamp: Date.now(),
    }, { token: generateToken(legacyMemberOnSite) });

    const token = generateToken(legacyAdmin);
    const res = await api.patch(`/api/v1/occasion/attendance/${occ._id}`, {
        callerLocation: { latitude: ON_SITE_LAT, longitude: ON_SITE_LON, mocked: false, timestamp: Date.now() },
        attendance: [
            { userId: String(legacyAdmin._id), status: 'present' },
            { userId: String(legacyMemberOnSite._id), status: 'present' },
            { userId: String(legacyMemberAbsent._id), status: 'present' },
        ],
    }, { token });

    assert.equal(res.status, 200);
    assert.equal(res.body.data.attendees.length, 2);
    assert.equal(res.body.attendanceResult.rejected.length, 1);
    assert.equal(res.body.attendanceResult.rejected[0].userId, String(legacyMemberAbsent._id));
});

test('concurrent saves by two groupadmins atomically preserve verified attendees', async () => {
    const occ = await createGeoStartedOccasion(150);
    const fix = { latitude: ON_SITE_LAT, longitude: ON_SITE_LON, accuracy: 10, mocked: false, timestamp: Date.now() };

    await Promise.all([
        api.post('/api/v1/occasion/presence', fix, { token: w.tokens.alphaMember1 }),
        api.post('/api/v1/occasion/presence', fix, { token: w.tokens.betaMember1 }),
    ]);

    const [resA, resB] = await Promise.all([
        api.patch(`/api/v1/occasion/attendance/${occ._id}`, {
            callerLocation: fix,
            attendance: [
                { userId: String(w.users.alphaAdmin._id), status: 'present' },
                { userId: String(w.users.alphaMember1._id), status: 'present' },
            ],
        }, { token: w.tokens.alphaAdmin }),
        api.patch(`/api/v1/occasion/attendance/${occ._id}`, {
            callerLocation: fix,
            attendance: [
                { userId: String(w.users.betaAdmin._id), status: 'present' },
                { userId: String(w.users.betaMember1._id), status: 'present' },
            ],
        }, { token: w.tokens.betaAdmin }),
    ]);

    assert.equal(resA.status, 200);
    assert.equal(resB.status, 200);

    const freshOcc = await Occasion.findById(occ._id).lean();
    assert.equal(freshOcc.attendees.length, 4, 'neither concurrent group save should overwrite the other');
});

test('marking absent does not require GPS even on geo-restricted occasion', async () => {
    const occ = await createGeoStartedOccasion(150);
    await Occasion.updateOne({ _id: occ._id }, { $addToSet: { attendees: w.users.alphaMember1._id } });

    const res = await api.patch(`/api/v1/occasion/attendance/${occ._id}`, {
        attendance: [{ userId: String(w.users.alphaMember1._id), status: 'absent' }],
    }, { token: w.tokens.alphaAdmin });

    assert.equal(res.status, 200);
    assert.equal(res.body.data.attendees.length, 0);
});

test('presence endpoint rejects invalid coordinates cleanly', async () => {
    const bad = await api.post('/api/v1/occasion/presence', {
        latitude: 120,
        longitude: 200,
    }, { token: w.tokens.alphaMember1 });
    assert.equal(bad.status, 400);
});
