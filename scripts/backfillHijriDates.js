/**
 * One-time migration: recompute every occasion's stored `hijri_date` from its
 * authoritative `start_at` using the CORRECTED shared Hijri engine (utils/hijri).
 *
 * Why: occasions created before the leap-year-set fix stored Hijri dates using
 * the old (Kuwaiti) variant, which is off by one day for divergence years
 * (e.g. 1447). Display already computes from `start_at`, but the OccasionList
 * Hijri filter and the ScheduleEvent calendar overlay read the STORED field —
 * this brings those into line too. Safe to re-run (idempotent).
 *
 * Run once:  node scripts/backfillHijriDates.js
 */
require('dotenv').config();
require('../config/dataBase'); // opens the mongoose connection
const mongoose = require('mongoose');
const Occasion = require('../models/occassion');
const { gregorianToHijri } = require('../utils/hijri');

async function run() {
    // Wait for the connection opened by config/dataBase.js.
    if (mongoose.connection.readyState !== 1) {
        await new Promise((resolve, reject) => {
            mongoose.connection.once('connected', resolve);
            mongoose.connection.once('error', reject);
        });
    }

    const occasions = await Occasion.find({ start_at: { $ne: null } }, '_id name start_at hijri_date').lean();
    let updated = 0;
    for (const o of occasions) {
        const h = gregorianToHijri(o.start_at);
        if (!h) continue;
        const cur = o.hijri_date || {};
        if (cur.year === h.year && cur.month === h.month && cur.day === h.day) continue;
        await Occasion.updateOne(
            { _id: o._id },
            { $set: { 'hijri_date.year': h.year, 'hijri_date.month': h.month, 'hijri_date.day': h.day } }
        );
        updated++;
        console.log(`  ✓ ${o.name || o._id}: ${cur.day}/${cur.month}/${cur.year} → ${h.day}/${h.month}/${h.year}`);
    }

    console.log(`\nBackfilled hijri_date for ${updated}/${occasions.length} occasions.`);
    await mongoose.connection.close();
    process.exit(0);
}

run().catch((err) => {
    console.error('Backfill failed:', err);
    process.exit(1);
});
