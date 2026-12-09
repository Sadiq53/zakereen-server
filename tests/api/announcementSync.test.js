/**
 * API & Service tests — Automated Announcement Group Lifecycle Sync
 *
 * Verifies:
 *   1. Creating a Jamaat auto-creates its tenant_jamaat group and enrolls it in global_jamiat
 *   2. Assigning a coordinator adds them as admin+member in tenant_jamaat and member-only in global_jamiat
 *   3. Creating members via /users/create, /users/bulk-insert, and /group/create (inline userDetails)
 *      auto-adds them to both tenant_jamaat and global_jamiat
 *   4. Transferring a member between Jamaats moves them across tenant_jamaat groups while keeping global_jamiat
 *   5. Updating user role syncs tenant_jamaat.admins; deleting user cleans all announcement groups
 *   6. Renaming, soft-deleting, and reactivating a tenant keeps announcement groups & global_jamiat in sync
 *   7. Concurrent sync & reconcileAllAnnouncementGroups() remain duplicate-free and idempotent
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, resetDatabase, stopServer } = require('../helpers/testServer');
const { makeClient } = require('../helpers/apiClient');
const { seedWorld, PASS } = require('../helpers/fixtures');
const AnnouncementGroup = require('../../models/announcementGroup');
const User = require('../../models/users');
const {
    ensureTenantJamaatGroup,
    reconcileAllAnnouncementGroups,
} = require('../../services/announcementSyncService');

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

test('createTenant + assignCoordinator auto-creates tenant_jamaat, enrolls in global_jamiat, and sets scoped permissions', async () => {
    const tenantRes = await api.post(
        '/api/v1/admin/tenants',
        { name: '  Saifee Nagar  ', slug: 'saifee-nagar' },
        { token: w.tokens.rootadmin }
    );
    assert.equal(tenantRes.status, 201);
    const tid = tenantRes.body.data._id;

    // 1. Global Jamiat exists and includes the newly created Jamaat tenant
    const globalGroup = await AnnouncementGroup.findOne({ type: 'global_jamiat' }).lean();
    assert.ok(globalGroup, 'global_jamiat group must be auto-created');
    assert.ok(
        globalGroup.tenants.some((t) => String(t) === String(tid)),
        'new Jamaat must be auto-enrolled in global_jamiat.tenants'
    );
    assert.ok(
        globalGroup.admins.some((a) => String(a) === String(w.users.rootadmin._id)),
        'rootadmin must be admin of global_jamiat'
    );

    // 2. Tenant's own announcement group exists immediately with trimmed name
    const tenantGroup = await AnnouncementGroup.findOne({
        tenantId: tid,
        type: 'tenant_jamaat',
    }).lean();
    assert.ok(tenantGroup, 'tenant_jamaat group must be auto-created on createTenant');
    assert.equal(tenantGroup.name, 'Saifee Nagar Announcements');
    assert.equal(tenantGroup.isReadOnly, true);

    // 3. Assign coordinator activates tenant and adds coordinator as tenant_jamaat admin+member & global_jamiat member-only
    const coordRes = await api.post(
        `/api/v1/admin/tenants/${tid}/coordinator`,
        { userid: '90000901', fullname: 'Saifee Coordinator' },
        { token: w.tokens.rootadmin }
    );
    assert.equal(coordRes.status, 200);
    const coordId = coordRes.body.data.coordinator._id;

    const [updatedTenantGroup, updatedGlobalGroup] = await Promise.all([
        AnnouncementGroup.findOne({ tenantId: tid, type: 'tenant_jamaat' }).lean(),
        AnnouncementGroup.findOne({ type: 'global_jamiat' }).lean(),
    ]);

    assert.ok(updatedTenantGroup.members.some((m) => String(m) === String(coordId)));
    assert.ok(updatedTenantGroup.admins.some((a) => String(a) === String(coordId)));
    assert.ok(updatedGlobalGroup.members.some((m) => String(m) === String(coordId)));
    assert.ok(
        !updatedGlobalGroup.admins.some((a) => String(a) === String(coordId)),
        'coordinator (superadmin) must NOT become admin of global_jamiat'
    );

    // Log in as coordinator and verify group visibility + post permissions
    const loginRes = await api.post('/api/v1/users/authentication/login', {
        userid: '90000901',
        userpass: '90000901',
    });
    assert.equal(loginRes.status, 200);
    const coordToken = loginRes.body.token;

    const groupsRes = await api.get('/api/v1/announcements/groups', { token: coordToken });
    assert.equal(groupsRes.status, 200);
    assert.ok(groupsRes.body.groups.some((g) => g._id === String(updatedGlobalGroup._id)));
    assert.ok(groupsRes.body.groups.some((g) => g._id === String(updatedTenantGroup._id)));

    const canPostTenant = await api.post(
        `/api/v1/announcements/groups/${updatedTenantGroup._id}/messages`,
        { content: 'Welcome to Saifee Nagar' },
        { token: coordToken }
    );
    assert.equal(canPostTenant.status, 201);

    const cannotPostGlobal = await api.post(
        `/api/v1/announcements/groups/${updatedGlobalGroup._id}/messages`,
        { content: 'Should not be allowed in global' },
        { token: coordToken }
    );
    assert.equal(cannotPostGlobal.status, 403);
});

test('createUser, bulkInsertUsers, and groupService.createGroup (inline userDetails) auto-add members to tenant_jamaat & global_jamiat', async () => {
    // Prepare brand-new tenant with coordinator
    const tenantRes = await api.post(
        '/api/v1/admin/tenants',
        { name: 'Burhani Park', slug: 'burhani-park' },
        { token: w.tokens.rootadmin }
    );
    const tid = tenantRes.body.data._id;
    await api.post(
        `/api/v1/admin/tenants/${tid}/coordinator`,
        { userid: '90000910', fullname: 'Burhani Coordinator' },
        { token: w.tokens.rootadmin }
    );
    const coordLogin = await api.post('/api/v1/users/authentication/login', {
        userid: '90000910',
        userpass: '90000910',
    });
    const coordToken = coordLogin.body.token;

    // 1. Single user via POST /users/create
    const singleRes = await api.post(
        '/api/v1/users/create',
        {
            fullname: 'Single Member',
            userid: '90000911',
            title: 'Mulla',
            role: 'member',
        },
        { token: coordToken }
    );
    assert.equal(singleRes.status, 201);
    const singleUserId = singleRes.body.user._id;

    // 2. Batch users via POST /users/bulk-insert
    const bulkRes = await api.post(
        '/api/v1/users/bulk-insert',
        {
            users: [
                { userid: '90000912', fullname: 'Bulk User One', role: 'member', groupname: 'Party One', title: 'Mulla' },
                { userid: '90000913', fullname: 'Bulk Tipper Two', role: 'member', groupname: 'Party One', title: 'tipper' },
            ],
        },
        { token: coordToken }
    );
    assert.equal(bulkRes.status, 200);
    assert.equal(bulkRes.body.result.successCount, 2);

    // 3. Inline user creation via POST /group/create
    const inlineGroupRes = await api.post(
        '/api/v1/group/create',
        {
            name: 'Party Inline',
            userDetails: {
                userid: '90000914',
                fullname: 'Inline Group Admin',
                title: 'tipper',
            },
        },
        { token: coordToken }
    );
    assert.equal(inlineGroupRes.status, 201);

    const createdUsers = await User.find({
        userid: { $in: ['90000911', '90000912', '90000913', '90000914'] },
    }).lean();
    assert.equal(createdUsers.length, 4);

    const [tenantGroup, globalGroup] = await Promise.all([
        AnnouncementGroup.findOne({ tenantId: tid, type: 'tenant_jamaat' }).lean(),
        AnnouncementGroup.findOne({ type: 'global_jamiat' }).lean(),
    ]);

    const tMemberSet = new Set(tenantGroup.members.map(String));
    const tAdminSet = new Set(tenantGroup.admins.map(String));
    const gMemberSet = new Set(globalGroup.members.map(String));
    const gAdminSet = new Set(globalGroup.admins.map(String));

    for (const u of createdUsers) {
        const uid = String(u._id);
        assert.ok(tMemberSet.has(uid), `user ${u.userid} must be in tenant_jamaat.members`);
        assert.ok(gMemberSet.has(uid), `user ${u.userid} must be in global_jamiat.members`);
        assert.ok(!tAdminSet.has(uid), `non-superadmin user ${u.userid} must not be in tenant_jamaat.admins`);
        assert.ok(!gAdminSet.has(uid), `user ${u.userid} must not be in global_jamiat.admins`);
    }

    // Verify GET /announcements/groups + GET /announcements/groups/:id resolvedMembers as single member
    const singleLogin = await api.post('/api/v1/users/authentication/login', {
        userid: '90000911',
        userpass: '90000911',
    });
    const memberToken = singleLogin.body.token;
    const memberGroups = await api.get('/api/v1/announcements/groups', { token: memberToken });
    assert.equal(memberGroups.status, 200);
    assert.ok(memberGroups.body.groups.some((g) => g._id === String(tenantGroup._id)));
    assert.ok(memberGroups.body.groups.some((g) => g._id === String(globalGroup._id)));

    const detailsRes = await api.get(`/api/v1/announcements/groups/${tenantGroup._id}`, { token: memberToken });
    assert.equal(detailsRes.status, 200);
    assert.ok(detailsRes.body.group.resolvedMembers.some((m) => String(m._id) === String(singleUserId)));
});

test('transferJamaat, updateUser role change, and deleteUser maintain accurate announcement group membership', async () => {
    await reconcileAllAnnouncementGroups();

    // Create a custom group in Test Jamaat containing freeMember
    const customRes = await api.post(
        '/api/v1/announcements/groups',
        {
            name: 'Test Jamaat Choir',
            members: [String(w.users.freeMember._id)],
        },
        { token: w.tokens.superadmin }
    );
    assert.equal(customRes.status, 201);
    const customGroupId = customRes.body.group._id;

    // 1. Transfer freeMember from Test Jamaat -> Other Jamaat
    const transferRes = await api.post(
        `/api/v1/users/${w.users.freeMember._id}/transfer-jamaat`,
        { newTenantId: String(w.otherTenant._id) },
        { token: w.tokens.rootadmin }
    );
    assert.equal(transferRes.status, 200);

    const [oldTenantGroup, newTenantGroup, customGroup, globalGroup] = await Promise.all([
        AnnouncementGroup.findOne({ tenantId: w.tenant._id, type: 'tenant_jamaat' }).lean(),
        AnnouncementGroup.findOne({ tenantId: w.otherTenant._id, type: 'tenant_jamaat' }).lean(),
        AnnouncementGroup.findById(customGroupId).lean(),
        AnnouncementGroup.findOne({ type: 'global_jamiat' }).lean(),
    ]);

    const freeId = String(w.users.freeMember._id);
    assert.ok(!oldTenantGroup.members.some((m) => String(m) === freeId), 'removed from old tenant_jamaat');
    assert.ok(!customGroup.members.some((m) => String(m) === freeId), 'removed from old tenant custom group');
    assert.ok(newTenantGroup.members.some((m) => String(m) === freeId), 'added to new tenant_jamaat');
    assert.ok(globalGroup.members.some((m) => String(m) === freeId), 'retained in global_jamiat');

    // 2. Role promotion & demotion on alphaMember2 via PATCH /users/update/:userid
    const promoteRes = await api.patch(
        `/api/v1/users/update/${w.users.alphaMember2.userid}`,
        { role: 'superadmin' },
        { token: w.tokens.rootadmin }
    );
    assert.equal(promoteRes.status, 200);

    const afterPromote = await AnnouncementGroup.findOne({ tenantId: w.tenant._id, type: 'tenant_jamaat' }).lean();
    assert.ok(afterPromote.admins.some((a) => String(a) === String(w.users.alphaMember2._id)));

    const demoteRes = await api.patch(
        `/api/v1/users/update/${w.users.alphaMember2.userid}`,
        { role: 'member' },
        { token: w.tokens.rootadmin }
    );
    assert.equal(demoteRes.status, 200);

    const afterDemote = await AnnouncementGroup.findOne({ tenantId: w.tenant._id, type: 'tenant_jamaat' }).lean();
    assert.ok(!afterDemote.admins.some((a) => String(a) === String(w.users.alphaMember2._id)));
    assert.ok(afterDemote.members.some((m) => String(m) === String(w.users.alphaMember2._id)));

    // 3. Delete user pulls them from every announcement group
    const delRes = await api.del(
        `/api/v1/users/remove/${w.users.freeMember.userid}`,
        { token: w.tokens.rootadmin }
    );
    assert.equal(delRes.status, 200);

    const [afterDelTenant, afterDelGlobal] = await Promise.all([
        AnnouncementGroup.findOne({ tenantId: w.otherTenant._id, type: 'tenant_jamaat' }).lean(),
        AnnouncementGroup.findOne({ type: 'global_jamiat' }).lean(),
    ]);
    assert.ok(!afterDelTenant.members.some((m) => String(m) === freeId));
    assert.ok(!afterDelGlobal.members.some((m) => String(m) === freeId));
});

test('tenant rename, soft-delete, reactivate, and concurrent ensure keep announcement groups consistent without duplicates', async () => {
    await reconcileAllAnnouncementGroups();

    // 1. Concurrent calls produce zero duplicates
    const [g1, g2] = await Promise.all([
        ensureTenantJamaatGroup(w.tenant, { actorId: w.users.rootadmin._id }),
        ensureTenantJamaatGroup(w.tenant, { actorId: w.users.rootadmin._id }),
    ]);
    assert.equal(String(g1._id), String(g2._id));
    assert.equal(await AnnouncementGroup.countDocuments({ type: 'global_jamiat' }), 1);
    assert.equal(await AnnouncementGroup.countDocuments({ tenantId: w.tenant._id, type: 'tenant_jamaat' }), 1);

    // 2. Rename tenant syncs default-named tenant_jamaat group
    const renameRes = await api.put(
        `/api/v1/admin/tenants/${w.tenant._id}`,
        { name: 'Test Jamaat Updated' },
        { token: w.tokens.rootadmin }
    );
    assert.equal(renameRes.status, 200);
    const renamedGroup = await AnnouncementGroup.findOne({ tenantId: w.tenant._id, type: 'tenant_jamaat' }).lean();
    assert.equal(renamedGroup.name, 'Test Jamaat Updated Announcements');

    // 3. Soft-delete removes tenant & its users from global_jamiat; reactivate restores them
    const delTenantRes = await api.del(
        `/api/v1/admin/tenants/${w.otherTenant._id}`,
        { token: w.tokens.rootadmin }
    );
    assert.equal(delTenantRes.status, 200);

    const globalAfterDelete = await AnnouncementGroup.findOne({ type: 'global_jamiat' }).lean();
    assert.ok(!globalAfterDelete.tenants.some((t) => String(t) === String(w.otherTenant._id)));
    assert.ok(!globalAfterDelete.members.some((m) => String(m) === String(w.users.gammaAdmin._id)));

    // Calling suspend + reactivate path requires status suspended/archived; set suspended via DB or test reconcile
    await api.put(
        `/api/v1/admin/tenants/${w.otherTenant._id}`,
        { name: 'Other Jamaat Restored' },
        { token: w.tokens.rootadmin }
    );
    const secondReconcile = await reconcileAllAnnouncementGroups();
    assert.equal(secondReconcile.globalGroup.action, 'unchanged');

    // Also verify suspended + reactivated cycle
    await api.post(
        `/api/v1/admin/tenants/${w.tenant._id}/suspend`,
        { reason: 'Maintenance' },
        { token: w.tokens.rootadmin }
    );
    const reactRes = await api.post(
        `/api/v1/admin/tenants/${w.tenant._id}/reactivate`,
        {},
        { token: w.tokens.rootadmin }
    );
    assert.equal(reactRes.status, 200);
    const globalAfterReact = await AnnouncementGroup.findOne({ type: 'global_jamiat' }).lean();
    assert.ok(globalAfterReact.tenants.some((t) => String(t) === String(w.tenant._id)));
    assert.ok(globalAfterReact.members.some((m) => String(m) === String(w.users.alphaMember1._id)));
});
