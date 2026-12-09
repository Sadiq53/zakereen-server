const express = require('express');
const router = express.Router();
const savedLocationController = require('../controllers/savedLocationController');
const { authAdmin } = require('../middlewares/auth');
const { resolveTenant } = require('../middlewares/resolveTenant');
const validateRequest = require('../middlewares/validateRequest');
const { createSavedLocationSchema } = require('../validators/savedLocationValidators');

router.get('/', authAdmin, resolveTenant, savedLocationController.getLocations);
router.post('/', authAdmin, resolveTenant, validateRequest({ body: createSavedLocationSchema }), savedLocationController.createLocation);
router.delete('/:id', authAdmin, resolveTenant, savedLocationController.deleteLocation);

module.exports = router;
