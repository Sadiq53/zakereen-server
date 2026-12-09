/**
 * API tests — Geo-restricted Attendance & Hybrid Presence Verification
 * Covers:
 *   1. GroupAdmin at venue marks self + own group members present (Zod preserves location)
 *   2. Hybrid per-member rejection: member with out-of-geofence ping stays absent while at-venue members are marked present
 *   3. Mocked GPS ping on member device is auto-rejected (MOCK_LOCATION) and stays absent
 *   4. Caller outside geofence / mocked GPS / stale timestamp rejected cleanly (403 / 400)
 *   5. Indoor GPS accuracy buffer (accuracy <= 60m) vs coarse low-accuracy rejection (> 200m)
 *   6. GroupAdmin resolved via Group.admin + Group.members even when user.groupId is absent
 *   7. Concurrent updates from two GroupAdmins preserve both groups atomically in occasion.attendees
 *   8. Presence ping validation & tenant scoping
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

test('groupadmin at location marks self + group members present (location preserved through Zod)', async () => {
    const occ = await createGeoStartedOccasion(150);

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
    assert.equal(res.body.attendanceResult.accepted.length, 3);
    assert.equal(res.body.attendanceResult.rejected.length, 0);

    const saved = await Attendance.find({ occasion: occ._id, status: 'present' }).lean();
    assert.equal(saved.length, 3);
    assert.ok(saved.every((r) => r.geoValidated === true));
    assert.equal(res.body.data.attendees.length, 3);
});

test('hybrid auto-reject: member away via device ping stays absent while on-site & un-pinged group members succeed', async () => {
    const occ = await createGeoStartedOccasion(150);

    // Member1 pings from ON_SITE; Member2 pings from AWAY (home)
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

    // Extra member in same group with no active device ping -> verified by on-site groupadmin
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
    assert.equal(res.body.attendanceResult.accepted.length, 3);
    assert.equal(res.body.attendanceResult.rejected.length, 1);

    const rej = res.body.attendanceResult.rejected[0];
    assert.equal(rej.userId, String(w.users.alphaMember2._id));
    assert.equal(rej.reason, 'OUTSIDE_GEOFENCE');
    assert.equal(rej.status, 'absent');

    // Member2 must NOT be in occasion.attendees or marked present in Attendance collection
    const occAttendeeIds = res.body.data.attendees.map(String);
    assert.ok(occAttendeeIds.includes(String(w.users.alphaAdmin._id)));
    assert.ok(occAttendeeIds.includes(String(w.users.alphaMember1._id)));
    assert.ok(occAttendeeIds.includes(String(alphaMember3._id)));
    assert.ok(!occAttendeeIds.includes(String(w.users.alphaMember2._id)), 'away member must stay absent');

    const awayRow = await Attendance.findOne({ occasion: occ._id, user: w.users.alphaMember2._id }).lean();
    assert.equal(awayRow, null);
});

test('hybrid auto-reject: member device reporting mocked GPS is flagged and rejected while others succeed', async () => {
    const occ = await createGeoStartedOccasion(150);

    const spoofPing = await api.post('/api/v1/occasion/presence', {
        latitude: ON_SITE_LAT,
        longitude: ON_SITE_LON,
        mocked: true,
        timestamp: Date.now(),
    }, { token: w.tokens.alphaMember2 });
    assert.equal(spoofPing.status, 200);
    assert.equal(spoofPing.body.status, 'mocked');

    const res = await api.patch(`/api/v1/occasion/attendance/${occ._id}`, {
        callerLocation: {
            latitude: ON_SITE_LAT,
            longitude: ON_SITE_LON,
            mocked: false,
            timestamp: Date.now(),
        },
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

test('groupadmin without user.groupId (resolved via Group.admin + Group.members) can mark self & members', async () => {
    const occ = await createGeoStartedOccasion(150);

    const legacyAdmin = await makeUser({
        fullname: 'Legacy GroupAdmin',
        userid: '90000050',
        role: 'groupadmin',
        tenantId: w.tenant._id,
        groupId: null,
        belongsto: 'Legacy Party',
    });
    const legacyMember = await makeUser({
        fullname: 'Legacy Member',
        userid: '90000051',
        role: 'member',
        tenantId: w.tenant._id,
        groupId: null,
        belongsto: 'Legacy Party',
    });
    await Group.create({
        tenantId: w.tenant._id,
        name: 'Legacy Party',
        admin: String(legacyAdmin._id),
        members: [String(legacyAdmin._id), String(legacyMember._id)],
    });

    const token = generateToken(legacyAdmin);
    const res = await api.patch(`/api/v1/occasion/attendance/${occ._id}`, {
        callerLocation: { latitude: ON_SITE_LAT, longitude: ON_SITE_LON, mocked: false, timestamp: Date.now() },
        attendance: [
            { userId: String(legacyAdmin._id), status: 'present' },
            { userId: String(legacyMember._id), status: 'present' },
        ],
    }, { token });

    assert.equal(res.status, 200);
    assert.equal(res.body.data.attendees.length, 2);
});

test('concurrent saves by two groupadmins atomically preserve all accepted attendees', async () => {
    const occ = await createGeoStartedOccasion(150);
    const fix = { latitude: ON_SITE_LAT, longitude: ON_SITE_LON, accuracy: 10, mocked: false, timestamp: Date.now() };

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
