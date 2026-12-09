/**
 * Idempotent, non-destructive migration script that copies Zakereen's 11 model
 * collections from MongoDB's legacy `test` database into the configured
 * `MONGODB_DATABASE` (e.g., `wearezakereen`).
 *
 * Usage:
 *   node scripts/migrateTestToDatabase.js                     # dry-run against .env
 *   node scripts/migrateTestToDatabase.js --apply             # execute against .env
 *   node scripts/migrateTestToDatabase.js --env=.env.prod     # dry-run against .env.prod
 */

const path = require('path');
const dotenv = require('dotenv');
const { MongoClient } = require('mongodb');

const ZAKEREEN_COLLECTIONS = [
    'tenants',
    'users',
    'groups',
    'occasions',
    'attendance',
    'kalams',
    'saved_locations',
    'announcementgroups',
    'announcementmessages',
    'vocalsessions',
    'auditlogs',
];

const BATCH_SIZE = 500;

function parseArgs(argv) {
    const args = { apply: false, envFile: '.env', sourceDb: 'test' };
    for (const raw of argv) {
        if (raw === '--apply') args.apply = true;
        else if (raw.startsWith('--env=')) args.envFile = raw.slice('--env='.length);
        else if (raw.startsWith('--source=')) args.sourceDb = raw.slice('--source='.length);
    }
    return args;
}

function buildClusterRootUri() {
    const { MONGODB_USERNAME, MONGODB_PASSWORD, MONGODB_CLUSTER } = process.env;
    const rawCluster = (MONGODB_CLUSTER || '').trim();
    if (!rawCluster) {
        throw new Error('MONGODB_CLUSTER is not configured');
    }
    const qIdx = rawCluster.indexOf('?');
    const host = (qIdx !== -1 ? rawCluster.slice(0, qIdx) : rawCluster).replace(/\/+$/, '');
    const query = qIdx !== -1 ? rawCluster.slice(qIdx) : '';
    const user = encodeURIComponent(MONGODB_USERNAME || '');
    const pass = encodeURIComponent(MONGODB_PASSWORD || '');
    return `mongodb+srv://${user}:${pass}@${host}/${query}`;
}

async function resolveUserIdCollisions({ sourceDb, targetDb, apply }) {
    const srcUsers = await sourceDb.collection('users').find({}).toArray();
    const tgtCol = targetDb.collection('users');
    const tgtTenantsCount = await targetDb.collection('tenants').countDocuments();
    const tgtOccasionsCount = await targetDb.collection('occasions').countDocuments();
    const isTargetFreshSeeded = tgtTenantsCount === 0 && tgtOccasionsCount === 0;

    const skipIds = new Set();
    for (const srcDoc of srcUsers) {
        if (!srcDoc.userid) continue;
        const clash = await tgtCol.findOne({
            userid: srcDoc.userid,
            _id: { $ne: srcDoc._id },
        });
        if (!clash) continue;

        const looksLikeAutoSeededPlaceholder =
            clash.role === 'rootadmin' &&
            !clash.tenantId &&
            (isTargetFreshSeeded || clash.mustChangePassword === true);

        if (looksLikeAutoSeededPlaceholder) {
            console.log(
                `[users] Auto-seeded placeholder _id=${clash._id} for userid=${clash.userid} will be replaced by source _id=${srcDoc._id}`
            );
            if (apply) {
                await tgtCol.deleteOne({ _id: clash._id });
            }
        } else {
            console.warn(
                `[users] Skipping source _id=${srcDoc._id} (userid=${srcDoc.userid}): target already has distinct _id=${clash._id}`
            );
            skipIds.add(String(srcDoc._id));
        }
    }
    return skipIds;
}

async function upsertInBatches(col, docs) {
    let upserted = 0;
    let modified = 0;
    for (let i = 0; i < docs.length; i += BATCH_SIZE) {
        const chunk = docs.slice(i, i + BATCH_SIZE);
        const ops = chunk.map((doc) => ({
            replaceOne: {
                filter: { _id: doc._id },
                replacement: doc,
                upsert: true,
            },
        }));
        const res = await col.bulkWrite(ops, { ordered: false });
        upserted += res.upsertedCount || 0;
        modified += res.modifiedCount || 0;
    }
    return { upserted, modified };
}

async function invalidateCachesForTenants(tenantIds) {
    if (!process.env.REDIS_URL && !process.env.REDIS_HOST) return;
    const cacheService = require('../services/cacheService');
    const { closeRedisClients } = require('../config/redis');
    try {
        await cacheService.invalidateGlobal();
        for (const tid of tenantIds) {
            await cacheService.invalidateTenant(String(tid));
        }
        console.log(`Invalidated global cache + ${tenantIds.length} tenant cache versions`);
    } finally {
        await closeRedisClients();
    }
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    const envPath = path.resolve(__dirname, '..', args.envFile);
    dotenv.config({ path: envPath, override: true });

    const targetDbName = (process.env.MONGODB_DATABASE || '').trim();
    if (!targetDbName || targetDbName === args.sourceDb || targetDbName.endsWith('_test')) {
        throw new Error(`Refusing unsafe target database: "${targetDbName}" (source="${args.sourceDb}")`);
    }

    const client = new MongoClient(buildClusterRootUri());
    await client.connect();

    try {
        const sourceDb = client.db(args.sourceDb);
        const targetDb = client.db(targetDbName);
        console.log(`Mode: ${args.apply ? 'APPLY' : 'DRY-RUN'} | source="${args.sourceDb}" -> target="${targetDbName}"`);

        const skipUserIds = await resolveUserIdCollisions({
            sourceDb,
            targetDb,
            apply: args.apply,
        });

        for (const name of ZAKEREEN_COLLECTIONS) {
            let docs = await sourceDb.collection(name).find({}).toArray();
            if (name === 'users' && skipUserIds.size > 0) {
                docs = docs.filter((d) => !skipUserIds.has(String(d._id)));
            }
            const beforeCount = await targetDb.collection(name).countDocuments();

            if (!docs.length) {
                console.log(`[${name}] source=0 target=${beforeCount} -> nothing to copy`);
                continue;
            }

            if (args.apply) {
                const { upserted, modified } = await upsertInBatches(targetDb.collection(name), docs);
                const afterCount = await targetDb.collection(name).countDocuments();
                console.log(
                    `[${name}] source=${docs.length} targetBefore=${beforeCount} upserted=${upserted} modified=${modified} targetAfter=${afterCount}`
                );
            } else {
                console.log(`[${name}] source=${docs.length} targetCurrent=${beforeCount} (dry-run)`);
            }
        }

        if (args.apply) {
            const tenantDocs = await targetDb.collection('tenants').find({}).project({ _id: 1 }).toArray();
            await invalidateCachesForTenants(tenantDocs.map((t) => t._id));
        }
    } finally {
        await client.close();
    }
}

main().catch((err) => {
    console.error('Migration failed:', err);
    process.exit(1);
});
