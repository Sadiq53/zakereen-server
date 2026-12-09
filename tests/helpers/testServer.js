/**
 * Test bootstrap: builds the Express app on an ephemeral port with a DEDICATED
 * TEST DATABASE so tests never touch the development data.
 *
 * How isolation works:
 *  - config/dataBase.js connects using MONGODB_DATABASE from env. We override it
 *    to `${MONGODB_DATABASE}_test` BEFORE any app module is required, so every
 *    model bound through mongoose uses the test DB.
 *  - Rate limiting is neutralised via a high env-driven ceiling is not available,
 *    so we simply keep each suite well under the global limiter (300 req / 5 min
 *    per IP) by resetting DB state, not re-creating the app.
 *  - BullMQ workers and socket.io ARE initialised (Redis runs locally), so the
 *    full production path is exercised; FCM dispatch fails soft by design.
 */
process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
require('dotenv').config();

// ── Force the dedicated test database BEFORE any model loads ────────────────
// NOTE: We do NOT reuse config/dataBase.js here. That module builds the URL as
// `mongodb+srv://.../${DB}` — but MONGODB_CLUSTER in this project already ends
// with `/?appName=Cluster0`, so the DB name would be appended AFTER the query
// string and Mongo would silently fall back to the default `test` database.
// Instead we assemble a correct SRV URL with the `_test` DB name inserted in
// the proper position (before the `?query`), guaranteeing real isolation.
if (!process.env.MONGODB_DATABASE) {
    throw new Error('MONGODB_DATABASE must be set in .env');
}
const TEST_DB_NAME = process.env.MONGODB_DATABASE.endsWith('_test')
    ? process.env.MONGODB_DATABASE
    : `${process.env.MONGODB_DATABASE}_test`;

/** Build a correct mongodb+srv URL with the test DB name before any query params. */
function buildTestMongoUrl() {
    const { MONGODB_USERNAME: user, MONGODB_PASSWORD: pass, MONGODB_CLUSTER: cluster } = process.env;
    // cluster may look like `host.mongodb.net/?appName=Cluster0` or `host.mongodb.net`
    let host = cluster || '';
    let query = '';
    const qIdx = host.indexOf('?');
    if (qIdx !== -1) {
        query = host.slice(qIdx); // includes leading '?'
        host = host.slice(0, qIdx);
    }
    host = host.replace(/\/+$/, ''); // strip trailing slashes
    return `mongodb+srv://${user}:${pass}@${host}/${TEST_DB_NAME}${query}`;
}

const mongoose = require('mongoose');

// ── Intercept the auto-connect fired by config/dataBase.js ──────────────────
// Every model does `require('../config/dataBase')`, which calls
// mongoose.connect(<bad URL>) AT IMPORT TIME. That runs the moment fixtures.js
// requires a model — before startServer(). We patch connect so ANY call is
// rewritten to the correctly-formed `_test` URL, guaranteeing every model binds
// to the isolated test database no matter who triggers the first connect.
const _realConnect = mongoose.connect.bind(mongoose);
mongoose.connect = function patchedConnect() {
    return _realConnect(buildTestMongoUrl());
};

let server = null;
let baseUrl = null;

/** Wait for the mongoose connection opened by config/dataBase.js. */
async function waitForDb(timeoutMs = 20000) {
    if (mongoose.connection.readyState === 1) return;
    await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('Test DB connect timeout')), timeoutMs);
        mongoose.connection.once('connected', () => { clearTimeout(t); resolve(); });
        mongoose.connection.once('error', (e) => { clearTimeout(t); reject(e); });
    });
}

/**
 * Start the API once for the whole test process. Subsequent calls reuse it.
 * Returns { baseUrl }.
 */
async function startServer() {
    if (server) return { baseUrl };

    // Connect mongoose ourselves to the correctly-formed _test URL. Every model
    // require()d afterwards binds to this connection.
    if (mongoose.connection.readyState === 0) {
        await mongoose.connect(buildTestMongoUrl());
    }
    await waitForDb();

    const express = require('express');
    const app = express();
    app.set('etag', false);
    app.use(express.json({ limit: '5mb' }));
    app.use(express.urlencoded({ extended: true }));
    app.use(require('../../middlewares/requestContext').requestContextMiddleware);
    app.use(require('../../config/allRoutes'));
    const AppError = require('../../utils/AppError');
    app.use((req, res, next) => {
        next(new AppError(`Route not found: ${req.method} ${req.originalUrl}`, 404));
    });
    app.use(require('../../middlewares/errorHandler'));

    await new Promise((resolve) => {
        server = app.listen(0, resolve); // ephemeral port
    });
    const { initializeSocket } = require('../../config/socket');
    initializeSocket(server);

    baseUrl = `http://127.0.0.1:${server.address().port}`;
    return { baseUrl };
}

/** Drop every collection in the TEST database (paranoid double-check on name). */
async function resetDatabase() {
    await waitForDb();
    const dbName = mongoose.connection.name;
    if (!dbName.endsWith('_test')) {
        throw new Error(`REFUSING to reset non-test database '${dbName}'`);
    }
    const collections = await mongoose.connection.db.collections();
    await Promise.all(collections.map((c) => c.deleteMany({})));
}

async function stopServer() {
    // Best-effort graceful shutdown of every long-lived handle. Anything we
    // can't reach (unexported Bull workers, the miqaat repeat queue) is mopped
    // up by `--test-force-exit`, which the npm scripts pass.
    try {
        const { getIO } = require('../../config/socket');
        const io = getIO && getIO();
        if (io) await new Promise((resolve) => io.close(resolve));
    } catch (_) { /* socket may not be initialised */ }

    if (server) {
        await new Promise((resolve) => server.close(resolve));
        server = null;
    }
    try {
        const { closeQueuesAndWorkers } = require('../../jobs/bullQueue');
        await closeQueuesAndWorkers();
    } catch (_) { /* queues may not be loaded */ }
    try {
        const { closeRedisClients } = require('../../config/redis');
        await closeRedisClients();
    } catch (_) { /* ignore */ }
    await mongoose.connection.close();
}

module.exports = { startServer, resetDatabase, stopServer, waitForDb };
