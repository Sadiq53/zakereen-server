const mongoose = require('mongoose');
const logger = require('./logger');

let standaloneWarned = false;

/**
 * Executes `workFn(session)` inside a MongoDB ACID transaction when supported
 * by the topology (replica set / Atlas / mongos), with a graceful non-transactional
 * fallback for standalone local dev instances.
 *
 * IMPORTANT: Never perform non-transactional side effects (Socket.IO emits,
 * Redis cache invalidation, FCM pushes) inside `workFn` — perform them only
 * after `withTransaction` resolves.
 *
 * @template T
 * @param {(session: mongoose.ClientSession | null) => Promise<T>} workFn
 * @returns {Promise<T>}
 */
async function withTransaction(workFn) {
    const session = await mongoose.startSession();
    try {
        let result;
        try {
            await session.withTransaction(async () => {
                result = await workFn(session);
            });
            return result;
        } catch (err) {
            const isUnsupportedTopology =
                err &&
                (err.code === 20 ||
                    /Transaction numbers are only allowed on a replica set/i.test(err.message || ''));

            if (!isUnsupportedTopology) {
                throw err;
            }

            if (!standaloneWarned) {
                standaloneWarned = true;
                logger.warn('MongoDB topology does not support transactions; falling back to sequential execution.');
            }
            return await workFn(null);
        }
    } finally {
        await session.endSession();
    }
}

/**
 * Helper to conditionally attach `{ session }` to Mongoose operations.
 */
function sessionOpts(session) {
    return session ? { session } : {};
}

module.exports = { withTransaction, sessionOpts };
