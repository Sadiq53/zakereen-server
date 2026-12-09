const fs = require('fs');
const path = require('path');
const admin = require('firebase-admin');
const logger = require('../utils/logger');

/**
 * Resolve Firebase Admin service account credentials from:
 *   1. FIREBASE_SERVICE_ACCOUNT_JSON (raw JSON or base64-encoded JSON)
 *   2. FIREBASE_CREDENTIALS_PATH (explicit file path)
 *   3. Local fallback ../firebase-adminsdk.json (development convenience)
 */
function loadServiceAccount() {
    const rawJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    if (rawJson && rawJson.trim() !== '') {
        const trimmed = rawJson.trim();
        const jsonStr = trimmed.startsWith('{')
            ? trimmed
            : Buffer.from(trimmed, 'base64').toString('utf8');
        return JSON.parse(jsonStr);
    }

    const explicitPath = process.env.FIREBASE_CREDENTIALS_PATH;
    const candidatePath = explicitPath
        ? path.resolve(explicitPath)
        : path.join(__dirname, '..', 'firebase-adminsdk.json');

    if (fs.existsSync(candidatePath)) {
        return JSON.parse(fs.readFileSync(candidatePath, 'utf8'));
    }

    return null;
}

try {
    if (!admin.apps.length) {
        const serviceAccount = loadServiceAccount();
        if (serviceAccount) {
            admin.initializeApp({
                credential: admin.credential.cert(serviceAccount),
            });
            logger.info('Firebase Admin Initialized successfully.');
        } else {
            logger.warn('Firebase Admin credentials not configured; push notifications are disabled.');
        }
    }
} catch (error) {
    logger.error({ err: error }, 'Firebase Admin Initialization Error');
}

module.exports = admin;
