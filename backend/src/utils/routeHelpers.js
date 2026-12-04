const { requestLogPath } = require('../utils/requestLogPath');
/**
 * Route helper utilities for standardized request handling.
 * Provides async error wrapping, validation, and response formatting.
 */

const { validationResult } = require('express-validator');
const { ValidationError } = require('./errors');
const logger = require('./logger');

/**
 * Wraps an async route handler to catch errors and pass them to the error handler.
 * Eliminates the need for try/catch blocks in every route.
 *
 * @param {Function} fn - Async route handler function
 * @returns {Function} Express middleware function
 *
 * @example
 * router.get('/events', handleAsync(async (req, res) => {
 *   const events = await eventService.getAll();
 *   res.json(events);
 * }));
 */
const handleAsync = (fn) => {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
};

/**
 * Validates the request using express-validator and throws ValidationError if invalid.
 * Should be called at the beginning of route handlers after validation middleware.
 *
 * @param {Request} req - Express request object
 * @throws {ValidationError} If validation fails
 *
 * @example
 * router.post('/events', [
 *   body('name').notEmpty(),
 *   body('date').isDate()
 * ], handleAsync(async (req, res) => {
 *   validateRequest(req);
 *   // ... rest of handler
 * }));
 */

/**
 * express-validator's errors.array() carries `value` -- the submitted input.
 * Returning it verbatim reflects whatever the caller sent (a rejected
 * password, a 2mb string) back in the 400 body. Everything except `value` is
 * kept, so consumers that read `msg` / `path` see no change.
 */
const safeValidationErrors = (errors) => errors.array().map(({ value, ...rest }) => rest);

const validateRequest = (req) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    const errorDetails = errors.array().map(err => ({
      field: err.path || err.param,
      message: err.msg
    }));
    throw new ValidationError('Validation failed', errorDetails);
  }
};

/**
 * Sends a standardized success response.
 *
 * @param {Response} res - Express response object
 * @param {*} data - Data to send in the response
 * @param {number} [statusCode=200] - HTTP status code
 * @param {string} [message] - Optional success message
 *
 * @example
 * successResponse(res, { event }, 201, 'Event created successfully');
 */
const successResponse = (res, data, statusCode = 200, message = null) => {
  const response = message ? { message, ...data } : data;
  res.status(statusCode).json(response);
};

// How long a guest is asked to wait for a photo whose edit is not there yet (seconds).
const EDIT_PENDING_RETRY_AFTER = '60';
// The error codes editPendingResponse answers.
const EDIT_UNAVAILABLE = ['EDIT_PENDING', 'EDIT_FAILED', 'EDIT_BUSY'];

/**
 * The answer for a photo that is not to be had for now: its edit is not
 * rendered yet, the render failed, or a crop that keeps failing keeps its
 * picture from guests. Later, never an original in its place.
 */
const editPendingResponse = (res, code = 'EDIT_PENDING') => {
  res.set({ 'Retry-After': EDIT_PENDING_RETRY_AFTER, 'Cache-Control': 'no-store' });
  return res.status(503).json({ error: 'This photo is being updated, try again later', code });
};

/**
 * Logs an error and sends a standardized error response of shape `{ error: <string> }`.
 *
 * @param {Response} res - Express response object
 * @param {Error|*} error - The caught error (logged, never sent to the client)
 * @param {number} [statusCode=500] - HTTP status code
 * @param {string} [publicMessage] - Message sent to the client; falls back to the error's message
 *
 * @example
 * } catch (error) {
 *   errorResponse(res, error, 500, 'Failed to fetch events');
 * }
 */
const errorResponse = (res, error, statusCode = 500, publicMessage) => {
  const message = publicMessage || (error instanceof Error ? error.message : String(error));
  const route = res.req ? `${res.req.method} ${requestLogPath(res.req.originalUrl)}` : null;
  logger.error(route ? `${route} - ${message}` : message, {
    error: error instanceof Error ? error.message : error,
    stack: error instanceof Error ? error.stack : undefined
  });
  // The image worker said "not now" (busy, unavailable, deadline): the same
  // request can succeed in a moment, so say that instead of a 500.
  if (require('../services/imageResourcePolicy').isTransient(error)) {
    res.set({ 'Retry-After': String(error.retryAfter || 5), 'Cache-Control': 'no-store' });
    return res.status(503).json({ error: 'Image processing is busy, try again shortly', code: error.code });
  }
  if (EDIT_UNAVAILABLE.includes(error?.code)) return editPendingResponse(res, error.code);
  // Deleted while its edit was rendered: gone.
  if (error?.code === 'PHOTO_GONE') {
    res.set('Cache-Control', 'no-store');
    return res.status(404).json({ error: 'Photo not found' });
  }
  res.status(statusCode).json({ error: message });
};

/**
 * Extracts pagination parameters from query string with defaults.
 *
 * @param {Request} req - Express request object
 * @param {Object} [defaults] - Default values
 * @param {number} [defaults.page=1] - Default page number
 * @param {number} [defaults.limit=20] - Default items per page
 * @param {number} [defaults.maxLimit=100] - Maximum allowed limit
 * @returns {{ page: number, limit: number, offset: number }}
 *
 * @example
 * const { page, limit, offset } = getPagination(req);
 * const events = await db('events').limit(limit).offset(offset);
 */
const getPagination = (req, defaults = {}) => {
  const { page: defaultPage = 1, limit: defaultLimit = 20, maxLimit = 100 } = defaults;

  let page = parseInt(req.query.page, 10) || defaultPage;
  let limit = parseInt(req.query.limit, 10) || defaultLimit;

  // Ensure valid values
  page = Math.max(1, page);
  limit = Math.min(Math.max(1, limit), maxLimit);

  const offset = (page - 1) * limit;

  return { page, limit, offset };
};

/**
 * Creates a paginated response with metadata.
 *
 * @param {*} data - Data array
 * @param {number} total - Total count of items
 * @param {number} page - Current page
 * @param {number} limit - Items per page
 * @returns {Object} Paginated response object
 *
 * @example
 * const events = await db('events').limit(limit).offset(offset);
 * const total = await db('events').count('* as count').first();
 * res.json(paginatedResponse(events, total.count, page, limit));
 */
const paginatedResponse = (data, total, page, limit) => {
  const totalPages = Math.ceil(total / limit);
  return {
    data,
    pagination: {
      page,
      limit,
      total,
      totalPages,
      hasMore: page < totalPages
    }
  };
};

module.exports = {
  handleAsync,
  validateRequest,
  safeValidationErrors,
  successResponse,
  errorResponse,
  editPendingResponse,
  EDIT_UNAVAILABLE,
  getPagination,
  paginatedResponse
};
