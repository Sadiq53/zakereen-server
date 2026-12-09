const { startServer, resetDatabase, stopServer } = require('./helpers/testServer');
const { makeClient } = require('./helpers/apiClient');
const { seedWorld } = require('./helpers/fixtures');

(async () => {
    const { baseUrl } = await startServer();
    const api = makeClient(baseUrl);
    await resetDatabase();
    const w = await seedWorld();

    // Intercept socket emissions server-side (no client dep needed)
    const { getIO } = require('../config/socket');
    const io = getIO();
    const emitted = [];
    const origTo = io.to.bind(io);
    io.to = (room) => ({ emit: (ev, payload) => emitted.push({ room, ev, payload }) });

    const res = await api.post(`/api/v1/group/${w.groups.alpha._id}/transfer/role`, {
        newAdminId: String(w.users.alphaMember1._id),
    }, { token: w.tokens.alphaAdmin });

    console.log('HTTP status:', res.status);
    console.log('HTTP body keys:', Object.keys(res.body));
    console.log('HTTP members:', JSON.stringify(res.body.members));
    console.log('HTTP admin:', res.body.admin);

    for (const e of emitted) {
        if (e.ev === 'group:updated') console.log('EMIT group:updated members:', JSON.stringify(e.payload.group.members), 'admin:', e.payload.group.admin);
        if (e.ev === 'user:updated') console.log('EMIT user:updated:', e.payload.user.userid, 'role:', e.payload.user.role);
    }
    io.to = origTo;
    await stopServer();
    process.exit(0);
})();
