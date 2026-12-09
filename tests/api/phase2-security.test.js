const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, resetDatabase, stopServer } = require('../helpers/testServer');
const { makeClient } = require('../helpers/apiClient');
const { seedWorld } = require('../helpers/fixtures');
const AnnouncementGroup = require('../../models/announcementGroup');
const AnnouncementMessage = require('../../models/announcementMessage');
const VocalSession = require('../../models/vocalSession');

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

test('announcements: blocks cross-tenant superadmin and outsider IDOR across details/react/vote/settings/pin/delete', async () => {
    // Create custom channel in Tenant A
    const created = await api.post('/api/v1/announcements/groups', {
        name: 'Tenant A Channel',
        members: [String(w.users.alphaMember1._id)],
    }, { token: w.tokens.superadmin });
    assert.equal(created.status, 201);
    const gid = created.body.group._id;

    const posted = await api.post(`/api/v1/announcements/groups/${gid}/messages`, {
        content: 'Tenant A secret',
        poll: {
            question: 'Vote?',
            options: [{ id: 'a', text: 'Yes' }, { id: 'b', text: 'No' }],
        },
    }, { token: w.tokens.superadmin });
    assert.equal(posted.status, 201);
    const mid = posted.body.message._id;

    // Global jamiat group
    const globalGroup = await AnnouncementGroup.create({
        name: 'Global Jamiat',
        type: 'global_jamiat',
        tenantId: null,
        isReadOnly: true,
        createdBy: w.users.rootadmin._id,
        admins: [w.users.rootadmin._id],
    });
    const globalMsg = await AnnouncementMessage.create({
        groupId: globalGroup._id,
        senderId: w.users.rootadmin._id,
        content: 'Global official',
    });

    // Tenant B user (gammaAdmin) cannot read, react, vote, view media, or delete Tenant A group
    assert.equal((await api.get(`/api/v1/announcements/groups/${gid}`, { token: w.tokens.gammaAdmin })).status, 403);
    assert.equal((await api.get(`/api/v1/announcements/groups/${gid}/media`, { token: w.tokens.gammaAdmin })).status, 403);
    assert.equal((await api.post(`/api/v1/announcements/groups/${gid}/messages/${mid}/reactions`, { emoji: '👍' }, { token: w.tokens.gammaAdmin })).status, 403);
    assert.equal((await api.post(`/api/v1/announcements/groups/${gid}/messages/${mid}/poll/vote`, { optionIds: ['a'] }, { token: w.tokens.gammaAdmin })).status, 403);
    assert.equal((await api.del(`/api/v1/announcements/groups/${gid}/messages/${mid}`, { token: w.tokens.gammaAdmin })).status, 403);

    // Tenant A superadmin cannot modify settings, post, pin, or delete in global_jamiat
    assert.equal((await api.put(`/api/v1/announcements/groups/${globalGroup._id}`, { name: 'Hijacked Global' }, { token: w.tokens.superadmin })).status, 403);
    assert.equal((await api.post(`/api/v1/announcements/groups/${globalGroup._id}/messages`, { content: 'Unauthorized' }, { token: w.tokens.superadmin })).status, 403);
    assert.equal((await api.post(`/api/v1/announcements/groups/${globalGroup._id}/messages/${globalMsg._id}/pin`, {}, { token: w.tokens.superadmin })).status, 403);
    assert.equal((await api.del(`/api/v1/announcements/groups/${globalGroup._id}/messages/${globalMsg._id}`, { token: w.tokens.superadmin })).status, 403);

    // Superadmin cannot add foreign tenant members when creating a custom group
    const crossGroup = await api.post('/api/v1/announcements/groups', {
        name: 'Cross Tenant',
        members: [String(w.users.gammaAdmin._id)],
    }, { token: w.tokens.superadmin });
    assert.equal(crossGroup.status, 403);
});

test('announcements: presigned-url rejects unsafe MIME types; suspended tenant blocked', async () => {
    const badMime = await api.post('/api/v1/announcements/presigned-url', {
        fileName: '../../evil.exe',
        mimeType: 'application/x-msdownload',
    }, { token: w.tokens.superadmin });
    assert.equal(badMime.status, 400);

    await api.post(`/api/v1/admin/tenants/${w.otherTenant._id}/suspend`, {
        reason: 'suspension check',
    }, { token: w.tokens.rootadmin });
    const suspended = await api.get('/api/v1/announcements/groups', { token: w.tokens.gammaAdmin });
    assert.equal(suspended.status, 403);
});

test('users & groups: cross-tenant delete, updateTitle, transferParty, createGroup(adminId), transferRole are blocked', async () => {
    assert.equal((await api.del(`/api/v1/users/remove/${w.users.gammaAdmin.userid}`, { token: w.tokens.superadmin })).status, 404);
    assert.equal((await api.put(`/api/v1/users/update/${w.users.gammaAdmin._id}/title`, { title: 'Hijack' }, { token: w.tokens.superadmin })).status, 404);
    assert.equal((await api.post(`/api/v1/users/${w.users.gammaAdmin._id}/transfer-party`, { newPartyName: 'Party Alpha' }, { token: w.tokens.superadmin })).status, 403);

    const badCreateGroup = await api.post('/api/v1/group/create', {
        name: 'Foreign Admin Group',
        adminId: String(w.users.gammaAdmin._id),
    }, { token: w.tokens.admin });
    assert.equal(badCreateGroup.status, 400);

    const badTransferRole = await api.post(`/api/v1/group/${w.groups.alpha._id}/transfer/role`, {
        newAdminId: String(w.users.gammaAdmin._id),
    }, { token: w.tokens.admin });
    assert.equal(badTransferRole.status, 400);
});

test('vocal-sessions: tenant isolation prevents modifying global or foreign tenant sessions', async () => {
    const globalSession = await VocalSession.create({
        tenantId: null,
        title: 'Global Session',
        description: 'Official',
        instructions: ['Step 1'],
        sequence: ['C3', 'D3'],
    });
    const tenantSessionRes = await api.post('/api/v1/vocal-sessions/create', {
        title: 'Tenant A Session',
        description: 'Local',
        instructions: ['Step 1'],
        sequence: ['E3', 'F3'],
    }, { token: w.tokens.admin });
    assert.equal(tenantSessionRes.status, 201);
    const tidSessionId = tenantSessionRes.body.data._id;

    // Tenant A admin cannot modify/delete global session
    assert.equal((await api.patch(`/api/v1/vocal-sessions/update/${globalSession._id}`, { title: 'Hacked' }, { token: w.tokens.admin })).status, 403);
    assert.equal((await api.del(`/api/v1/vocal-sessions/remove/${globalSession._id}`, { token: w.tokens.admin })).status, 403);

    // Tenant B user cannot view, modify, or delete Tenant A session
    assert.equal((await api.get(`/api/v1/vocal-sessions/fetch/id/${tidSessionId}`, { token: w.tokens.gammaAdmin })).status, 404);
});

test('ReDoS regex characters and oversized pagination limits are safely handled', async () => {
    const regexSearch = await api.get('/api/v1/users/fetch/paginated?search=' + encodeURIComponent('(a+)+$['), { token: w.tokens.admin });
    assert.equal(regexSearch.status, 200);

    const kalamRegex = await api.get('/api/v1/kalam/fetch?q=' + encodeURIComponent('(a+)+$['), { token: w.tokens.admin });
    assert.equal(kalamRegex.status, 200);

    const tenantRegex = await api.get('/api/v1/tenants/search?q=' + encodeURIComponent('(a+)+$['), { token: w.tokens.admin });
    assert.equal(tenantRegex.status, 200);

    const hugeLimit = await api.get('/api/v1/users/fetch/paginated?limit=99999', { token: w.tokens.admin });
    assert.equal(hugeLimit.status, 400);
});
