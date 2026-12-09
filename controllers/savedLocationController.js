const SavedLocation = require('../models/savedLocation');
const asyncHandler = require('express-async-handler');
const AppError = require('../utils/AppError');
const { resolveWriteTenant, tenantQuery } = require('../utils/tenantScope');

// GET /locations
exports.getLocations = asyncHandler(async (req, res) => {
    const locations = await SavedLocation.find(tenantQuery(req.tenantId)).sort({ name: 1 });
    res.status(200).json(locations);
});

// POST /locations
exports.createLocation = asyncHandler(async (req, res) => {
    const { name, address, latitude, longitude } = req.body;
    const targetTenantId = resolveWriteTenant(req);

    if (!targetTenantId) {
        throw new AppError('Tenant ID is required to create a saved location.', 400);
    }

    const location = await SavedLocation.create({
        tenantId: targetTenantId,
        name,
        address,
        latitude,
        longitude,
        createdBy: req.user._id,
    });

    res.status(201).json(location);
});

// DELETE /locations/:id
exports.deleteLocation = asyncHandler(async (req, res) => {
    const { id } = req.params;
    const deleted = await SavedLocation.findOneAndDelete(tenantQuery(req.tenantId, { _id: id }));

    if (!deleted) {
        throw new AppError('Saved location not found', 404);
    }

    res.status(200).json({ success: true, message: 'Saved location deleted' });
});
