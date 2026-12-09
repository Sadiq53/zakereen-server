/**
 * API tests — /api/v1/announcements
 * Covers: group visibility (custom membership), custom group creation (super/root
 * only), messaging (post/edit/delete/delete-for-me), reactions, polls, pin/unpin,
 * media presign validation.
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, resetDatabase, stopServer } = require('../helpers/testServer');
const { makeClient } = require('../helpers/apiClient');
const { seedWorld } = require('../helpers/fixtures');

let api, w, groupId;

before(async () => { api = makeClient((await startServer()).baseUrl); });
after(async () => { await stopServer(); });

beforeEach(async () => {
    await resetDatabase();
    w = await seedWorld();
    const created = await api.post('/api/v1/announcements/groups', {
        name: 'Test Channel',
        description: 'Fixture channel',
        members: [String(w.users.alphaMember1._id)],
    }, { token: w.tokens.superadmin });
    assert.equal(created.status, 201);
    groupId = created.body.group._id;
});

test('create group: member forbidden (only super/root admins)', async () => {
    const res = await api.post('/api/v1/announcements/groups', { name: 'Nope' }, { token: w.tokens.alphaMember1 });
    assert.equal(res.status, 403);
});

test('group visibility: member of custom group sees it; outsider does not', async () => {
    const memberView = await api.get('/api/v1/announcements/groups', { token: w.tokens.alphaMember1 });
    assert.equal(memberView.status, 200);
    assert.ok(memberView.body.groups.some((g) => g._id === groupId));

    const outsiderView = await api.get('/api/v1/announcements/groups', { token: w.tokens.betaMember1 });
    assert.equal(outsiderView.status, 200);
    assert.ok(!outsiderView.body.groups.some((g) => g._id === groupId));
});

test('messages: admin posts; member reads; outsider blocked; empty message 400', async () => {
    const posted = await api.post(`/api/v1/announcements/groups/${groupId}/messages`, {
        content: 'Salam everyone',
    }, { token: w.tokens.superadmin });
    assert.equal(posted.status, 201);
    assert.equal(posted.body.message.content, 'Salam everyone');

    const read = await api.get(`/api/v1/announcements/groups/${groupId}/messages`, { token: w.tokens.alphaMember1 });
    assert.equal(read.status, 200);
    assert.equal(read.body.messages.length, 1);

    const outsider = await api.get(`/api/v1/announcements/groups/${groupId}/messages`, { token: w.tokens.betaMember1 });
    assert.equal(outsider.status, 403);

    const empty = await api.post(`/api/v1/announcements/groups/${groupId}/messages`, {}, { token: w.tokens.superadmin });
    assert.equal(empty.status, 400, 'message needs content, media, or poll');
});

test('read-only broadcast: plain member cannot post; reactions still allowed', async () => {
    const memberPost = await api.post(`/api/v1/announcements/groups/${groupId}/messages`, {
        content: 'member post',
    }, { token: w.tokens.alphaMember1 });
    assert.equal(memberPost.status, 403, 'custom groups default to read-only broadcast');

    const posted = await api.post(`/api/v1/announcements/groups/${groupId}/messages`, {
        content: 'react to me',
    }, { token: w.tokens.superadmin });
    const msgId = posted.body.message._id;

    const react = await api.post(`/api/v1/announcements/groups/${groupId}/messages/${msgId}/reactions`, {
        emoji: '👍',
    }, { token: w.tokens.alphaMember1 });
    assert.equal(react.status, 200);

    const noEmoji = await api.post(`/api/v1/announcements/groups/${groupId}/messages/${msgId}/reactions`, {}, { token: w.tokens.alphaMember1 });
    assert.equal(noEmoji.status, 400);
});

test('polls: post a poll and vote on it', async () => {
    const posted = await api.post(`/api/v1/announcements/groups/${groupId}/messages`, {
        poll: {
            question: 'Which night suits everyone?',
            options: [{ id: 'opt1', text: 'Thursday' }, { id: 'opt2', text: 'Friday' }],
            multipleAnswers: false,
        },
    }, { token: w.tokens.superadmin });
    assert.equal(posted.status, 201);
    const msgId = posted.body.message._id;

    const vote = await api.post(`/api/v1/announcements/groups/${groupId}/messages/${msgId}/poll/vote`, {
        optionIds: ['opt1'],
    }, { token: w.tokens.alphaMember1 });
    assert.equal(vote.status, 200);
    const voted = vote.body.poll.options.find((o) => o.id === 'opt1');
    assert.ok(JSON.stringify(voted).includes(String(w.users.alphaMember1._id)) || voted.votes || voted.voters, 'vote recorded');

    const badVote = await api.post(`/api/v1/announcements/groups/${groupId}/messages/${msgId}/poll/vote`, {
        optionIds: 'not-an-array',
    }, { token: w.tokens.alphaMember1 });
    assert.equal(badVote.status, 400);
});

test('edit + delete-for-me + delete-for-everyone', async () => {
    const posted = await api.post(`/api/v1/announcements/groups/${groupId}/messages`, {
        content: 'original text',
    }, { token: w.tokens.superadmin });
    const msgId = posted.body.message._id;

    const edit = await api.put(`/api/v1/announcements/groups/${groupId}/messages/${msgId}`, {
        content: 'edited text',
    }, { token: w.tokens.superadmin });
    assert.equal(edit.status, 200);

    const hideForMe = await api.post(`/api/v1/announcements/groups/${groupId}/messages/${msgId}/delete-for-me`, {}, { token: w.tokens.alphaMember1 });
    assert.equal(hideForMe.status, 200);

    const del = await api.del(`/api/v1/announcements/groups/${groupId}/messages/${msgId}`, { token: w.tokens.superadmin });
    assert.equal(del.status, 200);
});

test('pin + unpin a message; group details expose the pin', async () => {
    const posted = await api.post(`/api/v1/announcements/groups/${groupId}/messages`, {
        content: 'important notice',
    }, { token: w.tokens.superadmin });
    const msgId = posted.body.message._id;

    const pin = await api.post(`/api/v1/announcements/groups/${groupId}/messages/${msgId}/pin`, {
        durationHours: 24,
    }, { token: w.tokens.superadmin });
    assert.equal(pin.status, 200);

    const details = await api.get(`/api/v1/announcements/groups/${groupId}`, { token: w.tokens.superadmin });
    assert.equal(details.status, 200);
    assert.ok(JSON.stringify(details.body.group.pinnedMessage).includes(String(msgId)));

    const unpin = await api.post(`/api/v1/announcements/groups/${groupId}/unpin`, {}, { token: w.tokens.superadmin });
    assert.equal(unpin.status, 200);
});

test('presigned-url: validation rejects missing fileName/mimeType', async () => {
    const res = await api.post('/api/v1/announcements/presigned-url', {}, { token: w.tokens.superadmin });
    assert.equal(res.status, 400);
});

test('all announcement routes require authentication', async () => {
    const res = await api.get('/api/v1/announcements/groups');
    assert.equal(res.status, 401);
});
