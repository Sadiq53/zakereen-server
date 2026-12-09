/**
 * One-time migration: populate `user.groupId` (new source of truth for a user's
 * party) from the legacy `belongsto` NAME, and heal any drift.
 *
 * Strategy per user:
 *   1. If belongsto set → resolve (tenantId, name) → group; set groupId.
 *      If no group matches the name → ORPHAN (pre-existing drift; reported).
 *   2. Also reconcile from the other direction: any user listed in a
 *      group.members[] but with empty/mismatched groupId gets healed from the
 *      group doc (groupId + belongsto), so both representations agree.
 *
 * Idempotent and safe to re-run. Read-only reporting for orphans (no destructive
 * change — an admin decides how to fix a name that matches no group).
 *
 * Run once:  node scripts/backfillGroupIds.js
 */
require('dotenv').config();
require('../config/dataBase');
const mongoose = require('mongoose');
const User = require('../models/users');
const Group = require('../models/group');

async function run() {
    if (mongoose.connection.readyState !== 1) {
        await new Promise((resolve, reject) => {
            mongoose.connection.once('connected', resolve);
            mongoose.connection.once('error', reject);
        });
    }

    // Build a (tenantId_lowerName) → group map for fast, case-insensitive lookup.
    const groups = await Group.find({}, '_id name tenantId members').lean();
    const byKey = new Map();
    for (const g of groups) {
        byKey.set(`${String(g.tenantId)}_${(g.name || '').toLowerCase()}`, g);
    }

    let setFromName = 0;
    let alreadyOk = 0;
    const orphans = [];

    // Pass 1: name → groupId.
    const users = await User.find({}, '_id fullname userid belongsto groupId tenantId').lean();
    for (const u of users) {
        if (!u.belongsto) continue;
        const g = byKey.get(`${String(u.tenantId)}_${u.belongsto.toLowerCase()}`);
        if (!g) {
            orphans.push({ userid: u.userid, fullname: u.fullname, belongsto: u.belongsto });
            continue;
        }
        if (String(u.groupId || '') === String(g._id)) { alreadyOk++; continue; }
        await User.updateOne({ _id: u._id }, { $set: { groupId: g._id } });
        setFromName++;
    }

    // Pass 2: heal from group.members[] (fixes users whose belongsto was empty or
    // wrong but who are genuinely listed as members of a group).
    let healedFromMembers = 0;
    for (const g of groups) {
        for (const memberId of g.members || []) {
            const res = await User.updateOne(
                { _id: memberId, $or: [{ groupId: { $ne: g._id } }, { belongsto: { $ne: g.name } }] },
                { $set: { groupId: g._id, belongsto: g.name } }
            );
            if (res.modifiedCount) healedFromMembers++;
        }
    }

    console.log(`\n── groupId backfill complete ──`);
    console.log(`  set groupId from belongsto name : ${setFromName}`);
    console.log(`  already correct                 : ${alreadyOk}`);
    console.log(`  healed from group.members[]     : ${healedFromMembers}`);
    console.log(`  ORPHANS (belongsto with no matching group): ${orphans.length}`);
    orphans.forEach((o) => console.log(`     ⚠ ${o.userid} (${o.fullname}) → belongsto="${o.belongsto}"`));
    if (orphans.length) {
        console.log(`\n  Orphans were NOT modified. Fix each user's party via the app,`);
        console.log(`  or create the missing group, then re-run this script.`);
    }

    await mongoose.connection.close();
    process.exit(0);
}

run().catch((err) => {
    console.error('Backfill failed:', err);
    process.exit(1);
});
