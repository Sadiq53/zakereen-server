const occasionClient = require('../models/occassion');
const Kalam = require('../models/kalam');
const Tenant = require('../models/tenant');
const mongoose = require('mongoose');
const { invalidateTenantStats } = require('./tenantService');
const { tenantQuery, tenantMatch } = require('../utils/tenantScope');
const { withTransaction, sessionOpts } = require('../utils/withTransaction');
const {
    DEFAULT_TIMEZONE,
    resolveOccasionTimestamps,
    getDayRangeInTimezone,
    getMonthRangeInTimezone,
    getYearRangeInTimezone,
} = require('../utils/timezone');

async function getTenantTimezone(tenantId) {
    if (!tenantId) return DEFAULT_TIMEZONE;
    const tenant = await Tenant.findById(tenantId).select('settings.timezone').lean();
    return tenant?.settings?.timezone || DEFAULT_TIMEZONE;
}

async function upsertEventKalams(events) {
    if (!Array.isArray(events) || events.length === 0) return;
    const now = new Date();
    const ops = [];
    const seen = new Set();
    for (const ev of events) {
        if (!ev || !ev.name) continue;
        const trimmedName = String(ev.name).trim();
        if (!trimmedName || seen.has(trimmedName)) continue;
        seen.add(trimmedName);
        ops.push({
            updateOne: {
                filter: { name: trimmedName },
                update: {
                    $setOnInsert: {
                        name: trimmedName,
                        type: ev.type || 'salam',
                        createdat: now,
                        updatedat: now,
                    },
                },
                upsert: true,
            },
        });
    }
    if (ops.length > 0) {
        await Kalam.bulkWrite(ops, { ordered: false }).catch(() => { /* ignore parallel upsert races */ });
    }
}

// ─── Islamic Calendar — single shared engine (utils/hijri.js) ────────
const MS_PER_DAY = 86400000;
const { gregorianToHijri } = require('../utils/hijri');

// Returns { year, month(0-indexed), day } for occasion.hijri_date (or null).
// Uses the app's canonical Bohra tabular calendar so mobile & server agree.
function getIslamicDate(gregDate) {
    const h = gregorianToHijri(gregDate);
    return h ? { year: h.year, month: h.month, day: h.day } : null;
}
// ─── End Islamic Calendar ────────────────────────────────────────────
const attendanceClient = require('../models/attendance');
const userClient = require('../models/users');
const groupClient = require('../models/group');
const { emitOccasionCreated, emitOccasionUpdated, emitOccasionDeleted, emitAttendanceUpdated } = require('../utils/socketEmit');
const { isAtLeast } = require('../middlewares/validateUtils');
const sharp = require('sharp');
const { uploadToS3 } = require('../utils/s3Upload');
const { dispatchNotification } = require('../utils/fcmUtils');
const AppError = require('../utils/AppError');
const { scheduleOccasionJobs, rescheduleOccasionJobs, cancelOccasionJobs } = require('../jobs/bullQueue');
const { getDistanceInMeters, validateLocationSample, evaluateGeofence } = require('../utils/geoUtils');
const presenceService = require('./presenceService');
const logger = require('../utils/logger');

async function markAttendance(tenantId, userId, occasionId, status) {
    const occasion = await occasionClient.findOne({ _id: occasionId, tenantId });
    
    const hasStartedByTime = occasion && occasion.start_at && new Date(occasion.start_at) <= new Date();
    if (!occasion || (occasion.status !== 'started' && !hasStartedByTime)) {
        throw new AppError('Event not active', 400);
    }

    const now = new Date();

    const attendance = await attendanceClient.findOneAndUpdate(
        { tenantId, user: userId, occasion: occasionId },
        { checkedInAt: now, status, updatedAt: now },
        { upsert: true, new: true }
    );
    return attendance;
}

/**
 * Shared helper: Merge attendance changes into the occasion.attendees array.
 * Adds present users and removes non-present users.
 * @param {Array} currentAttendees - The existing occasion.attendees array
 * @param {Array} attendanceUpdates - Array of { userId, status } objects
 * @returns {Array} Updated attendees array
 */
function _mergeAttendees(currentAttendees, attendanceUpdates) {
    let attendees = Array.isArray(currentAttendees) ? [...currentAttendees] : [];

    const presentUserIds = attendanceUpdates
        .filter(val => val.status === 'present' && val.userId)
        .map(val => val.userId.toString());

    const nonPresentUserIds = attendanceUpdates
        .filter(val => val.status !== 'present' && val.userId)
        .map(val => val.userId.toString());

    // Remove non-present users
    attendees = attendees.filter(a => !nonPresentUserIds.includes(a.toString()));

    // Add new present users
    const existingUserIds = new Set(attendees.map(a => a.toString()));
    for (const userId of presentUserIds) {
        if (!existingUserIds.has(userId)) {
            attendees.push(userId);
        }
    }

    return attendees;
}

/**
 * Shared helper: Merge incoming event ratings into existing events.
 * @param {Array} existingEvents - The occasion's current events array
 * @param {Array} incomingEvents - New/updated events from the request
 * @param {string|null} restrictToCallerId - If provided, only this user's ratings are applied (for non-admin)
 * @returns {Array} Merged events array
 */
function _mergeEventRatings(existingEvents, incomingEvents, restrictToCallerId = null) {
    const incomingMap = Object.create(null);
    incomingEvents.forEach(ev => {
        if (ev._id) incomingMap[ev._id.toString()] = ev;
    });

    const updatedEvents = existingEvents.map(existingEv => {
        const existingId = existingEv._id?.toString();
        if (existingId && incomingMap[existingId]) {
            const updateEv = incomingMap[existingId];

            if (Array.isArray(updateEv.rating)) {
                // Filter ratings to only the caller's if restricted
                const ratingsToApply = restrictToCallerId
                    ? updateEv.rating.filter(r => r.ratingBy?.toString() === restrictToCallerId)
                    : updateEv.rating;

                const ratingMap = Object.create(null);
                ratingsToApply.forEach(r => {
                    if (r.ratingBy) ratingMap[r.ratingBy.toString()] = r;
                });

                // Update existing ratings or keep them unchanged
                let newRatings = existingEv.rating.map(r => {
                    const key = r.ratingBy?.toString();
                    if (key && ratingMap[key]) {
                        return { ...(r.toObject ? r.toObject() : r), ...ratingMap[key] };
                    }
                    return r.toObject ? r.toObject() : r;
                });

                // Add new ratings that don't exist yet
                ratingsToApply.forEach(r => {
                    if (r.ratingBy && !newRatings.some(nr => nr.ratingBy?.toString() === r.ratingBy.toString())) {
                        newRatings.push(r);
                    }
                });

                if (restrictToCallerId) {
                    return { ...existingEv.toObject(), rating: newRatings };
                }
                updateEv.rating = newRatings;
            }

            if (restrictToCallerId) {
                return existingEv.toObject ? existingEv.toObject() : existingEv;
            }
            return { ...existingEv.toObject(), ...updateEv };
        }
        return existingEv.toObject ? existingEv.toObject() : existingEv;
    });

    return updatedEvents;
}

exports.createOccasion = async (tenantId, occasionData, caller = null) => {
    let {
        name,
        start_at: startAtIso,
        events,
        time: timeIso,
        created_by,
        location,
        hijri_date,
        description,
        latitude,
        longitude,
        geoRestrictionEnabled,
        geofenceRadius,
        locationName,
        locationId
    } = occasionData;

    if (locationId) {
        const SavedLocation = require('../models/savedLocation');
        const loc = await SavedLocation.findOne({ _id: locationId, tenantId });
        if (loc) {
            locationName = loc.name;
            location = loc.name;
            latitude = loc.latitude;
            longitude = loc.longitude;
            geoRestrictionEnabled = true;
            geofenceRadius = 150;
        }
    }

    const tz = await getTenantTimezone(tenantId);
    const { start_at, ends_at } = resolveOccasionTimestamps(
        startAtIso,
        timeIso,
        occasionData.duration || 180,
        tz
    );

    if (!hijri_date) {
        hijri_date = getIslamicDate(start_at);
    }

    const now = new Date();
    const payload = {
        name,
        description,
        created_by,
        hijri_date,
        location,
        locationName,
        latitude,
        longitude,
        geoRestrictionEnabled: (latitude != null && longitude != null) ? (geoRestrictionEnabled !== false) : false,
        geofenceRadius,
        start_at,
        ends_at,
        events,
        tenantId,
        createdat: now,
        updatedat: now,
    };

    const newOccasion = new occasionClient(payload);
    await newOccasion.save();

    await upsertEventKalams(events);
    
    // Schedule Event-Driven background jobs via BullMQ
    await scheduleOccasionJobs(newOccasion);
    
    // Invalidate caches before emitting/returning
    await invalidateTenantStats(tenantId);
    
    emitOccasionCreated(newOccasion);

    try {
        const excludeUserId = mongoose.Types.ObjectId.isValid(newOccasion.created_by)
            ? String(newOccasion.created_by)
            : (caller?._id ? String(caller._id) : null);
        await dispatchNotification('OCCASION_CREATED', newOccasion, {
            excludeUserId,
        });
    } catch (fcmError) {
        logger.error('FCM Broadcast Error:', fcmError);
    }

    return newOccasion;
};

exports.createPastOccasion = async (tenantId, occasionData, caller) => {
    let {
        name,
        start_at: startAtIso,
        events,
        time: timeIso,
        created_by,
        location,
        hijri_date,
        description,
        latitude,
        longitude,
        geoRestrictionEnabled,
        geofenceRadius,
        locationName,
        locationId,
        attendance // Array of userId strings who were 'present'
    } = occasionData;

    if (locationId) {
        const SavedLocation = require('../models/savedLocation');
        const loc = await SavedLocation.findOne({ _id: locationId, tenantId });
        if (loc) {
            locationName = loc.name;
            location = loc.name;
            latitude = loc.latitude;
            longitude = loc.longitude;
            geoRestrictionEnabled = true;
            geofenceRadius = 150;
        }
    }

    const tz = await getTenantTimezone(tenantId);
    const { start_at, ends_at } = resolveOccasionTimestamps(
        startAtIso,
        timeIso,
        occasionData.duration || 180,
        tz
    );

    if (!hijri_date) {
        hijri_date = getIslamicDate(start_at);
    }

    const now = new Date();
    const payload = {
        name,
        description,
        created_by,
        hijri_date,
        location,
        locationName,
        latitude,
        longitude,
        geoRestrictionEnabled: (latitude != null && longitude != null) ? (geoRestrictionEnabled !== false) : false,
        geofenceRadius,
        start_at,
        ends_at,
        events,
        tenantId,
        status: 'ended', // Force ended status
        createdat: now,
        updatedat: now,
        attendees: []
    };

    if (Array.isArray(attendance) && attendance.length > 0) {
        // Handle both legacy array of strings and new array of {userId, status} objects
        payload.attendees = attendance
            .filter(item => item)
            .map(item => typeof item === 'object' ? item.userId : item)
            .map(id => id.toString());
    }

    const newOccasion = await withTransaction(async (session) => {
        const opts = sessionOpts(session);
        const occDoc = new occasionClient(payload);
        await occDoc.save(opts);

        if (payload.attendees.length > 0) {
            const checkInTime = new Date(start_at);
            const bulkOps = payload.attendees.map(userId => {
                const attObj = attendance.find(a => (typeof a === 'object' ? a.userId === userId : false));
                const status = attObj && attObj.status ? attObj.status : 'present';

                return {
                    updateOne: {
                        filter: {
                            tenantId: new mongoose.Types.ObjectId(tenantId),
                            user: new mongoose.Types.ObjectId(userId),
                            occasion: occDoc._id
                        },
                        update: {
                            $set: {
                                checkedInAt: checkInTime,
                                status,
                                updatedAt: checkInTime
                            },
                            $setOnInsert: {
                                createdAt: checkInTime
                            }
                        },
                        upsert: true
                    }
                };
            });
            if (bulkOps.length > 0) {
                await attendanceClient.bulkWrite(bulkOps, opts);
            }
        }

        return occDoc;
    });

    await upsertEventKalams(events);

    // Explicitly bypass scheduleOccasionJobs and FCM broadcast
    emitOccasionCreated(newOccasion);
    
    // Invalidate caches
    await invalidateTenantStats(tenantId);

    return newOccasion;
};

exports.updateOccasion = async (caller, id, updateData) => {
    const forbiddenFields = ['created_by'];

    if (!isAtLeast(caller.role, 'admin')) {
        forbiddenFields.push('start_at');
    }

    for (const field of forbiddenFields) {
        if (field in updateData) {
            throw new AppError(`Updating the field '${field}' is not allowed for your role.`, 403);
        }
    }

    const query = { _id: id };
    if (caller.role !== 'rootadmin') {
        query.tenantId = caller.tenantId;
    }

    const occasion = await occasionClient.findOne(query);
    if (!occasion) {
        throw new AppError('Occasion not found', 404);
    }


    if (Array.isArray(updateData.attendance)) {
        if (
            occasion.geoRestrictionEnabled &&
            occasion.latitude != null &&
            occasion.longitude != null &&
            !isAtLeast(caller.role, 'superadmin')
        ) {
            throw new AppError('Only Super Admin or Root Admin can bypass geo-restricted attendance verification.', 403);
        }
        if (updateData.attendance.length > 0) {
            const now = new Date();
            const bulkOps = updateData.attendance.map(attendee => ({
                updateOne: {
                    filter: { tenantId: occasion.tenantId, user: attendee.userId, occasion: id },
                    update: { $set: { checkedInAt: now, status: attendee.status, updatedAt: now } },
                    upsert: true
                }
            }));
            
            await attendanceClient.bulkWrite(bulkOps);
            
            const updatedRecords = await attendanceClient.find({
                tenantId: occasion.tenantId,
                occasion: id,
                user: { $in: updateData.attendance.map(a => a.userId) }
            });
            updatedRecords.forEach(rec => emitAttendanceUpdated(rec));
        }

        occasion.attendees = _mergeAttendees(occasion.attendees, updateData.attendance);
    }

    if (Array.isArray(updateData.events)) {
        // Admin: unrestricted rating merge (null = no caller restriction)
        let updatedEvents = _mergeEventRatings(occasion.events, updateData.events, null);

        // Add brand-new events that don't exist yet
        updateData.events.forEach(ev => {
            const evIdStr = ev._id ? ev._id.toString() : null;
            if (!evIdStr || !updatedEvents.some(e => e._id?.toString() === evIdStr)) {
                updatedEvents.push(ev);
            }
        });

        // Remove explicitly deleted events
        if (Array.isArray(updateData.removedEventIds) && updateData.removedEventIds.length > 0) {
            updatedEvents = updatedEvents.filter(ev => {
                const evId = ev._id?.toString();
                return !evId || !updateData.removedEventIds.includes(evId);
            });
        }

        occasion.events = updatedEvents;
    }

    if (updateData.locationId) {
        const SavedLocation = require('../models/savedLocation');
        const loc = await SavedLocation.findOne({ _id: updateData.locationId, tenantId: occasion.tenantId });
        if (loc) {
            occasion.locationName = loc.name;
            occasion.location = loc.name;
            occasion.latitude = loc.latitude;
            occasion.longitude = loc.longitude;
            occasion.geoRestrictionEnabled = true;
            occasion.geofenceRadius = 150;
        }
    }

    Object.keys(updateData).forEach((key) => {
        if (forbiddenFields.includes(key) || key === 'events' || key === 'attendance' || key === 'removedEventIds' || key === 'locationId') return;
        occasion[key] = updateData[key];
    });

    occasion.updatedat = new Date();
    const updatedDoc = await occasion.save();
    
    // Reschedule Event-Driven background jobs via BullMQ
    await rescheduleOccasionJobs(updatedDoc);
    
    emitOccasionUpdated(updatedDoc);

    return updatedDoc;
};

exports.endOccasion = async (tenantId, id) => {
    const query = tenantQuery(tenantId, { _id: id });
    const occasion = await occasionClient.findOne(query);

    if (!occasion) {
        throw new AppError('Occasion not found', 404);
    }

    if (occasion.status === 'ended') {
        throw new AppError('Occasion is already ended.', 400);
    }

    const now = new Date();
    occasion.status = 'ended';
    occasion.ends_at = now;
    occasion.updatedat = now;
    
    // Cancel any pending BullMQ jobs (start, end, reminder) for this occasion
    await cancelOccasionJobs(id);

    const updatedDoc = await occasion.save();
    emitOccasionUpdated(updatedDoc);

    return updatedDoc;
};

async function resolveAllowedAttendanceUsers(caller) {
    const allowed = new Set([caller._id.toString()]);
    if (isAtLeast(caller.role, 'admin')) {
        return { allowed, unrestricted: true };
    }
    if (caller.role !== 'groupadmin') {
        return { allowed, unrestricted: false };
    }

    const groupQueryOr = [{ admin: caller._id.toString() }];
    if (caller.groupId) groupQueryOr.push({ _id: caller.groupId });

    const userQueryOr = [];
    if (caller.groupId) userQueryOr.push({ groupId: caller.groupId });
    if (caller.belongsto) userQueryOr.push({ belongsto: caller.belongsto });

    const [ownedGroups, scopedUsers] = await Promise.all([
        groupClient.find(
            caller.tenantId ? { tenantId: caller.tenantId, $or: groupQueryOr } : { $or: groupQueryOr },
            { admin: 1, members: 1 }
        ).lean(),
        userQueryOr.length
            ? userClient.find(
                  caller.tenantId ? { tenantId: caller.tenantId, $or: userQueryOr } : { $or: userQueryOr },
                  { _id: 1 }
              ).lean()
            : [],
    ]);

    for (const g of ownedGroups) {
        if (g.admin) allowed.add(String(g.admin));
        if (Array.isArray(g.members)) {
            for (const memberId of g.members) {
                if (memberId) allowed.add(String(memberId));
            }
        }
    }
    for (const u of scopedUsers) {
        allowed.add(String(u._id));
    }

    return { allowed, unrestricted: false };
}

function pickCallerRawLocation(updateData, scopedAttendance) {
    if (updateData.callerLocation && updateData.callerLocation.latitude != null) {
        return updateData.callerLocation;
    }
    const presentEntry = scopedAttendance.find((a) => a.status === 'present' && a.location && a.location.latitude != null);
    if (presentEntry) return presentEntry.location;
    const anyEntry = scopedAttendance.find((a) => a.location && a.location.latitude != null);
    return anyEntry ? anyEntry.location : null;
}

function buildGeoFields(loc, distance, { verifiedBy = null, verificationMethod = 'device_gps' } = {}) {
    return {
        attendanceLatitude: loc.latitude,
        attendanceLongitude: loc.longitude,
        distanceFromOccasion: distance,
        geoValidated: true,
        locationVerificationTimestamp: loc.timestamp ? new Date(loc.timestamp) : new Date(),
        ...(verifiedBy ? { verifiedBy } : { verifiedBy: null }),
        verificationMethod,
    };
}

function verifyGeoCandidate(occasion, rawLoc) {
    const sampleCheck = validateLocationSample(rawLoc, {
        nowMs: Date.now(),
        maxAgeMs: presenceService.PRESENCE_MAX_AGE_MS,
    });
    if (!sampleCheck.ok) return sampleCheck;

    const fence = evaluateGeofence(occasion, sampleCheck.location);
    if (!fence.ok) return fence;

    return { ok: true, location: sampleCheck.location, distance: fence.distance };
}

exports.reportPresence = async (caller, tenantId, locationBody) => {
    if (!caller || !caller._id) {
        throw new AppError('Authentication required.', 401);
    }
    if (!tenantId) {
        return { success: true, recorded: false, reason: 'NO_TENANT_SCOPE' };
    }

    const payload = await presenceService.recordPresence(
        tenantId,
        caller._id.toString(),
        locationBody,
        { allowMockedRecord: true }
    );

    return {
        success: true,
        recorded: true,
        status: payload.mocked ? 'mocked' : 'active',
        timestamp: payload.timestamp,
    };
};

exports.getPresenceStatus = async (caller, id) => {
    const query = caller.tenantId ? { _id: id, tenantId: caller.tenantId } : { _id: id };
    const occasion = await occasionClient.findOne(
        query,
        '_id tenantId geoRestrictionEnabled latitude longitude geofenceRadius'
    ).lean();
    if (!occasion) {
        throw new AppError('Occasion not found', 404);
    }

    const geoRestrictionEnabled = Boolean(
        occasion.geoRestrictionEnabled &&
        occasion.latitude != null &&
        occasion.longitude != null
    );
    const isGeoExempt = isAtLeast(caller.role, 'superadmin');

    const { allowed, unrestricted } = await resolveAllowedAttendanceUsers(caller);
    let targetIds = [...allowed];
    if (unrestricted) {
        const tenantUsers = await userClient.find(
            occasion.tenantId ? { tenantId: occasion.tenantId } : {},
            { _id: 1 }
        ).lean();
        targetIds = tenantUsers.map((u) => String(u._id));
    }

    const presenceMap = geoRestrictionEnabled
        ? await presenceService.getUserLocations(occasion.tenantId, targetIds)
        : new Map();

    const baseRadius = Number(occasion.geofenceRadius) > 0 ? Number(occasion.geofenceRadius) : 150;
    const statuses = {};

    for (const uid of targetIds) {
        if (!geoRestrictionEnabled) {
            statuses[uid] = { state: 'not_required' };
            continue;
        }
        const ping = presenceMap.get(uid);
        if (!ping) {
            statuses[uid] = { state: 'unverified', maxDistance: baseRadius };
            continue;
        }
        if (ping.mocked) {
            statuses[uid] = {
                state: 'mocked',
                reason: 'MOCK_LOCATION',
                updatedAt: ping.recordedAt || ping.timestamp || null,
            };
            continue;
        }
        const check = verifyGeoCandidate(occasion, ping);
        if (check.ok) {
            statuses[uid] = {
                state: 'verified',
                distance: check.distance,
                maxDistance: baseRadius,
                updatedAt: ping.recordedAt || ping.timestamp || null,
            };
        } else {
            statuses[uid] = {
                state: 'outside',
                reason: check.reason,
                distance: check.distance ?? null,
                maxDistance: baseRadius,
                message: check.message,
                updatedAt: ping.recordedAt || ping.timestamp || null,
            };
        }
    }

    return {
        success: true,
        geoRestrictionEnabled,
        isGeoExempt,
        statuses,
    };
};

exports.updateAttendance = async (caller, id, updateData) => {
    const query = caller.tenantId ? { _id: id, tenantId: caller.tenantId } : { _id: id };
    const occasion = await occasionClient.findOne(query);
    if (!occasion) {
        throw new AppError('Occasion not found', 404);
    }

    const hasStartedByTime = occasion.start_at && new Date(occasion.start_at) <= new Date();

    if (occasion.status !== 'started' && !hasStartedByTime) {
        throw new AppError('Attendance can only be marked for active events.', 400);
    }

    const now = new Date();
    const shouldFlipStarted = occasion.status === 'pending' && hasStartedByTime;
    const accepted = [];
    const rejected = [];
    const acceptedAttendance = [];

    if (Array.isArray(updateData.attendance)) {
        const requested = updateData.attendance.filter(
            (a) => a && a.userId && mongoose.Types.ObjectId.isValid(String(a.userId))
        );

        const { allowed, unrestricted } = await resolveAllowedAttendanceUsers(caller);
        const scopedAttendance = [];
        const unauthorizedItems = [];

        for (const item of requested) {
            const uid = String(item.userId);
            if (unrestricted || allowed.has(uid)) {
                scopedAttendance.push({ ...item, userId: uid });
            } else {
                unauthorizedItems.push({ ...item, userId: uid });
            }
        }

        if (scopedAttendance.length === 0 && updateData.attendance.length > 0) {
            throw new AppError('You do not have permission to mark attendance for the specified users.', 403);
        }

        const callerId = caller._id.toString();
        const presentItems = scopedAttendance.filter((a) => a.status === 'present');
        const requiresGeoValidation = Boolean(
            occasion.geoRestrictionEnabled &&
            occasion.latitude != null &&
            occasion.longitude != null &&
            !isAtLeast(caller.role, 'superadmin')
        );

        let callerGeo = null;
        if (presentItems.length > 0 && requiresGeoValidation) {
            const rawCallerLoc = pickCallerRawLocation(updateData, scopedAttendance);
            const callerSample = validateLocationSample(rawCallerLoc, { nowMs: now.getTime(), maxAgeMs: 5 * 60 * 1000 });
            if (!callerSample.ok) {
                throw new AppError(callerSample.message, callerSample.statusCode);
            }
            const callerFence = evaluateGeofence(occasion, callerSample.location);
            if (!callerFence.ok) {
                throw new AppError(`You are ${callerFence.message.charAt(0).toLowerCase()}${callerFence.message.slice(1)}`, callerFence.statusCode);
            }
            callerGeo = { location: callerSample.location, distance: callerFence.distance };
            // Record verified caller presence in Redis so subsequent team views see it
            await presenceService.recordPresence(occasion.tenantId, callerId, callerGeo.location).catch(() => {});
        }

        const allIds = [...new Set(scopedAttendance.map((a) => a.userId))];
        const presentIds = presentItems.map((a) => a.userId);
        const [existingRows, userDocs, presenceMap] = await Promise.all([
            allIds.length
                ? attendanceClient.find({ tenantId: occasion.tenantId, occasion: id, user: { $in: allIds } }).lean()
                : [],
            allIds.length
                ? userClient.find({ _id: { $in: allIds } }, { _id: 1, fullname: 1 }).lean()
                : [],
            requiresGeoValidation && presentIds.length
                ? presenceService.getUserLocations(occasion.tenantId, presentIds)
                : new Map(),
        ]);

        const existingMap = new Map(existingRows.map((r) => [String(r.user), r]));
        const existingOccasionAttendeeSet = new Set((occasion.attendees || []).map((uid) => String(uid)));
        const nameMap = new Map(userDocs.map((u) => [String(u._id), u.fullname || 'Member']));
        const hasSeparateCallerLocation = Boolean(updateData.callerLocation && updateData.callerLocation.latitude != null);
        const bulkOps = [];

        for (const item of unauthorizedItems) {
            rejected.push({
                userId: item.userId,
                fullname: 'Member',
                requestedStatus: item.status,
                status: 'absent',
                reason: 'FORBIDDEN',
                message: 'Outside your group permission scope.',
            });
        }

        for (const attendee of scopedAttendance) {
            const targetId = attendee.userId;
            const fullname = nameMap.get(targetId) || 'Member';
            const existingRow = existingMap.get(targetId);
            const currentStatus = existingRow
                ? existingRow.status
                : existingOccasionAttendeeSet.has(targetId)
                    ? 'present'
                    : 'absent';

            if (attendee.status !== 'present' || !requiresGeoValidation) {
                bulkOps.push({
                    updateOne: {
                        filter: { tenantId: occasion.tenantId, user: targetId, occasion: id },
                        update: {
                            $set: {
                                checkedInAt: attendee.status === 'present' ? now : null,
                                status: attendee.status,
                                updatedAt: now,
                                verificationMethod: isAtLeast(caller.role, 'superadmin') && attendee.status === 'present'
                                    ? 'admin_override'
                                    : 'manual',
                                verifiedBy: caller._id,
                            },
                        },
                        upsert: true,
                    },
                });
                acceptedAttendance.push({ userId: targetId, status: attendee.status });
                accepted.push({ userId: targetId, fullname, status: attendee.status });
                continue;
            }

            // Preserve already-present rows (e.g. super/rootadmin override or earlier on-site check-in)
            // so saving for self or other members never falsely clears/rejects already checked-in users.
            if (currentStatus === 'present' && targetId !== callerId) {
                acceptedAttendance.push({ userId: targetId, status: 'present' });
                accepted.push({ userId: targetId, fullname, status: 'present', verificationMethod: existingRow?.verificationMethod || 'device_gps' });
                continue;
            }

            // Strict Per-Member Geo Verification (applies to admin, groupadmin, member):
            // 1. Caller marking self -> verified directly via live callerGeo.
            // 2. Marking another member 'present' -> requires a verified in-geofence coordinate sample
            //    from that member's own device (Redis presence ping) or explicit per-member location.
            // 3. Any member who has not verified/granted location, has mock GPS, or is outside radius
            //    is AUTO-REJECTED and remains absent.
            let verifiedGeo = null;
            const verificationMethod = 'device_gps';
            let verifiedBy = null;

            if (targetId === callerId) {
                verifiedGeo = callerGeo;
            } else {
                const memberPing = presenceMap.get(targetId);
                const explicitMemberLoc = (hasSeparateCallerLocation && attendee.location && attendee.location.latitude != null)
                    ? attendee.location
                    : null;
                const candidateLoc = memberPing || explicitMemberLoc;

                if (!candidateLoc) {
                    rejected.push({
                        userId: targetId,
                        fullname,
                        requestedStatus: 'present',
                        status: currentStatus,
                        reason: 'LOCATION_NOT_VERIFIED',
                        distance: null,
                        maxDistance: occasion.geofenceRadius || 150,
                        message: 'Member has not enabled or verified their live location at the venue.',
                    });
                    continue;
                }

                const check = verifyGeoCandidate(occasion, candidateLoc);
                if (!check.ok) {
                    rejected.push({
                        userId: targetId,
                        fullname,
                        requestedStatus: 'present',
                        status: currentStatus,
                        reason: check.reason,
                        distance: check.distance ?? null,
                        maxDistance: check.maxDistance ?? (occasion.geofenceRadius || 150),
                        message: check.message,
                    });
                    continue;
                }
                verifiedGeo = check;
                verifiedBy = caller._id;
            }

            const geoFields = buildGeoFields(verifiedGeo.location, verifiedGeo.distance, {
                verifiedBy,
                verificationMethod,
            });

            bulkOps.push({
                updateOne: {
                    filter: { tenantId: occasion.tenantId, user: targetId, occasion: id },
                    update: {
                        $set: {
                            checkedInAt: now,
                            status: 'present',
                            updatedAt: now,
                            ...geoFields,
                        },
                    },
                    upsert: true,
                },
            });
            acceptedAttendance.push({ userId: targetId, status: 'present' });
            accepted.push({ userId: targetId, fullname, status: 'present', verificationMethod });
        }

        if (bulkOps.length > 0) {
            await attendanceClient.bulkWrite(bulkOps);

            const updatedRecords = await attendanceClient.find({
                tenantId: occasion.tenantId,
                occasion: id,
                user: { $in: acceptedAttendance.map((a) => a.userId) },
            });
            updatedRecords.forEach((rec) => emitAttendanceUpdated(rec));
        }
    }

    // Atomic MongoDB update for occasion.attendees + optional ratings + status flip
    const presentIdsToAdd = acceptedAttendance
        .filter((a) => a.status === 'present')
        .map((a) => new mongoose.Types.ObjectId(a.userId));
    const nonPresentIdsToRemove = acceptedAttendance
        .filter((a) => a.status !== 'present')
        .map((a) => new mongoose.Types.ObjectId(a.userId));

    const setFields = {};
    if (shouldFlipStarted) {
        setFields.status = 'started';
    }
    if (Array.isArray(updateData.events)) {
        setFields.events = _mergeEventRatings(occasion.events, updateData.events, caller._id.toString());
    }

    let updatedDoc = occasion;
    const hasSet = Object.keys(setFields).length > 0;
    if (hasSet || presentIdsToAdd.length > 0) {
        setFields.updatedat = now;
        const updateDoc = { $set: setFields };
        if (presentIdsToAdd.length > 0) {
            updateDoc.$addToSet = { attendees: { $each: presentIdsToAdd } };
        }
        updatedDoc = await occasionClient.findOneAndUpdate(query, updateDoc, { new: true });
    }

    if (nonPresentIdsToRemove.length > 0) {
        updatedDoc = await occasionClient.findOneAndUpdate(
            query,
            {
                $set: { updatedat: now },
                $pull: { attendees: { $in: nonPresentIdsToRemove } },
            },
            { new: true }
        );
    }

    if (acceptedAttendance.length > 0 || hasSet) {
        await invalidateTenantStats(occasion.tenantId);
        emitOccasionUpdated(updatedDoc);
    }

    return {
        occasion: updatedDoc,
        attendanceResult: { accepted, rejected },
    };
};

exports.deleteOccasion = async (tenantId, id) => {
    await withTransaction(async (session) => {
        const opts = sessionOpts(session);
        const query = tenantQuery(tenantId, { _id: id });
        const result = await occasionClient.deleteOne(query, opts);
        if (result.deletedCount === 0) {
            throw new AppError("Occasion not found.", 404);
        }

        await attendanceClient.deleteMany(tenantQuery(tenantId, { occasion: id }), opts);
    });

    // Cancel any scheduled background jobs
    await cancelOccasionJobs(id);
    
    emitOccasionDeleted(tenantId, id);
};

exports.uploadImage = async (caller, id, fileBuffer) => {
    const query = tenantQuery(caller.role === 'rootadmin' ? null : caller.tenantId, { _id: id });

    const occasion = await occasionClient.findOne(query);

    if (!occasion) {
        throw new AppError('Occasion not found', 404);
    }

    if (!fileBuffer) {
        throw new AppError('No photo provided', 400);
    }

    const compressedBuffer = await sharp(fileBuffer)
        .resize({ width: 1920, withoutEnlargement: true })
        .webp({ quality: 80 })
        .toBuffer();

    const sizeMB = compressedBuffer.length / (1024 * 1024);

    const publicUrl = await uploadToS3(compressedBuffer, 'image/webp', 'occasions');

    const imageRecord = {
        url: publicUrl,
        sizeMB: Number(sizeMB.toFixed(2)),
        uploadedBy: caller._id,
        createdAt: new Date()
    };

    if (!occasion.images) occasion.images = [];
    occasion.images.push(imageRecord);
    occasion.updatedat = new Date();

    const updatedDoc = await occasion.save();
    emitOccasionUpdated(updatedDoc);

    return { imageRecord, occasion: updatedDoc };
};

exports.fetchAll = async (tenantId) => {
    const query = tenantQuery(tenantId);
    return await occasionClient.find(query).sort({ start_at: -1 }).lean();
};

exports.fetchPaginated = async (tenantId, page, limit) => {
    const safePage = Math.max(1, Number(page) || 1);
    const safeLimit = Math.min(Math.max(1, Number(limit) || 15), 100);
    const skip = (safePage - 1) * safeLimit;
    const query = tenantQuery(tenantId);

    const [total, occasions] = await Promise.all([
        occasionClient.countDocuments(query),
        occasionClient.find(query).sort({ start_at: -1, _id: -1 }).skip(skip).limit(safeLimit)
    ]);

    const hasNextPage = total > skip + occasions.length;

    return {
        data: occasions,
        metadata: {
            total,
            page: safePage,
            limit: safeLimit,
            hasNextPage
        }
    };
};

exports.fetchById = async (tenantId, id) => {
    const query = tenantQuery(tenantId, { _id: id });
    const occasion = await occasionClient.findOne(query);
    if (!occasion) {
        throw new AppError("Occasion not found.", 404);
    }
    return occasion;
};

exports.fetchByStatus = async (tenantId, statusRaw) => {
    if (!statusRaw) {
        throw new AppError("Missing status parameter.", 400);
    }
    
    let status = statusRaw;
    if (typeof status === "string") {
        status = status.split(',');
    }

    const query = tenantQuery(tenantId, { status: { $in: status } });
    return await occasionClient.find(query);
};

exports.fetchByDate = async (tenantId, date) => {
    const tz = await getTenantTimezone(tenantId);
    const range = getDayRangeInTimezone(date, tz);
    if (!range) return [];

    const query = tenantQuery(tenantId, { start_at: { $gte: range.start, $lt: range.end } });
    return await occasionClient.find(query);
};

exports.fetchByMonth = async (tenantId, monthString) => {
    const tz = await getTenantTimezone(tenantId);
    const range = getMonthRangeInTimezone(monthString, tz);
    if (!range) return [];

    const query = tenantQuery(tenantId, { start_at: { $gte: range.start, $lt: range.end } });
    return await occasionClient.find(query);
};

exports.fetchByYear = async (tenantId, yearString) => {
    const tz = await getTenantTimezone(tenantId);
    const range = getYearRangeInTimezone(yearString, tz);
    if (!range) return [];

    const query = tenantQuery(tenantId, { start_at: { $gte: range.start, $lt: range.end } });
    return await occasionClient.find(query);
};

exports.fetchGrouped = async (tenantId) => {
    const matchStage = tenantMatch(tenantId);
    const results = await occasionClient.aggregate([
        { $match: matchStage },
        { $unwind: '$events' },
        {
            $group: {
                _id: { partyName: '$events.party' },
                count: { $sum: 1 },
                events: { $push: '$events' }
            }
        },
        { $sort: { count: -1 } }
    ]);

    return results.map(r => ({
        _id: r._id.partyName,
        count: r.count,
        events: r.events
    }));
};
