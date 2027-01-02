const { requestLogPath } = require('../utils/requestLogPath');
/**
 * Customer Authentication Middleware
 *
 * Verifies a 'customer' JWT issued by /api/customer/auth/login. Mirrors
 * adminAuth (same revocation, IP-log, password-change invalidation flow)
 * but operates on customer_accounts rather than admin_users — so an
 * admin token cannot pass as a customer and vice versa.
 *
 * Sets `req.customer` on success. `id` is always the customer account, also for
 * a contact's session, so ownership checks stay what they are; `contactId` and
 * `rights` say which login it is and what that login may do.
 */

const jwt = require('jsonwebtoken');
const sessionAccess = require('../services/sessionAccessService');
const logger = require('../utils/logger');
const { getCustomerTokenFromRequest } = require('../utils/tokenUtils');
const { HOLDER_RIGHTS, rightsOf } = require('../services/customerContactsService');

async function customerAuth(req, res, next) {
  try {
    const token = getCustomerTokenFromRequest(req);
    if (!token) {
      // Quiet by default — unauthenticated /api/customer/* requests are
      // normal (page polling, pre-login session probes). Bump to debug
      // for noisy investigations only.
      logger.debug('[customerAuth] no token on request', {
        url: requestLogPath(req.originalUrl),
        hasCookieHeader: !!req.headers?.cookie,
        cookieKeys: Object.keys(req.cookies || {}),
      });
      return res.status(401).json({ error: 'No token provided', code: 'NO_TOKEN' });
    }

    let decoded;
    try {
      decoded = jwt.verify(token, process.env.JWT_SECRET, {
        algorithms: ['HS256'],
        issuer: 'picpeak-auth',
      });
    } catch (err) {
      logger.warn('[customerAuth] jwt verification failed', {
        url: requestLogPath(req.originalUrl),
        errorName: err.name,
        errorMessage: err.message,
      });
      if (err.name === 'TokenExpiredError') {
        return res.status(401).json({ error: 'Token expired', code: 'TOKEN_EXPIRED' });
      }
      return res.status(401).json({ error: 'Invalid token', code: 'JWT_INVALID' });
    }

    const customer = await sessionAccess.customer(decoded);
    const requestIp = req.ip || req.connection?.remoteAddress;
    if (decoded.ip && requestIp && decoded.ip !== requestIp) {
      logger.info('customer session IP changed', { accountId: customer.id, tokenIp: decoded.ip, requestIp });
    }

    const person = customer.contact || customer;
    req.customer = {
      id: customer.id,
      contactId: customer.contact?.id ?? null,
      rights: customer.contact ? rightsOf(customer.contact) : HOLDER_RIGHTS,
      email: person.email,
      displayName: person.display_name,
      firstName: person.first_name,
      lastName: person.last_name,
      portalLanguage: person.portal_language ?? null,
      preferredLanguage: person.preferred_language || customer.preferred_language || 'en',
    };
    req.token = token;
    // CRM authorization here is the typed customer session plus the existing
    // per-document customer/action-token checks, not a photographer principal.
    const { withTrustedCrmAccess } = require('../database/crmAccess');
    withTrustedCrmAccess('authenticated customer capability', next);
  } catch (error) {
    logger.error('Customer auth middleware error:', error);
    res.status(error.statusCode || 401).json({
      error: error.isOperational ? error.message : 'Authentication failed',
      ...(error.isOperational && { code: error.code }),
    });
  }
}

/**
 * Optional server-side customer identity lookup for public/gallery routes.
 * Reads the signed HttpOnly customer JWT cookie (never req.body or email),
 * verifies HS256 + issuer + live session access, and returns the numeric
 * customer_account_id or null. Contacts whose `galleries` right is `'none'`
 * are treated as having no gallery customer session.
 *
 * @param {import('express').Request} req
 * @returns {Promise<number|null>}
 */
async function optionalCustomerAccountId(req) {
  try {
    const token = getCustomerTokenFromRequest(req);
    if (!token) return null;
    const decoded = jwt.verify(token, process.env.JWT_SECRET, {
      algorithms: ['HS256'],
      issuer: 'picpeak-auth',
    });
    const customer = await sessionAccess.customer(decoded);
    const rights = customer?.contact ? rightsOf(customer.contact) : HOLDER_RIGHTS;
    if (rights.galleries === 'none') return null;
    const id = Number(customer?.id);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
  } catch {
    return null;
  }
}

module.exports = { customerAuth, optionalCustomerAccountId };
