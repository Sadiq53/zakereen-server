require('../config/dataBase')
const mongoose = require('mongoose')
const { ALL_ROLES } = require('../middlewares/validateUtils')

const userSchema = new mongoose.Schema({

tenantId: { type: mongoose.Schema.Types.ObjectId, ref: 'Tenant', default: null, index: true },
fullname: { type: String, default: '' },
createdat: { type: Date, default: Date.now },
updatedat: { type: Date, default: Date.now },
userid: { type: String, default: '' },
userpass: { type: String, default: '', select: false },
address: { type: String, default: '' },
phone: { type: String, default: '' },
email: { type: String, default: '' },
role: {
    type: String,
    default: 'member',
    enum: {
        values: ['rootadmin', 'superadmin', 'admin', 'groupadmin', 'member'],
        message: '{VALUE} is not a valid role',
    },
},
title: { type: String, default: '' },
// belongsto = group NAME (denormalized display label, kept synced with groupId).
belongsto: { type: String, default: '' },
// groupId = SOURCE OF TRUTH for the user's party/group. All integrity joins use
// this; belongsto is derived from it and survives group renames.
groupId: { type: mongoose.Schema.Types.ObjectId, ref: 'Group', default: null },
grade: { type: String, default: '' },
attendence: [{ type: mongoose.Schema.Types.ObjectId, ref: 'occasions' }],
profileImage: {
    s3Url: { type: String, default: '' },
    s3Key: { type: String, default: '' },
},
fcmTokens: { type: [String], default: [], select: false },
mustChangePassword: { type: Boolean, default: false },
isActive: { type: Boolean, default: true },
disabledAt: { type: Date, default: null },

});

// ── toJSON Transform: strip sensitive fields from all serialized output ───────
userSchema.set('toJSON', {
    transform: function (_doc, ret) {
        delete ret.userpass;
        delete ret.fcmTokens;
        delete ret.__v;
        return ret;
    }
});

// Global unique index on userid across all tenants
userSchema.index({ userid: 1 }, { unique: true });
userSchema.index({ tenantId: 1, belongsto: 1, role: 1 });
userSchema.index({ tenantId: 1, groupId: 1, role: 1 });
userSchema.index({ tenantId: 1, role: 1 });
userSchema.index({ tenantId: 1, isActive: 1 });
const cacheBuster = require('../utils/cacheBuster');
userSchema.plugin(cacheBuster);

module.exports = mongoose.model('User', userSchema);