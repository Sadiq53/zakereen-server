/**
 * Idempotent CLI reconciliation & backfill script for Global Jamiat and
 * per-Tenant Jamaat announcement groups.
 *
 * Uses the exact same reconciliation engine as application runtime
 * (`services/announcementSyncService.js`) so DB groups, enrolled Jamaat
 * tenants, admins, members, and partial unique indexes remain consistent.
 *
 * Usage:
 *   node scripts/seedAnnouncements.js                      # dry-run against .env
 *   node scripts/seedAnnouncements.js --env=.env.prod      # dry-run against .env.prod
 *   node scripts/seedAnnouncements.js --env=.env.prod --apply
 */

const path = require('path');
const dotenv = require('dotenv');

function parseArgs(argv) {
    const args = {
        apply: false,
        envFile: '.env',
        noPrune: false,
        normalizeNames: false,
    };
    for (const raw of argv) {
        if (raw === '--apply') args.apply = true;
        else if (raw === '--no-prune') args.noPrune = true;
        else if (raw === '--normalize-names') args.normalizeNames = true;
        else if (raw.startsWith('--env=')) args.envFile = raw.slice('--env='.length);
    }
    return args;
}

async function run() {
    const args = parseArgs(process.argv.slice(2));
    const envPath = path.resolve(__dirname, '..', args.envFile);

    // Load target env BEFORE requiring config/dataBase.js or Mongoose models
    // so connectDB() targets the requested environment (e.g. .env.prod).
    const parsed = dotenv.config({ path: envPath, override: true });
    if (parsed.error) {
        throw new Error(`Failed to load env file at ${envPath}: ${parsed.error.message}`);
    }

    const dbName = (process.env.MONGODB_DATABASE || '').trim();
    if (!dbName) {
        throw new Error('MONGODB_DATABASE is not configured in target env file');
    }

    const mongoose = require('mongoose');
    const { connectDB } = require('../config/dataBase');
    await connectDB(dbName);

    try {
        const { reconcileAllAnnouncementGroups } = require('../services/announcementSyncService');
        const AnnouncementGroup = require('../models/announcementGroup');
        const Tenant = require('../models/tenant');

        console.log(
            `Mode: ${args.apply ? 'APPLY' : 'DRY-RUN'} | env="${args.envFile}" | db="${mongoose.connection.name}"`
        );

        const report = await reconcileAllAnnouncementGroups({
            dryRun: !args.apply,
            pruneStale: !args.noPrune,
            normalizeDefaultNames: args.normalizeNames,
        });

        console.log('Reconciliation report:', JSON.stringify(report, null, 2));

        if (args.apply) {
            const groups = await AnnouncementGroup.find(
                { type: { $in: ['global_jamiat', 'tenant_jamaat'] } },
                'name type tenantId tenants members admins allowedSenders isReadOnly'
            ).lean();

            console.log(
                'Final announcement groups summary:',
                JSON.stringify(
                    groups.map((g) => ({
                        _id: String(g._id),
                        name: g.name,
                        type: g.type,
                        tenantId: g.tenantId ? String(g.tenantId) : null,
                        tenantsCount: Array.isArray(g.tenants) ? g.tenants.length : 0,
                        membersCount: Array.isArray(g.members) ? g.members.length : 0,
                        adminsCount: Array.isArray(g.admins) ? g.admins.length : 0,
                        allowedSendersCount: Array.isArray(g.allowedSenders) ? g.allowedSenders.length : 0,
                        isReadOnly: g.isReadOnly,
                    })),
                    null,
                    2
                )
            );

            if ((parsed.parsed?.REDIS_URL || parsed.parsed?.REDIS_HOST) && (process.env.REDIS_URL || process.env.REDIS_HOST)) {
                const cacheService = require('../services/cacheService');
                const tenants = await Tenant.find({}, '_id').lean();
                await cacheService.invalidateGlobal();
                for (const t of tenants) {
                    await cacheService.invalidateTenant(String(t._id));
                }
                console.log(`Invalidated Redis global cache + ${tenants.length} tenant caches.`);
            }
        }
    } finally {
        if (mongoose.connection.readyState !== 0) {
            await mongoose.connection.close();
        }
        try {
            const { closeRedisClients } = require('../config/redis');
            await closeRedisClients();
        } catch {
            // Ignore if redis was never initialized
        }
    }
}

run().catch((err) => {
    console.error('Seed failed:', err);
    process.exit(1);
});
