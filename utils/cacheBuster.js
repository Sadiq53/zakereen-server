const mongoose = require('mongoose');
const cacheService = require('../services/cacheService');
const logger = require('./logger');

// Fields whose isolated updates should NOT bust analytics/stats caches
const NON_ANALYTIC_FIELDS = new Set([
    'fcmTokens',
    'updatedat',
    'updatedAt',
    'notifiedStarted',
    'notifiedReminder',
]);

function isNonAnalyticUpdate(update) {
    if (!update || typeof update !== 'object') return false;
    const touched = new Set();
    for (const [k, v] of Object.entries(update)) {
        if (k.startsWith('$')) {
            if (v && typeof v === 'object') {
                Object.keys(v).forEach((field) => touched.add(field));
            }
        } else {
            touched.add(k);
        }
    }
    if (touched.size === 0) return false;
    for (const field of touched) {
        if (!NON_ANALYTIC_FIELDS.has(field)) return false;
    }
    return true;
}

/**
 * Mongoose Plugin to automatically invalidate versioned Redis caches when
 * analytic-relevant data mutates. Non-blocking fire-and-forget invalidation
 * avoids adding Redis round-trip latency to write queries.
 */
module.exports = function cacheBusterPlugin(schema) {
    const bustForDocs = (doc) => {
        if (!doc) return;
        const docs = Array.isArray(doc) ? doc : [doc];
        const tenantIds = new Set();
        for (const d of docs) {
            if (d && d.tenantId) {
                tenantIds.add(d.tenantId.toString());
            }
        }
        Promise.all([
            ...Array.from(tenantIds).map((tid) => cacheService.invalidateTenant(tid)),
            cacheService.invalidateGlobal(),
        ]).catch((error) => {
            logger.error('[CacheBuster] Error busting cache via document:', error);
        });
    };

    const handleDocQueryBust = function (doc) {
        const update = typeof this.getUpdate === 'function' ? this.getUpdate() : null;
        if (isNonAnalyticUpdate(update)) return;
        bustForDocs(doc);
    };

    // Document Middleware
    schema.post('save', bustForDocs);
    schema.post('remove', bustForDocs);
    schema.post('insertMany', bustForDocs);

    // Query Middleware returning modified doc
    schema.post('findOneAndUpdate', handleDocQueryBust);
    schema.post('findOneAndDelete', bustForDocs);
    schema.post('findOneAndReplace', handleDocQueryBust);

    // Query Middleware without doc access
    const handleQueryBust = function () {
        const update = typeof this.getUpdate === 'function' ? this.getUpdate() : null;
        if (isNonAnalyticUpdate(update)) return;

        const filter = typeof this.getFilter === 'function' ? this.getFilter() : null;
        const promises = [cacheService.invalidateGlobal()];
        if (filter && filter.tenantId && (typeof filter.tenantId === 'string' || filter.tenantId instanceof mongoose.Types.ObjectId)) {
            promises.push(cacheService.invalidateTenant(filter.tenantId.toString()));
        }
        Promise.all(promises).catch((error) => {
            logger.error('[CacheBuster] Error busting cache via query:', error);
        });
    };

    schema.post('updateOne', handleQueryBust);
    schema.post('updateMany', handleQueryBust);
    schema.post('deleteOne', handleQueryBust);
    schema.post('deleteMany', handleQueryBust);
};
