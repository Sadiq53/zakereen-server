const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const userClient = require('../models/users');
require('dotenv').config();
const { isAtLeast } = require('./validateUtils');
const { setContext } = require('./requestContext');
const logger = require('../utils/logger');

const hashPassword = async (plainPassword) => {
  try {
    const saltRounds = 10;
    return await bcrypt.hash(plainPassword, saltRounds);
  } catch (err) {
    logger.error('Error hashing password:', err);
    throw err;
  }
};

const validatePassword = async (enteredPassword, hashedPassword) => {
  return await bcrypt.compare(enteredPassword, hashedPassword);
};

/**
 * Generate a multi-tenant JWT token.
 * Payload includes sub (user _id), userid, tenantId, and role.
 */
const generateToken = (user) => {
  return jwt.sign(
    {
      sub: user._id.toString(),
      userid: user.userid,
      tenantId: user.tenantId ? user.tenantId.toString() : null,
      role: user.role,
    },
    process.env.JWT_SECRET,
    { expiresIn: '7d' }
  );
};

/**
 * Extract raw Bearer token from Authorization header.
 */
const extractToken = (req) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return null;
  }
  const token = authHeader.slice(7).trim();
  return token || null;
};

/**
 * Shared authentication middleware factory.
 * Verifies JWT, loads the user (excluding heavy attendence array),
 * optionally checks minimum role hierarchy, and populates request context.
 */
const createAuthMiddleware = ({ minRole = null, errorField = 'message', missingMsg = 'Authorization token is required.' } = {}) => {
  return async (req, res, next) => {
    const token = extractToken(req);
    if (!token) {
      return res.status(401).json({ [errorField]: missingMsg });
    }

    let decoded;
    try {
      decoded = jwt.verify(token, process.env.JWT_SECRET);
    } catch (error) {
      logger.warn({ err: error.message, name: error.name }, 'JWT verification failed');
      const msg = error.name === 'TokenExpiredError' ? 'Token expired.' : 'Invalid token.';
      return res.status(401).json({ [errorField]: msg });
    }

    try {
      const userid = String(decoded.userid);
      const user = await userClient.findOne({ userid }).select('-attendence');

      if (!user) {
        return res.status(401).json({ [errorField]: 'User not found.' });
      }

      if (user.isActive === false) {
        return res.status(403).json({
          [errorField]: 'Your account has been disabled. Please contact your Jamaat admin.',
        });
      }

      if (minRole && !isAtLeast(user.role, minRole)) {
        return res.status(403).json({ [errorField]: 'Access denied. Admin privileges required.' });
      }

      req.user = user;
      req.userId = userid; // backward compat
      req.decodedToken = decoded;
      setContext('userId', user._id.toString());
      if (user.tenantId) setContext('tenantId', user.tenantId.toString());
      next();
    } catch (error) {
      logger.error({ err: error }, 'Auth user lookup failed');
      return next(error);
    }
  };
};

const authAdmin = createAuthMiddleware({ minRole: 'admin', errorField: 'message' });
const authGroup = createAuthMiddleware({ minRole: 'groupadmin', errorField: 'message' });
const verifyToken = createAuthMiddleware({ minRole: null, errorField: 'error', missingMsg: 'Token is required.' });

module.exports = {
  hashPassword,
  validatePassword,
  generateToken,
  authAdmin,
  authGroup,
  verifyToken,
};
