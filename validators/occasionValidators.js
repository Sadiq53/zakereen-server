const { z } = require('zod');
const { allowedTypes } = require('../middlewares/validateUtils');

exports.createOccasionSchema = z.object({
    name: z.string().min(1, 'Occasion name is required'),
    start_at: z.string().min(1, 'Start date is required'),
    time: z.string().min(1, 'Time is required'),
    created_by: z.string().min(1, 'Creator ID is required'),
    location: z.string().optional(),
    locationId: z.string().optional(),
    geoRestrictionEnabled: z.boolean().optional(),
    geofenceRadius: z.number().optional(),
    hijri_date: z.object({
        year: z.number().nullable().optional(),
        month: z.number().nullable().optional(),
        day: z.number().nullable().optional()
    }).optional().nullable(),
    description: z.string().optional(),
    events: z.array(z.object({
        name: z.string(),
        type: z.enum(allowedTypes, { errorMap: () => ({ message: `Invalid event type. Allowed: ${allowedTypes.join(', ')}` }) }),
        party: z.string().optional().nullable()
    })).optional().default([]),
    attendance: z.array(z.any()).optional().default([]),
    tenantId: z.string().optional().nullable(),
    duration: z.number().min(30, 'Duration must be at least 30 minutes').max(480, 'Duration cannot exceed 8 hours').optional()
});

const geoLocationSchema = z.object({
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180),
    accuracy: z.number().min(0).optional().nullable(),
    mocked: z.boolean().optional().default(false),
    timestamp: z.union([z.number(), z.string()]).optional().nullable(),
});

exports.updateOccasionSchema = z.object({
    name: z.string().optional(),
    start_at: z.string().optional(),
    location: z.string().optional(),
    locationId: z.string().optional(),
    geoRestrictionEnabled: z.boolean().optional(),
    geofenceRadius: z.number().optional(),
    hijri_date: z.object({
        year: z.number().nullable().optional(),
        month: z.number().nullable().optional(),
        day: z.number().nullable().optional()
    }).optional().nullable(),
    description: z.string().optional(),
    status: z.enum(['pending', 'started', 'ended']).optional(),
    events: z.array(z.any()).optional(), // Events can be complex, skipping deep validation for partial updates
    removedEventIds: z.array(z.string()).optional(),
    attendance: z.array(z.object({
        userId: z.string(),
        status: z.enum(['present', 'excused', 'absent']),
        location: geoLocationSchema.optional().nullable(),
    })).optional()
});

exports.updateAttendanceSchema = z.object({
    attendance: z.array(z.object({
        userId: z.string(),
        status: z.enum(['present', 'excused', 'absent']),
        location: geoLocationSchema.optional().nullable(),
    })).optional(),
    callerLocation: geoLocationSchema.optional().nullable(),
    events: z.array(z.any()).optional()
});

exports.presencePingSchema = geoLocationSchema.extend({
    occasionId: z.string().optional().nullable(),
});

exports.paginatedOccasionsQuerySchema = z.object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(15),
    tenantId: z.string().optional(),
});
