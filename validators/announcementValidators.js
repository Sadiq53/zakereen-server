const { z } = require('zod');

exports.postMessageSchema = z.object({
    content: z.string().max(5000).optional(),
    media: z.array(z.object({
        type: z.enum(['image', 'video', 'pdf', 'document']),
        url: z.string().url(),
        thumbnailUrl: z.string().optional(),
        sizeBytes: z.number().nonnegative().optional(),
        mimeType: z.string().min(1).max(127),
        fileName: z.string().min(1).max(255),
        s3Key: z.string().min(1).max(512),
    })).max(20).optional(),
    poll: z.object({
        question: z.string().min(1).max(500),
        options: z.array(z.object({
            id: z.string().min(1),
            text: z.string().min(1).max(200),
        })).min(2).max(12),
        multipleAnswers: z.boolean().default(false),
    }).optional(),
}).refine(
    (data) => (data.content && data.content.trim().length > 0) || (data.media && data.media.length > 0) || data.poll,
    { message: 'Message must contain either content, media, or a poll' }
);

exports.createGroupSchema = z.object({
    name: z.string().trim().min(1, 'Group name is required').max(120),
    description: z.string().max(500).optional(),
    members: z.array(z.string().min(1)).optional(),
    allowedSenders: z.array(z.string().min(1)).optional(),
    tenantMembers: z.array(z.string().min(1)).optional(),
});

exports.updateGroupSettingsSchema = z.object({
    name: z.string().trim().min(1).max(120).optional(),
    groupIcon: z.object({
        s3Url: z.string().optional(),
        s3Key: z.string().optional(),
    }).optional(),
    allowedSenders: z.array(z.string().min(1)).optional(),
});

exports.toggleReactionSchema = z.object({
    emoji: z.string().trim().min(1, 'Emoji is required').max(32),
});

exports.votePollSchema = z.object({
    optionIds: z.array(z.string().min(1)).max(20),
});

exports.editMessageSchema = z.object({
    content: z.string().trim().min(1, 'Content is required').max(5000),
});

exports.pinMessageSchema = z.object({
    durationHours: z.coerce.number().int().min(1).max(720).optional().nullable(),
});

exports.presignedUrlSchema = z.object({
    fileName: z.string().trim().min(1, 'fileName is required').max(255),
    mimeType: z.string().trim().min(1, 'mimeType is required').max(127),
});

exports.announcementMessagesQuerySchema = z.object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(50),
});

exports.announcementMediaQuerySchema = z.object({
    type: z.enum(['images', 'docs', 'links']).default('images'),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(30),
});
