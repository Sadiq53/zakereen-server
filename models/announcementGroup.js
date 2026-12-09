require('../config/dataBase');
const mongoose = require('mongoose');

const announcementGroupSchema = new mongoose.Schema(
    {
        name: { type: String, required: true, trim: true },
        description: { type: String, default: '', trim: true },
        type: {
            type: String,
            enum: ['global_jamiat', 'tenant_jamaat', 'custom'],
            required: true,
        },
        tenantId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Tenant',
            default: null, // Null for 'global_jamiat'
        },
        // Enrolled Jamaat tenants (tracked primarily on 'global_jamiat')
        tenants: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Tenant' }],
        // Users who belong to this group (kept in sync across global_jamiat, tenant_jamaat, and custom)
        members: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
        // Users who can manage this group (add/remove members, change settings)
        admins: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
        // Users who are explicitly granted permission to send messages.
        // NOTE: By default, users with role 'rootadmin' or 'superadmin' can always send messages in any group they belong to.
        allowedSenders: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
        // If true, standard members cannot send messages unless explicitly in allowedSenders.
        isReadOnly: { type: Boolean, default: true },
        groupIcon: {
            s3Url: { type: String, default: '' },
            s3Key: { type: String, default: '' },
        },
        createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
        pinnedMessage: {
            messageId: { type: mongoose.Schema.Types.ObjectId, ref: 'AnnouncementMessage', default: null },
            pinnedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
            pinnedAt: { type: Date, default: null },
            expiresAt: { type: Date, default: null },
        },
    },
    { timestamps: true }
);

// Indexes for integrity and high-performance querying
// 1. Guarantee at most one singleton global_jamiat group across the platform
announcementGroupSchema.index(
    { type: 1 },
    {
        unique: true,
        partialFilterExpression: { type: 'global_jamiat' },
        name: 'unique_global_jamiat',
    }
);
// 2. Guarantee at most one tenant_jamaat announcement group per Jamaat tenant
announcementGroupSchema.index(
    { tenantId: 1, type: 1 },
    {
        unique: true,
        partialFilterExpression: { type: 'tenant_jamaat' },
        name: 'unique_tenant_jamaat_per_tenant',
    }
);
// 3. Query by type + tenant across global, tenant, and custom channels
announcementGroupSchema.index({ type: 1, tenantId: 1 });
// 4. Find groups a user or tenant is enrolled in
announcementGroupSchema.index({ members: 1 });
announcementGroupSchema.index({ admins: 1 });
announcementGroupSchema.index({ tenants: 1 });

const cacheBuster = require('../utils/cacheBuster');
announcementGroupSchema.plugin(cacheBuster);

module.exports = mongoose.model('AnnouncementGroup', announcementGroupSchema);
