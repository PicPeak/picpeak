'use strict';

const jwt = require('jsonwebtoken');
const { setFeatureFlags, buildRouteApp } = require('../integration/helpers/crmDb');

let eventSeq = 0;

/**
 * Extract a numeric primary key from a knex `.insert().returning('id')` result
 * on either PostgreSQL (`[{ id }]` / `[id]`) or SQLite (`[id]`).
 */
function idOf(insertResult) {
  const first = Array.isArray(insertResult) ? insertResult[0] : insertResult;
  const raw = typeof first === 'object' && first !== null ? first.id : first;
  if (raw === null || raw === undefined || raw === '') {
    throw new Error(`Could not extract inserted ID from ${JSON.stringify(insertResult)}`);
  }
  const id = Number(raw);
  if (!Number.isFinite(id)) {
    throw new Error(`Could not extract numeric inserted ID from ${JSON.stringify(insertResult)}`);
  }
  return id;
}

/**
 * Insert an `events` row with sensible defaults for backend tests.
 * Returns the inserted numeric `id` (use `overrides` to customize any column).
 */
async function seedEvent(db, overrides = {}) {
  eventSeq += 1;
  const slug = overrides.slug || `test-event-${eventSeq}`;
  const shareToken = overrides.share_token || `${slug}-share`;
  const row = {
    slug,
    event_type: 'wedding',
    event_name: `Test Event ${eventSeq}`,
    event_date: '2026-08-01',
    host_email: 'host@example.com',
    admin_email: 'admin@example.com',
    password_hash: 'x',
    share_link: `/gallery/${slug}/share`,
    share_token: shareToken,
    expires_at: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString(),
    is_active: true,
    is_archived: false,
    is_draft: false,
    created_at: new Date().toISOString(),
    ...overrides,
  };
  const inserted = await db('events').insert(row).returning('id');
  return idOf(inserted);
}

/** Return an Authorization header object for a bearer token. */
function bearerHeader(token) {
  return { Authorization: `Bearer ${token}` };
}

/** Sign a gallery JWT matching picpeak-auth's issuer/type contract. */
function signGalleryToken(eventId, eventSlug, extra = {}, options = {}) {
  return jwt.sign(
    { eventId, eventSlug, type: 'gallery', ...extra },
    options.secret || process.env.JWT_SECRET,
    { expiresIn: options.expiresIn || '1h', issuer: 'picpeak-auth' },
  );
}

/** Sign a guest JWT matching picpeak-auth's issuer/type contract. */
function signGuestToken(guestId, eventId, extra = {}, options = {}) {
  return jwt.sign(
    { type: 'guest', guestId, eventId, ...extra },
    options.secret || process.env.JWT_SECRET,
    { expiresIn: options.expiresIn || '1h', issuer: 'picpeak-auth' },
  );
}

module.exports = {
  idOf,
  seedEvent,
  bearerHeader,
  signGalleryToken,
  signGuestToken,
  setFeatureFlags,
  buildApp: buildRouteApp,
};
