const Kalam = require('../models/kalam');
const { escapeRegex } = require('../utils/regexUtils');

const normalizeString = (str) => {
    if (!str) return '';
    return str.toLowerCase().replace(/[^a-z0-9]/g, '');
};

const getBigrams = (str) => {
    const bigrams = new Set();
    for (let i = 0; i < str.length - 1; i++) {
        bigrams.add(str.substring(i, i + 2));
    }
    return bigrams;
};

const bigramSimilarity = (b1, b2) => {
    if (b1.size === 0 || b2.size === 0) return 0;
    let intersection = 0;
    for (const bg of b1) {
        if (b2.has(bg)) intersection++;
    }
    return intersection / Math.min(b1.size, b2.size);
};

exports.fetchKalams = async (tenantId, searchQuery) => {
    let query = {}; // Cross-tenant: fetch all
    if (searchQuery && String(searchQuery).trim()) {
        query.name = { $regex: new RegExp(escapeRegex(String(searchQuery).trim()), 'i') };
    }
    // Return max 50 kalams for autocomplete
    return await Kalam.find(query).sort({ name: 1 }).limit(50);
};

exports.syncKalams = async (tenantId, items) => {
    if (!items || !Array.isArray(items)) return [];
    
    // 1. Fetch all existing Kalams globally
    const existingKalams = await Kalam.find({}).lean();
    
    // 2. Pre-compute bigrams for all existing Kalams in memory
    const kalamsCache = existingKalams.map(k => ({
        ...k,
        normalizedName: normalizeString(k.name),
        bigrams: getBigrams(normalizeString(k.name))
    }));

    const results = [];
    const pendingInserts = [];
    const seenNewKeys = new Map();

    for (const item of items) {
        if (!item || !item.name || typeof item.name !== 'string') continue;
        const originalName = item.name.trim();
        if (!originalName) continue;
        const itemType = item.type || 'kalam';

        const normalizedInput = normalizeString(originalName);
        const inputBigrams = getBigrams(normalizedInput);

        let matchedKalam = null;

        // Very short strings (1 char) have no bigrams, handle exact match fallback
        if (inputBigrams.size === 0) {
            matchedKalam = kalamsCache.find(k => k.normalizedName === normalizedInput);
        } else {
            let bestSim = 0;
            let bestMatch = null;

            for (const cached of kalamsCache) {
                const sim = bigramSimilarity(inputBigrams, cached.bigrams);
                if (sim > bestSim) {
                    bestSim = sim;
                    bestMatch = cached;
                }
            }

            if (bestSim >= 0.85) {
                matchedKalam = bestMatch;
            }
        }

        if (matchedKalam) {
            results.push(matchedKalam);
        } else if (!seenNewKeys.has(originalName)) {
            const doc = {
                name: originalName,
                type: itemType,
                createdat: new Date(),
                updatedat: new Date(),
            };
            seenNewKeys.set(originalName, doc);
            pendingInserts.push(doc);

            kalamsCache.push({
                name: originalName,
                type: itemType,
                normalizedName: normalizedInput,
                bigrams: inputBigrams,
            });
        }
    }

    if (pendingInserts.length > 0) {
        try {
            const inserted = await Kalam.insertMany(pendingInserts, { ordered: false });
            results.push(...inserted);
        } catch (err) {
            if (err && Array.isArray(err.insertedDocs)) {
                results.push(...err.insertedDocs);
            } else if (err && err.code !== 11000) {
                throw err;
            }
        }
    }

    return results;
};
