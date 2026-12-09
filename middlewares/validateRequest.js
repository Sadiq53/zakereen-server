/**
 * Validates request data (body, query, params) against Zod schemas.
 * Handles Express 5's read-only req.query getter cleanly via Object.defineProperty.
 * @param {Object} schemas - An object containing Zod schemas for body, query, and/or params.
 * @returns {Function} Express middleware function
 */
const validateRequest = (schemas) => (req, res, next) => {
    try {
        if (schemas.body) {
            req.body = schemas.body.parse(req.body ?? {});
        }
        if (schemas.query) {
            const parsedQuery = schemas.query.parse(req.query ?? {});
            Object.defineProperty(req, 'query', {
                value: parsedQuery,
                writable: true,
                enumerable: true,
                configurable: true,
            });
        }
        if (schemas.params) {
            req.params = schemas.params.parse(req.params ?? {});
        }
        next();
    } catch (error) {
        // Forward Zod errors to the global error handler
        next(error);
    }
};

module.exports = validateRequest;
