const { z } = require('zod');

exports.createSavedLocationSchema = z.object({
    name: z.string().trim().min(1, 'Name is required').max(120),
    address: z.string().max(300).optional().default(''),
    latitude: z.coerce.number().min(-90).max(90),
    longitude: z.coerce.number().min(-180).max(180),
    tenantId: z.string().optional().nullable(),
});
