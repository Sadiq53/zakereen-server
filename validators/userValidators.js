const { z } = require('zod');
const { ALL_ROLES } = require('../middlewares/validateUtils');

exports.loginSchema = z.object({
    userid: z.coerce.string().min(1, 'User ID is required'),
    userpass: z.coerce.string().min(1, 'Password is required'),
});

exports.createUserSchema = z.object({
    fullname: z.string().min(1, 'Full name is required'),
    phone: z.coerce.string().optional(),
    userid: z.coerce.string().min(1, 'User ID is required'),
    role: z.enum(ALL_ROLES, { errorMap: () => ({ message: `Role must be one of: ${ALL_ROLES.join(', ')}` }) }).optional().default('member'),
    title: z.string().min(1, 'Title is required'),
    belongsto: z.string().optional(),
    grade: z.string().optional(),
    address: z.string().optional(),
    tenantId: z.string().optional(),
    email: z.string().email('Invalid email address').optional().or(z.literal('')),
});

exports.updateUserSchema = z.object({
    fullname: z.string().optional(),
    phone: z.coerce.string().optional(),
    email: z.string().email('Invalid email address').optional().or(z.literal('')),
    address: z.string().optional(),
    title: z.string().optional(),
    role: z.enum(ALL_ROLES).optional(),
    belongsto: z.string().optional(),
    grade: z.string().optional(),
    newPassword: z.string().min(4, 'Password must be at least 4 characters').optional(),
});

exports.updateUserStatusSchema = z.object({
    isActive: z.boolean({ required_error: 'isActive (boolean) is required.' }),
});

exports.updateUserTitleSchema = z.object({
    title: z.string().min(1, 'Title is required'),
});

exports.addFcmTokenSchema = z.object({
    token: z.string().min(1, 'FCM token is required'),
});

exports.bulkInsertSchema = z.object({
    users: z.array(z.record(z.string(), z.any())).min(1, 'No users provided for bulk insert.').max(1000, 'Bulk insert limited to 1000 users per request.'),
});

exports.transferPartySchema = z.object({
    newPartyName: z.string().trim().min(1, 'newPartyName is required.'),
    newAdminId: z.string().optional().nullable(),
});

exports.transferJamaatSchema = z.object({
    newTenantId: z.string().trim().min(1, 'newTenantId is required.'),
    newPartyName: z.string().optional().nullable(),
    newAdminId: z.string().optional().nullable(),
});

exports.paginatedUsersQuerySchema = z.object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    search: z.string().max(100).optional(),
    jamaat: z.string().max(100).optional(),
    role: z.enum(ALL_ROLES).optional().or(z.literal('')),
    sort: z.string().max(50).optional(),
    party: z.string().max(100).optional(),
    tenantId: z.string().optional(),
});
