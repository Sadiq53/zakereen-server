const mongoose = require('mongoose');
const logger = require('../utils/logger');
require('dotenv').config();

/**
 * Build a valid MongoDB connection URI with the database name inserted
 * BEFORE any `?query` parameters (fixes silent fallback to the `test` DB
 * when MONGODB_CLUSTER includes `/?appName=...`).
 */
function buildMongoUrl(dbNameOverride) {
    if (process.env.MONGODB_URI && !dbNameOverride) {
        return process.env.MONGODB_URI.trim();
    }

    const {
        MONGODB_USERNAME,
        MONGODB_PASSWORD,
        MONGODB_CLUSTER,
        MONGODB_DATABASE,
    } = process.env;

    const dbName = dbNameOverride || MONGODB_DATABASE;
    const rawCluster = (MONGODB_CLUSTER || '').trim();
    let host = rawCluster;
    let query = '';
    const qIdx = rawCluster.indexOf('?');
    if (qIdx !== -1) {
        host = rawCluster.slice(0, qIdx);
        query = rawCluster.slice(qIdx);
    }
    host = host.replace(/\/+$/, '');

    const user = encodeURIComponent(MONGODB_USERNAME || '');
    const pass = encodeURIComponent(MONGODB_PASSWORD || '');

    return `mongodb+srv://${user}:${pass}@${host}/${dbName}${query}`;
}

let connectionPromise = null;

mongoose.connection.on('connected', () => {
    logger.info({ db: mongoose.connection.name }, '✅ Database connected...');
});

mongoose.connection.on('error', (err) => {
    logger.error({ err }, '❌ Database connection error');
});

/**
 * Connect to MongoDB (idempotent: reuses in-flight or open connection).
 */
function connectDB(dbNameOverride) {
    if (mongoose.connection.readyState === 1) {
        return Promise.resolve(mongoose.connection);
    }
    if (!connectionPromise) {
        const uri = buildMongoUrl(dbNameOverride);
        connectionPromise = mongoose
            .connect(uri, {
                maxPoolSize: 20,
                minPoolSize: 2,
                serverSelectionTimeoutMS: 10000,
                socketTimeoutMS: 45000,
            })
            .catch((err) => {
                connectionPromise = null;
                throw err;
            });
    }
    return connectionPromise;
}

// Initiate connection when first required by models (kept compatible with testServer monkey-patch)
connectDB().catch((err) => {
    logger.error({ err }, 'Initial MongoDB connection failed');
});

module.exports = mongoose;
module.exports.connectDB = connectDB;
module.exports.buildMongoUrl = buildMongoUrl;
