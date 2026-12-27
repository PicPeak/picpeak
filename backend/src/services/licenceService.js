'use strict';

const PDFDocument = require('pdfkit');
const { db, logActivity } = require('../database/db');
const { livePhotos, applyPhotoVisibilityFilter, wherePhotoProcessed } = require('../utils/photoVisibility');
const { formatBoolean } = require('../utils/dbCompat');
const { parseBooleanInput } = require('../utils/parsers');
const { isUniqueViolation } = require('../utils/dbErrors');
const { ValidationError, NotFoundError, ForbiddenError, ConflictError } = require('../utils/errors');
const { seesAllEvents, managesAllEvents, canAccessEvent, canLinkCrmToEvent, scopeEventsListQuery } = require('../middleware/ownership');
const logger = require('../utils/logger');

const EXAMPLE_LEGAL_DISCLAIMER =
  'Example wording — review with a lawyer before commercial use. ' +
  'This licence covers copyright usage rights granted by the photographer/studio only; ' +
  'it does not include model releases, property releases, trademark clearances, or third-party rights unless explicitly agreed in writing.';

const EXAMPLE_OPTION_GROUPS = [
  {
    slug: 'usage-media',
    label: 'Usage / Media (Example)',
    description: 'Example criteria — review with a lawyer. Select the media channels where the images will be used.',
    selectionMode: 'multiple',
    isRequired: true,
    sortOrder: 10,
    isActive: true,
    options: [
      { key: 'editorial', label: 'Editorial / Press' },
      { key: 'website-social', label: 'Website & Organic Social Media' },
      { key: 'paid-digital', label: 'Paid Digital Advertising' },
      { key: 'print-brochures', label: 'Print / Brochures / Flyers' },
      { key: 'packaging', label: 'Packaging / Point of Sale' },
    ],
  },
  {
    slug: 'territory',
    label: 'Territory / Target Market (Example)',
    description:
      'Example criteria — review with a lawyer. For online use, territory refers to the intended target market (e.g. language, audience, campaign targeting) rather than technical geo-blocking.',
    selectionMode: 'single',
    isRequired: true,
    sortOrder: 20,
    isActive: true,
    options: [
      { key: 'single-country', label: 'Single Country (target market)' },
      { key: 'regional-eu', label: 'Europe / Regional (target market)' },
      { key: 'worldwide', label: 'Worldwide (target market)' },
    ],
  },
  {
    slug: 'duration',
    label: 'Duration (Example)',
    description: 'Example criteria — review with a lawyer. How long the granted usage rights remain valid.',
    selectionMode: 'single',
    isRequired: true,
    sortOrder: 30,
    isActive: true,
    options: [
      { key: '1-year', label: '1 Year', durationDays: 365 },
      { key: '2-years', label: '2 Years', durationDays: 730 },
      { key: '5-years', label: '5 Years', durationDays: 1825 },
      { key: 'perpetual', label: 'Unlimited / Perpetual', durationDays: null },
    ],
  },
  {
    slug: 'exclusivity',
    label: 'Exclusivity (Example)',
    description: 'Example criteria — review with a lawyer. Whether the studio may license the same images to others.',
    selectionMode: 'single',
    isRequired: false,
    sortOrder: 40,
    isActive: true,
    options: [
      { key: 'non-exclusive', label: 'Non-exclusive' },
      { key: 'category-exclusive', label: 'Category-exclusive' },
      { key: 'exclusive', label: 'Full exclusivity' },
    ],
  },
  {
    slug: 'permitted-users',
    label: 'Permitted Users (Example)',
    description: 'Example criteria — review with a lawyer. Who may exercise the licensed usage rights.',
    selectionMode: 'single',
    isRequired: false,
    sortOrder: 50,
    isActive: true,
    options: [
      { key: 'licensee-only', label: 'Licensee only (single entity)' },
      { key: 'licensee-agency', label: 'Licensee & agency / affiliates' },
      { key: 'licensee-partners', label: 'Licensee & named third-party partners' },
    ],
  },
];

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

function safeJsonParse(raw, fallback) {
  if (raw == null) return fallback;
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch (_) {
    return fallback;
  }
}

function slugifyGroup(input) {
  return String(input || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100);
}

function normalizeOptionsList(rawOptions) {
  if (!Array.isArray(rawOptions)) return [];
  const seen = new Set();
  const out = [];
  for (const item of rawOptions) {
    if (!item || typeof item !== 'object') continue;
    const label = String(item.label || '').trim();
    if (!label) continue;
    const key = slugifyGroup(item.key || label);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const entry = { key, label: label.slice(0, 200) };
    if (item.description && String(item.description).trim()) {
      entry.description = String(item.description).trim().slice(0, 500);
    }
    if (item.durationDays !== undefined && item.durationDays !== null && item.durationDays !== '') {
      const days = Number(item.durationDays);
      if (Number.isFinite(days) && days > 0) {
        entry.durationDays = Math.round(days);
      }
    }
    out.push(entry);
  }
  return out;
}

/**
 * Build a human-readable plain-language summary of a licence selection.
 * Deliberately contains NO pricing — quotes are priced individually by the studio.
 *
 * @param {Array<{ groupLabel?: string, groupSlug?: string, labels?: string[], options?: Array<{ label: string }> }>} selectedOptions
 * @param {number} photoCount
 * @returns {string}
 */
function buildPlainSummary(selectedOptions = [], photoCount = 0) {
  const count = Number.isFinite(Number(photoCount)) ? Math.max(0, Math.floor(Number(photoCount))) : 0;
  const lines = [];
  if (count > 0) {
    lines.push(`Images: ${count} ${count === 1 ? 'photo' : 'photos'}`);
  }
  if (Array.isArray(selectedOptions)) {
    for (const item of selectedOptions) {
      if (!item || typeof item !== 'object') continue;
      const groupName = String(item.groupLabel || item.label || item.groupSlug || '').trim();
      const optionLabels = Array.isArray(item.labels)
        ? item.labels.map((v) => String(v || '').trim()).filter(Boolean)
        : Array.isArray(item.options)
          ? item.options.map((o) => String(o?.label || o || '').trim()).filter(Boolean)
          : [];
      if (groupName && optionLabels.length > 0) {
        lines.push(`${groupName}: ${optionLabels.join(', ')}`);
      }
    }
  }
  return lines.join('\n');
}

/**
 * Compute expiry timestamp from start date and duration in days.
 * Returns null for perpetual / non-positive / missing duration.
 *
 * @param {Date|string|null|undefined} startsAt
 * @param {number|null|undefined} durationDays
 * @returns {Date|null}
 */
function computeExpiryDate(startsAt, durationDays) {
  if (durationDays === null || durationDays === undefined || durationDays === '') return null;
  const days = Number(durationDays);
  if (!Number.isFinite(days) || days <= 0) return null;
  const start = startsAt ? new Date(startsAt) : new Date();
  if (Number.isNaN(start.getTime())) return null;
  return new Date(start.getTime() + Math.round(days) * 24 * 60 * 60 * 1000);
}

/**
 * Format a licence number as LIC-YYYY-NNNN.
 *
 * @param {number} year
 * @param {number} sequence
 * @returns {string}
 */
function formatLicenceNumber(year, sequence) {
  const y = Number.isFinite(Number(year)) ? Math.floor(Number(year)) : new Date().getUTCFullYear();
  const seq = Number.isFinite(Number(sequence)) && Number(sequence) > 0 ? Math.floor(Number(sequence)) : 1;
  return `LIC-${y}-${String(seq).padStart(4, '0')}`;
}

function shapeOptionGroup(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    slug: row.slug,
    label: row.label,
    description: row.description || null,
    selectionMode: row.selection_mode === 'multiple' ? 'multiple' : 'single',
    isRequired: parseBooleanInput(row.is_required, false),
    sortOrder: Number(row.sort_order || 0),
    isActive: parseBooleanInput(row.is_active, true),
    options: safeJsonParse(row.options_json, []),
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null,
  };
}

function stripQuotedTermsFromNotes(adminNotes) {
  if (!adminNotes || typeof adminNotes !== 'string') return null;
  const cleaned = adminNotes
    .replace(/\n?\[quoted_terms_b64:[A-Za-z0-9+/=]+\]/g, '')
    .replace(/\n?\[quoted_terms:\{[\s\S]*?\}\]/g, '')
    .trim();
  return cleaned || null;
}

function shapeLicenceRequest(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    galleryId: row.gallery_id != null ? Number(row.gallery_id) : null,
    galleryName: row.gallery_name || null,
    gallerySlug: row.gallery_slug || null,
    customerAccountId: row.customer_account_id != null ? Number(row.customer_account_id) : null,
    requesterName: row.requester_name || null,
    requesterCompany: row.requester_company || null,
    requesterEmail: row.requester_email || null,
    photoIds: safeJsonParse(row.photo_ids_json, []),
    selectedOptions: safeJsonParse(row.selected_options_json, []),
    summaryText: row.summary_text || '',
    customerNote: row.customer_note || null,
    status: row.status || 'pending',
    quoteId: row.quote_id != null ? Number(row.quote_id) : null,
    adminNotes: stripQuotedTermsFromNotes(row.admin_notes),
    declinedReason: row.declined_reason || null,
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null,
  };
}

/**
 * Customer-safe projection of a licence request: omits internal adminNotes.
 */
function shapeCustomerLicenceRequest(row) {
  const shaped = shapeLicenceRequest(row);
  if (!shaped) return null;
  const { adminNotes: _omit, ...customerSafe } = shaped;
  return customerSafe;
}

function computeEffectiveLicenceStatus(row, now = new Date()) {
  const stored = row.status || 'active';
  if (stored !== 'active') return stored;
  if (row.expires_at) {
    const exp = new Date(row.expires_at);
    if (!Number.isNaN(exp.getTime()) && exp.getTime() < now.getTime()) {
      return 'expired';
    }
  }
  return 'active';
}

function shapeLicence(row, now = new Date()) {
  if (!row) return null;
  const effectiveStatus = computeEffectiveLicenceStatus(row, now);
  return {
    id: Number(row.id),
    licenceNumber: row.licence_number,
    licenceRequestId: row.licence_request_id != null ? Number(row.licence_request_id) : null,
    quoteId: row.quote_id != null ? Number(row.quote_id) : null,
    galleryId: row.gallery_id != null ? Number(row.gallery_id) : null,
    galleryName: row.gallery_name || null,
    gallerySlug: row.gallery_slug || null,
    customerAccountId: row.customer_account_id != null ? Number(row.customer_account_id) : null,
    renewedFromId: row.renewed_from_id != null ? Number(row.renewed_from_id) : null,
    licenseeName: row.licensee_name || null,
    licenseeCompany: row.licensee_company || null,
    licenseeEmail: row.licensee_email || null,
    photos: safeJsonParse(row.photo_snapshot_json, []),
    scope: safeJsonParse(row.scope_snapshot_json, []),
    licenceText: row.licence_text || '',
    priceCents: Number(row.price_cents || 0),
    currency: row.currency || 'EUR',
    startsAt: row.starts_at || null,
    expiresAt: row.expires_at || null,
    status: effectiveStatus,
    storedStatus: row.status || 'active',
    issuedAt: row.issued_at || null,
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null,
  };
}

async function insertAndGetId(trx, table, row) {
  const result = await trx(table).insert(row).returning('id');
  const first = Array.isArray(result) ? result[0] : result;
  return typeof first === 'object' && first !== null ? Number(first.id) : Number(first);
}

// ---------------------------------------------------------------------------
// Option Groups
// ---------------------------------------------------------------------------

const EXAMPLE_GROUPS_SEEDED_SETTING_KEY = 'licence_example_groups_seeded';

async function markExampleGroupsSeeded(nowIso) {
  try {
    const existingMarker = await db('app_settings')
      .where({ setting_key: EXAMPLE_GROUPS_SEEDED_SETTING_KEY })
      .first('setting_key');
    if (existingMarker) return;
    await db('app_settings').insert({
      setting_key: EXAMPLE_GROUPS_SEEDED_SETTING_KEY,
      setting_value: JSON.stringify(true),
      setting_type: 'licences',
      updated_at: nowIso,
    });
  } catch (err) {
    if (!isUniqueViolation(err)) {
      logger.warn('Could not persist licence_example_groups_seeded marker', { error: err.message });
    }
  }
}

async function ensureExampleOptionGroups() {
  try {
    const marker = await db('app_settings')
      .where({ setting_key: EXAMPLE_GROUPS_SEEDED_SETTING_KEY })
      .first('setting_value');
    if (marker) return false;
  } catch (_) {
    // If app_settings is unavailable in a minimal test mock, fall through to row check
  }

  const nowIso = new Date().toISOString();
  const existing = await db('licence_option_groups').first('id');
  if (existing) {
    await markExampleGroupsSeeded(nowIso);
    return false;
  }

  for (const group of EXAMPLE_OPTION_GROUPS) {
    try {
      await db('licence_option_groups').insert({
        slug: group.slug,
        label: group.label,
        description: group.description,
        selection_mode: group.selectionMode,
        is_required: formatBoolean(group.isRequired),
        sort_order: group.sortOrder,
        is_active: formatBoolean(group.isActive),
        options_json: JSON.stringify(group.options),
        created_at: nowIso,
        updated_at: nowIso,
      });
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
    }
  }
  await markExampleGroupsSeeded(nowIso);
  return true;
}

async function listOptionGroups({ activeOnly = false } = {}) {
  await ensureExampleOptionGroups();
  let query = db('licence_option_groups')
    .orderBy('sort_order', 'asc')
    .orderBy('id', 'asc');
  if (activeOnly) {
    query = query.where('is_active', formatBoolean(true));
  }
  const rows = await query;
  return rows.map(shapeOptionGroup);
}

async function createOptionGroup(payload = {}) {
  const label = String(payload.label || '').trim();
  if (!label) throw new ValidationError('Option group label is required');
  const slug = slugifyGroup(payload.slug || label);
  if (!slug) throw new ValidationError('Option group slug is required');

  const selectionMode = payload.selectionMode === 'multiple' ? 'multiple' : 'single';
  const options = normalizeOptionsList(payload.options);
  if (options.length === 0) {
    throw new ValidationError('At least one option choice is required');
  }

  const nowIso = new Date().toISOString();
  try {
    const id = await insertAndGetId(db, 'licence_option_groups', {
      slug,
      label: label.slice(0, 200),
      description: payload.description ? String(payload.description).trim().slice(0, 1000) : null,
      selection_mode: selectionMode,
      is_required: formatBoolean(Boolean(payload.isRequired)),
      sort_order: Number.isFinite(Number(payload.sortOrder)) ? Math.round(Number(payload.sortOrder)) : 0,
      is_active: formatBoolean(payload.isActive !== false),
      options_json: JSON.stringify(options),
      created_at: nowIso,
      updated_at: nowIso,
    });
    const row = await db('licence_option_groups').where({ id }).first();
    return shapeOptionGroup(row);
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw new ConflictError(`Option group with slug '${slug}' already exists`, 'slug');
    }
    throw err;
  }
}

async function updateOptionGroup(id, payload = {}) {
  const existing = await db('licence_option_groups').where({ id }).first();
  if (!existing) throw new NotFoundError('Licence option group', id);

  const updates = { updated_at: new Date().toISOString() };
  if (payload.label !== undefined) {
    const label = String(payload.label || '').trim();
    if (!label) throw new ValidationError('Option group label cannot be empty');
    updates.label = label.slice(0, 200);
  }
  if (payload.slug !== undefined) {
    const slug = slugifyGroup(payload.slug);
    if (!slug) throw new ValidationError('Option group slug cannot be empty');
    updates.slug = slug;
  }
  if (payload.description !== undefined) {
    updates.description = payload.description ? String(payload.description).trim().slice(0, 1000) : null;
  }
  if (payload.selectionMode !== undefined) {
    updates.selection_mode = payload.selectionMode === 'multiple' ? 'multiple' : 'single';
  }
  if (payload.isRequired !== undefined) {
    updates.is_required = formatBoolean(Boolean(payload.isRequired));
  }
  if (payload.sortOrder !== undefined) {
    const order = Number(payload.sortOrder);
    if (Number.isFinite(order)) updates.sort_order = Math.round(order);
  }
  if (payload.isActive !== undefined) {
    updates.is_active = formatBoolean(Boolean(payload.isActive));
  }
  if (payload.options !== undefined) {
    const options = normalizeOptionsList(payload.options);
    if (options.length === 0) {
      throw new ValidationError('At least one option choice is required');
    }
    updates.options_json = JSON.stringify(options);
  }

  try {
    await db('licence_option_groups').where({ id }).update(updates);
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw new ConflictError('An option group with that slug already exists', 'slug');
    }
    throw err;
  }
  const updated = await db('licence_option_groups').where({ id }).first();
  return shapeOptionGroup(updated);
}

async function deleteOptionGroup(id) {
  const existing = await db('licence_option_groups').where({ id }).first();
  if (!existing) throw new NotFoundError('Licence option group', id);
  await db('licence_option_groups').where({ id }).del();
  return { deleted: true, id: Number(id) };
}

// ---------------------------------------------------------------------------
// Licence Requests
// ---------------------------------------------------------------------------

async function assertAdminGalleryAccess(admin, galleryId, { write = false } = {}) {
  if (!admin) return;
  if (write ? managesAllEvents(admin) : seesAllEvents(admin)) return;
  if (!galleryId) {
    throw new ForbiddenError('Access denied');
  }
  const event = await db('events').where({ id: galleryId }).first();
  if (!event || !canAccessEvent(admin, event)) {
    throw new ForbiddenError('Access denied');
  }
}

async function createLicenceRequest({ gallery, viewer = null, customerAccountId = null, requester = {}, photoIds = [], selectedOptions = [], note = null }) {
  if (!gallery || !gallery.id) {
    throw new NotFoundError('Gallery');
  }
  if (!parseBooleanInput(gallery.allow_licence_requests, false)) {
    throw new ForbiddenError('Licence requests are not enabled for this gallery');
  }

  // Validate photoIds: 1..100 unique positive integers belonging to this gallery (visible, processed, live photos only)
  if (!Array.isArray(photoIds) || photoIds.length === 0) {
    throw new ValidationError('Select at least one photo to license');
  }
  const uniqueIds = [...new Set(photoIds.map((v) => Number(v)).filter((n) => Number.isInteger(n) && n > 0))];
  if (uniqueIds.length === 0) {
    throw new ValidationError('Select at least one valid photo to license');
  }
  if (uniqueIds.length > 100) {
    throw new ValidationError('You can request a licence for at most 100 photos at once');
  }

  const photoQuery = livePhotos(db)
    .where('photos.event_id', gallery.id)
    .whereIn('photos.id', uniqueIds);
  applyPhotoVisibilityFilter(photoQuery, viewer);
  wherePhotoProcessed(photoQuery);

  const liveRows = await photoQuery.select('photos.id', 'photos.filename', 'photos.original_filename');

  if (liveRows.length !== uniqueIds.length) {
    throw new ValidationError('One or more selected photos are not available in this gallery');
  }

  // Resolve requester identity (prefer verified customer account record when signed in)
  let requesterName = String(requester?.name || '').trim().slice(0, 200) || null;
  let requesterCompany = String(requester?.company || '').trim().slice(0, 200) || null;
  let requesterEmail = String(requester?.email || '').trim().slice(0, 255) || null;

  if (customerAccountId) {
    const account = await db('customer_accounts').where({ id: customerAccountId }).first();
    if (account) {
      if (!requesterName) {
        requesterName = account.display_name
          || [account.first_name, account.last_name].filter(Boolean).join(' ').trim()
          || account.email;
      }
      if (!requesterCompany && account.company_name) {
        requesterCompany = account.company_name;
      }
      if (!requesterEmail && account.email) {
        requesterEmail = account.email;
      }
    }
    if (requesterEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(requesterEmail)) {
      throw new ValidationError('A valid email address is required to submit a licence request');
    }
  } else {
    if (!requesterName) {
      throw new ValidationError('Your name is required to submit a licence request');
    }
    if (!requesterEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(requesterEmail)) {
      throw new ValidationError('A valid email address is required to submit a licence request');
    }
  }

  // Validate selected options against active option groups
  const activeGroups = await listOptionGroups({ activeOnly: true });
  const selectionMap = new Map();

  if (Array.isArray(selectedOptions)) {
    for (const entry of selectedOptions) {
      if (!entry || typeof entry !== 'object') continue;
      const slug = String(entry.groupSlug || entry.slug || '').trim();
      if (!slug) continue;
      const keys = Array.isArray(entry.optionKeys)
        ? entry.optionKeys
        : Array.isArray(entry.values)
          ? entry.values
          : entry.optionKey
            ? [entry.optionKey]
            : [];
      selectionMap.set(slug, [...new Set(keys.map((k) => String(k || '').trim()).filter(Boolean))]);
    }
  } else if (selectedOptions && typeof selectedOptions === 'object') {
    for (const [slug, val] of Object.entries(selectedOptions)) {
      const keys = Array.isArray(val) ? val : val ? [val] : [];
      selectionMap.set(slug, [...new Set(keys.map((k) => String(k || '').trim()).filter(Boolean))]);
    }
  }

  const snapshottedOptions = [];
  for (const group of activeGroups) {
    const chosenKeys = selectionMap.get(group.slug) || [];
    if (group.isRequired && chosenKeys.length === 0) {
      throw new ValidationError(`Please select an option for "${group.label}"`);
    }
    if (chosenKeys.length === 0) continue;

    if (group.selectionMode === 'single' && chosenKeys.length > 1) {
      throw new ValidationError(`Only one option may be selected for "${group.label}"`);
    }

    const byKey = new Map(group.options.map((o) => [o.key, o]));
    const resolvedChoices = [];
    for (const k of chosenKeys) {
      const match = byKey.get(k);
      if (!match) {
        throw new ValidationError(`Invalid option "${k}" for "${group.label}"`);
      }
      resolvedChoices.push({
        key: match.key,
        label: match.label,
        ...(match.durationDays !== undefined ? { durationDays: match.durationDays } : {}),
      });
    }

    snapshottedOptions.push({
      groupId: group.id,
      groupSlug: group.slug,
      groupLabel: group.label,
      selectionMode: group.selectionMode,
      options: resolvedChoices,
      labels: resolvedChoices.map((o) => o.label),
    });
  }

  const summaryText = buildPlainSummary(snapshottedOptions, uniqueIds.length);
  const cleanNote = note ? String(note).trim().slice(0, 2000) : null;
  const nowIso = new Date().toISOString();

  const id = await insertAndGetId(db, 'licence_requests', {
    gallery_id: gallery.id,
    customer_account_id: customerAccountId || null,
    requester_name: requesterName,
    requester_company: requesterCompany,
    requester_email: requesterEmail,
    photo_ids_json: JSON.stringify(uniqueIds),
    selected_options_json: JSON.stringify(snapshottedOptions),
    summary_text: summaryText,
    customer_note: cleanNote,
    status: 'pending',
    quote_id: null,
    admin_notes: null,
    declined_reason: null,
    created_at: nowIso,
    updated_at: nowIso,
  });

  try {
    await logActivity(
      'licence_request_created',
      {
        licenceRequestId: id,
        galleryId: gallery.id,
        photoCount: uniqueIds.length,
        customerAccountId: customerAccountId || null,
      },
      gallery.id,
      customerAccountId
        ? { type: 'customer', id: customerAccountId, name: requesterEmail || requesterName }
        : { type: 'guest', name: requesterEmail || requesterName || 'guest' },
    );
  } catch (err) {
    logger.warn('Failed to log licence_request_created activity', { error: err.message });
  }

  const created = await db('licence_requests as lr')
    .leftJoin('events as e', 'lr.gallery_id', 'e.id')
    .select('lr.*', 'e.event_name as gallery_name', 'e.slug as gallery_slug')
    .where('lr.id', id)
    .first();

  return shapeCustomerLicenceRequest(created);
}

async function listLicenceRequests({ status = null, galleryId = null, customerAccountId = null, admin = null, forCustomer = false } = {}) {
  let query = db('licence_requests as lr')
    .leftJoin('events as e', 'lr.gallery_id', 'e.id')
    .select('lr.*', 'e.event_name as gallery_name', 'e.slug as gallery_slug')
    .orderBy('lr.created_at', 'desc')
    .orderBy('lr.id', 'desc');

  if (status && status !== 'all') {
    query = query.where('lr.status', status);
  }
  if (galleryId) {
    query = query.where('lr.gallery_id', Number(galleryId));
  }
  if (customerAccountId) {
    query = query.where('lr.customer_account_id', Number(customerAccountId));
  }
  if (admin && !seesAllEvents(admin)) {
    query = query.whereIn('lr.gallery_id', function () {
      scopeEventsListQuery(this.select('events.id').from('events'), admin, 'events.created_by');
    });
  }

  const rows = await query;
  return rows.map(forCustomer ? shapeCustomerLicenceRequest : shapeLicenceRequest);
}

async function getLicenceRequestById(id, { admin = null } = {}) {
  const row = await db('licence_requests as lr')
    .leftJoin('events as e', 'lr.gallery_id', 'e.id')
    .select('lr.*', 'e.event_name as gallery_name', 'e.slug as gallery_slug')
    .where('lr.id', id)
    .first();

  if (!row) throw new NotFoundError('Licence request', id);
  if (admin) {
    await assertAdminGalleryAccess(admin, row.gallery_id);
  }
  return shapeLicenceRequest(row);
}

function extractDurationDaysFromScope(scope = []) {
  if (!Array.isArray(scope)) return null;
  for (const group of scope) {
    if (!group || !Array.isArray(group.options)) continue;
    for (const opt of group.options) {
      if (opt && opt.durationDays != null && Number.isFinite(Number(opt.durationDays)) && Number(opt.durationDays) > 0) {
        return Number(opt.durationDays);
      }
    }
  }
  return null;
}

async function assertAdminCanQuoteForGallery(admin, galleryId) {
  if (!admin) return;
  if (managesAllEvents(admin)) return;
  if (!galleryId) {
    throw new ForbiddenError('You do not have permission to quote this licence request');
  }
  const event = await db('events').where({ id: galleryId }).first('id', 'created_by');
  if (!event || !canLinkCrmToEvent(admin, event)) {
    throw new ForbiddenError('You do not have permission to link a quote to this gallery');
  }
}

async function createQuoteForRequest(
  requestId,
  { priceCents = 0, currency = 'EUR', startsAt = null, expiresAt = null, licenceText = null, adminNotes = null } = {},
  actor = null,
) {
  const row = await db('licence_requests').where({ id: requestId }).first();
  if (!row) throw new NotFoundError('Licence request', requestId);
  if (actor) {
    await assertAdminCanQuoteForGallery(actor, row.gallery_id);
  }
  if (row.status === 'accepted') {
    throw new ConflictError('This licence request has already been accepted');
  }

  const normalizedPriceCents = Number.isFinite(Number(priceCents)) && Number(priceCents) >= 0
    ? Math.round(Number(priceCents))
    : 0;
  const normalizedCurrency = String(currency || 'EUR').trim().toUpperCase().slice(0, 10) || 'EUR';
  const scope = safeJsonParse(row.selected_options_json, []);
  const photoIds = safeJsonParse(row.photo_ids_json, []);
  const summary = row.summary_text || buildPlainSummary(scope, photoIds.length);

  let quoteId = row.quote_id ? Number(row.quote_id) : null;
  let quoteCreated = false;
  let quoteWarning = null;

  if (row.customer_account_id && !quoteId) {
    try {
      const quoteService = require('./quoteService');
      const gallery = row.gallery_id ? await db('events').where({ id: row.gallery_id }).first() : null;
      const descriptionLines = [summary];
      if (startsAt) descriptionLines.push(`Starts: ${new Date(startsAt).toISOString().slice(0, 10)}`);
      if (expiresAt) descriptionLines.push(`Expires: ${new Date(expiresAt).toISOString().slice(0, 10)}`);
      if (licenceText) descriptionLines.push('', String(licenceText).trim());

      const createdQuoteId = await quoteService.createQuote(
        {
          customerAccountId: Number(row.customer_account_id),
          currency: normalizedCurrency,
          eventName: gallery?.event_name ? `Image Licence — ${gallery.event_name}` : 'Image Usage Licence',
          introText: `Image usage licence quote for request #${row.id}.`,
          outroText: licenceText ? String(licenceText).trim() : EXAMPLE_LEGAL_DISCLAIMER,
          internalNotes: adminNotes ? String(adminNotes).trim() : `Linked to licence request #${row.id}`,
          lineItems: [
            {
              position: 1,
              description: `Image Usage Licence (${photoIds.length} ${photoIds.length === 1 ? 'photo' : 'photos'})`,
              details_text: descriptionLines.filter(Boolean).join('\n'),
              quantity: 1,
              unit_price_minor: normalizedPriceCents,
            },
          ],
        },
        actor?.id || null,
      );
      if (createdQuoteId) {
        quoteId = Number(typeof createdQuoteId === 'object' ? createdQuoteId.id : createdQuoteId);
        quoteCreated = true;
      }
    } catch (err) {
      logger.warn('Could not create linked CRM quote for licence request; recording quote terms on request', {
        requestId: row.id,
        error: err.message,
      });
      quoteWarning = err && err.isOperational
        ? err.message
        : 'Could not create a linked CRM quote automatically; the quoted terms were saved on the request.';
    }
  }

  const quotedTermsMeta = {
    priceCents: normalizedPriceCents,
    currency: normalizedCurrency,
    startsAt: startsAt || null,
    expiresAt: expiresAt || null,
    licenceText: licenceText ? String(licenceText).trim() : null,
  };
  const notesParts = [];
  if (adminNotes && String(adminNotes).trim()) notesParts.push(String(adminNotes).trim());
  const encodedTerms = Buffer.from(JSON.stringify(quotedTermsMeta), 'utf8').toString('base64');
  notesParts.push(`[quoted_terms_b64:${encodedTerms}]`);

  await db('licence_requests')
    .where({ id: row.id })
    .update({
      status: 'quoted',
      quote_id: quoteId,
      admin_notes: notesParts.join('\n'),
      updated_at: new Date().toISOString(),
    });

  try {
    await logActivity(
      'licence_request_quoted',
      { licenceRequestId: row.id, quoteId, priceCents: normalizedPriceCents, currency: normalizedCurrency },
      row.gallery_id || null,
      actor ? { type: 'admin', id: actor.id, name: actor.username || actor.email } : null,
    );
  } catch (_) { /* non-fatal */ }

  const updated = await getLicenceRequestById(row.id);
  return { request: updated, quoteId, quoteCreated, ...(quoteWarning ? { quoteWarning } : {}) };
}

function parseQuotedTermsFromNotes(adminNotes) {
  if (!adminNotes || typeof adminNotes !== 'string') return null;
  const b64Match = adminNotes.match(/\[quoted_terms_b64:([A-Za-z0-9+/=]+)\]/);
  if (b64Match) {
    try {
      const decoded = Buffer.from(b64Match[1], 'base64').toString('utf8');
      return safeJsonParse(decoded, null);
    } catch (_) {
      return null;
    }
  }
  const legacyMatch = adminNotes.match(/\[quoted_terms:(\{[\s\S]*?\})\]/);
  if (!legacyMatch) return null;
  return safeJsonParse(legacyMatch[1], null);
}

async function declineLicenceRequest(requestId, reason = null, actor = null) {
  const row = await db('licence_requests').where({ id: requestId }).first();
  if (!row) throw new NotFoundError('Licence request', requestId);
  if (actor) {
    await assertAdminGalleryAccess(actor, row.gallery_id, { write: true });
  }
  if (row.status === 'accepted') {
    throw new ConflictError('An accepted licence request cannot be declined');
  }

  await db('licence_requests')
    .where({ id: row.id })
    .update({
      status: 'declined',
      declined_reason: reason ? String(reason).trim().slice(0, 1000) : null,
      updated_at: new Date().toISOString(),
    });

  try {
    await logActivity(
      'licence_request_declined',
      { licenceRequestId: row.id },
      row.gallery_id || null,
      actor ? { type: 'admin', id: actor.id, name: actor.username || actor.email } : null,
    );
  } catch (_) { /* non-fatal */ }

  return getLicenceRequestById(row.id);
}

// ---------------------------------------------------------------------------
// Frozen Image Licences & Renewals
// ---------------------------------------------------------------------------

async function nextLicenceNumber(trx = db) {
  const year = new Date().getUTCFullYear();
  const prefix = `LIC-${year}-`;
  const rows = await trx('image_licences')
    .where('licence_number', 'like', `${prefix}%`)
    .select('licence_number');

  let maxSeq = 0;
  for (const row of rows) {
    if (!row?.licence_number) continue;
    const suffix = String(row.licence_number).slice(prefix.length);
    if (/^\d+$/.test(suffix)) {
      const parsed = Number.parseInt(suffix, 10);
      if (Number.isSafeInteger(parsed) && parsed > maxSeq) {
        maxSeq = parsed;
      }
    }
  }
  return formatLicenceNumber(year, maxSeq + 1);
}

async function resolvePhotoSnapshots(photos, galleryId) {
  if (!Array.isArray(photos) || photos.length === 0) return [];
  // Already snapshotted objects with filename
  if (typeof photos[0] === 'object' && photos[0] !== null && (photos[0].filename || photos[0].originalFilename)) {
    return photos.map((p) => ({
      id: p.id != null ? Number(p.id) : null,
      filename: p.filename || p.originalFilename || `photo-${p.id}`,
      originalFilename: p.originalFilename || p.original_filename || p.filename || null,
    }));
  }
  const ids = [...new Set(photos.map((v) => Number(typeof v === 'object' ? v?.id : v)).filter((n) => Number.isInteger(n) && n > 0))];
  if (ids.length === 0) return [];

  let q = livePhotos(db)
    .whereIn('photos.id', ids)
    .select('photos.id', 'photos.filename', 'photos.original_filename');
  if (galleryId) {
    q = q.where('photos.event_id', galleryId);
  }
  const rows = await q;
  const byId = new Map(rows.map((r) => [Number(r.id), r]));
  return ids.map((id) => {
    const r = byId.get(id);
    return {
      id,
      filename: r?.filename || `photo-${id}`,
      originalFilename: r?.original_filename || r?.filename || `photo-${id}`,
    };
  });
}

async function issueFrozenLicence(
  {
    requestId = null,
    quoteId = null,
    galleryId = null,
    customerAccountId = null,
    licensee = {},
    photos = [],
    scope = [],
    licenceText = null,
    priceCents = 0,
    currency = 'EUR',
    startsAt = null,
    expiresAt,
    renewedFromId = null,
    allowExisting = false,
  },
  actor = null,
) {
  let requestRow = null;
  if (requestId) {
    requestRow = await db('licence_requests').where({ id: requestId }).first();
    if (!requestRow) throw new NotFoundError('Licence request', requestId);
  }

  const effectiveGalleryId = galleryId ?? requestRow?.gallery_id ?? null;
  if (actor) {
    await assertAdminGalleryAccess(actor, effectiveGalleryId, { write: true });
  }

  const effectiveCustomerId = customerAccountId ?? requestRow?.customer_account_id ?? null;
  const effectiveQuoteId = quoteId ?? requestRow?.quote_id ?? null;
  const quotedMeta = requestRow ? parseQuotedTermsFromNotes(requestRow.admin_notes) : null;

  const effectiveScope = Array.isArray(scope) && scope.length > 0
    ? scope
    : safeJsonParse(requestRow?.selected_options_json, []);

  const rawPhotos = Array.isArray(photos) && photos.length > 0
    ? photos
    : safeJsonParse(requestRow?.photo_ids_json, []);
  const photoSnapshot = await resolvePhotoSnapshots(rawPhotos, effectiveGalleryId);

  const effectiveStartsAt = startsAt
    ? new Date(startsAt)
    : quotedMeta?.startsAt
      ? new Date(quotedMeta.startsAt)
      : new Date();

  let effectiveExpiresAt = null;
  if (expiresAt !== undefined && expiresAt !== null && expiresAt !== '') {
    effectiveExpiresAt = new Date(expiresAt);
  } else if (expiresAt === undefined && quotedMeta?.expiresAt) {
    effectiveExpiresAt = new Date(quotedMeta.expiresAt);
  } else if (expiresAt === undefined) {
    const durationDays = extractDurationDaysFromScope(effectiveScope);
    effectiveExpiresAt = computeExpiryDate(effectiveStartsAt, durationDays);
  }

  const effectivePriceCents = priceCents !== undefined && priceCents !== null
    ? Math.max(0, Math.round(Number(priceCents) || 0))
    : Math.max(0, Math.round(Number(quotedMeta?.priceCents) || 0));

  const effectiveCurrency = String(currency || quotedMeta?.currency || 'EUR').trim().toUpperCase().slice(0, 10) || 'EUR';

  const baseText = (licenceText && String(licenceText).trim())
    || (quotedMeta?.licenceText && String(quotedMeta.licenceText).trim())
    || buildPlainSummary(effectiveScope, photoSnapshot.length);

  const finalLicenceText = baseText.includes('model release') || baseText.includes('copyright usage rights')
    ? baseText
    : `${baseText ? `${baseText}\n\n` : ''}${EXAMPLE_LEGAL_DISCLAIMER}`;

  const licenseeName = licensee?.name || requestRow?.requester_name || null;
  const licenseeCompany = licensee?.company || requestRow?.requester_company || null;
  const licenseeEmail = licensee?.email || requestRow?.requester_email || null;

  const nowIso = new Date().toISOString();
  const startsAtIso = effectiveStartsAt instanceof Date && !Number.isNaN(effectiveStartsAt.getTime())
    ? effectiveStartsAt.toISOString()
    : nowIso;
  const expiresAtIso = effectiveExpiresAt instanceof Date && !Number.isNaN(effectiveExpiresAt.getTime())
    ? effectiveExpiresAt.toISOString()
    : null;

  let reusedExisting = false;
  const createdId = await db.transaction(async (trx) => {
    const isPg = trx?.client?.config?.client === 'pg';
    if (requestRow) {
      const lockQ = trx('licence_requests').where({ id: requestRow.id });
      if (isPg && typeof lockQ.forUpdate === 'function') lockQ.forUpdate();
      await lockQ.first('id');
    }

    if (requestRow || effectiveQuoteId) {
      const existingQuery = trx('image_licences').where(function () {
        if (requestRow) this.where('licence_request_id', requestRow.id);
        if (effectiveQuoteId) {
          if (requestRow) this.orWhere('quote_id', effectiveQuoteId);
          else this.where('quote_id', effectiveQuoteId);
        }
      });
      const existing = await existingQuery.whereNot('status', 'revoked').first();
      if (existing) {
        if (!allowExisting) {
          throw new ConflictError('A licence has already been issued for this request');
        }
        if (requestRow && requestRow.status !== 'accepted') {
          await trx('licence_requests')
            .where({ id: requestRow.id })
            .update({ status: 'accepted', updated_at: nowIso });
        }
        reusedExisting = true;
        return Number(existing.id);
      }
    }

    let id = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const licenceNumber = await nextLicenceNumber(trx);
      try {
        const insertRow = {
          licence_number: licenceNumber,
          licence_request_id: requestRow ? requestRow.id : null,
          quote_id: effectiveQuoteId,
          gallery_id: effectiveGalleryId,
          customer_account_id: effectiveCustomerId,
          renewed_from_id: renewedFromId || null,
          licensee_name: licenseeName,
          licensee_company: licenseeCompany,
          licensee_email: licenseeEmail,
          photo_snapshot_json: JSON.stringify(photoSnapshot),
          scope_snapshot_json: JSON.stringify(effectiveScope),
          licence_text: finalLicenceText,
          price_cents: effectivePriceCents,
          currency: effectiveCurrency,
          starts_at: startsAtIso,
          expires_at: expiresAtIso,
          status: 'active',
          issued_at: nowIso,
          created_at: nowIso,
          updated_at: nowIso,
        };
        if (typeof trx.transaction === 'function') {
          // Use a savepoint so a unique-violation retry does not abort the outer PostgreSQL transaction (25P02).
          id = await trx.transaction(async (sp) => insertAndGetId(sp, 'image_licences', insertRow));
        } else {
          id = await insertAndGetId(trx, 'image_licences', insertRow);
        }
        break;
      } catch (err) {
        if (isUniqueViolation(err) && attempt < 4) {
          continue;
        }
        throw err;
      }
    }

    if (requestRow && requestRow.status !== 'accepted') {
      await trx('licence_requests')
        .where({ id: requestRow.id })
        .update({ status: 'accepted', updated_at: nowIso });
    }

    return id;
  });

  if (!reusedExisting) {
    try {
      await logActivity(
        renewedFromId ? 'image_licence_renewed' : 'image_licence_issued',
        {
          licenceId: createdId,
          requestId: requestRow?.id || null,
          renewedFromId: renewedFromId || null,
          galleryId: effectiveGalleryId,
        },
        effectiveGalleryId,
        actor ? { type: 'admin', id: actor.id, name: actor.username || actor.email } : { type: 'system', name: 'licenceService' },
      );
    } catch (_) { /* non-fatal */ }
  }

  return getLicenceById(createdId);
}

async function freezeLicenceForAcceptedQuote(quoteId) {
  if (!quoteId) return null;
  const requestRow = await db('licence_requests').where({ quote_id: Number(quoteId) }).first();
  if (!requestRow) return null;

  // Idempotent: if an active licence is already issued for this quote or request, return existing frozen record
  const existing = await db('image_licences')
    .where(function () {
      this.where({ quote_id: Number(quoteId) }).orWhere({ licence_request_id: requestRow.id });
    })
    .whereNot('status', 'revoked')
    .first();
  if (existing) {
    if (requestRow.status !== 'accepted') {
      await db('licence_requests').where({ id: requestRow.id }).update({ status: 'accepted', updated_at: new Date().toISOString() });
    }
    return shapeLicence(existing);
  }

  const quote = await db('quotes').where({ id: Number(quoteId) }).first();
  const quotedMeta = parseQuotedTermsFromNotes(requestRow.admin_notes);

  return issueFrozenLicence({
    requestId: requestRow.id,
    quoteId: Number(quoteId),
    galleryId: requestRow.gallery_id,
    customerAccountId: requestRow.customer_account_id ?? quote?.customer_account_id ?? null,
    licensee: {
      name: requestRow.requester_name,
      company: requestRow.requester_company,
      email: requestRow.requester_email,
    },
    photos: safeJsonParse(requestRow.photo_ids_json, []),
    scope: safeJsonParse(requestRow.selected_options_json, []),
    licenceText: quotedMeta?.licenceText || quote?.outro_text || null,
    priceCents: quote?.total_amount_minor ?? quotedMeta?.priceCents ?? 0,
    currency: quote?.currency || quotedMeta?.currency || 'EUR',
    startsAt: quotedMeta?.startsAt || new Date().toISOString(),
    expiresAt: quotedMeta?.expiresAt ?? undefined,
    allowExisting: true,
  });
}

async function revokeLicenceForDeclinedQuote(quoteId) {
  if (!quoteId) return null;
  const nowIso = new Date().toISOString();
  const revokedCount = await db('image_licences')
    .where({ quote_id: Number(quoteId) })
    .whereNot('status', 'revoked')
    .update({ status: 'revoked', updated_at: nowIso });

  await db('licence_requests')
    .where({ quote_id: Number(quoteId) })
    .whereNot('status', 'declined')
    .update({ status: 'declined', updated_at: nowIso });

  return { revokedCount };
}

async function renewLicence(licenceId, payload = {}, actor = null) {
  const original = await db('image_licences').where({ id: licenceId }).first();
  if (!original) throw new NotFoundError('Image licence', licenceId);
  if (actor) {
    await assertAdminGalleryAccess(actor, original.gallery_id, { write: true });
  }

  const originalScope = safeJsonParse(original.scope_snapshot_json, []);
  const originalPhotos = safeJsonParse(original.photo_snapshot_json, []);

  // Default start: original expiry if in future, else now
  const now = new Date();
  let defaultStart = now;
  if (original.expires_at) {
    const origExp = new Date(original.expires_at);
    if (!Number.isNaN(origExp.getTime()) && origExp.getTime() > now.getTime()) {
      defaultStart = origExp;
    }
  }

  const startsAt = payload.startsAt ? new Date(payload.startsAt) : defaultStart;
  let expiresAt = payload.expiresAt !== undefined ? (payload.expiresAt ? new Date(payload.expiresAt) : null) : undefined;
  if (expiresAt === undefined && payload.durationDays) {
    expiresAt = computeExpiryDate(startsAt, payload.durationDays);
  }
  if (expiresAt === undefined) {
    const scopeDays = extractDurationDaysFromScope(originalScope);
    expiresAt = computeExpiryDate(startsAt, scopeDays || 365);
  }

  // Always create a NEW immutable record referencing original via renewed_from_id
  return issueFrozenLicence(
    {
      requestId: null,
      quoteId: payload.quoteId ?? null,
      galleryId: original.gallery_id,
      customerAccountId: original.customer_account_id,
      renewedFromId: Number(original.id),
      licensee: {
        name: payload.licenseeName ?? original.licensee_name,
        company: payload.licenseeCompany ?? original.licensee_company,
        email: payload.licenseeEmail ?? original.licensee_email,
      },
      photos: originalPhotos,
      scope: Array.isArray(payload.scope) && payload.scope.length > 0 ? payload.scope : originalScope,
      licenceText: payload.licenceText ?? original.licence_text,
      priceCents: payload.priceCents !== undefined ? payload.priceCents : original.price_cents,
      currency: payload.currency || original.currency,
      startsAt,
      expiresAt,
    },
    actor,
  );
}

async function listLicences({ status = null, expiringWithinDays = null, customerAccountId = null, galleryId = null, admin = null } = {}) {
  let query = db('image_licences as il')
    .leftJoin('events as e', 'il.gallery_id', 'e.id')
    .select('il.*', 'e.event_name as gallery_name', 'e.slug as gallery_slug')
    .orderBy('il.issued_at', 'desc')
    .orderBy('il.id', 'desc');

  if (customerAccountId != null) {
    query = query.where('il.customer_account_id', Number(customerAccountId));
  }
  if (galleryId != null) {
    query = query.where('il.gallery_id', Number(galleryId));
  }
  if (admin && !seesAllEvents(admin)) {
    query = query.whereIn('il.gallery_id', function () {
      scopeEventsListQuery(this.select('events.id').from('events'), admin, 'events.created_by');
    });
  }

  const rows = await query;
  const now = new Date();
  let shaped = rows.map((row) => shapeLicence(row, now));

  if (status && status !== 'all') {
    shaped = shaped.filter((item) => item.status === status);
  }

  if (expiringWithinDays != null && expiringWithinDays !== '') {
    const days = Number(expiringWithinDays);
    if (Number.isFinite(days) && days > 0) {
      const cutoff = now.getTime() + days * 24 * 60 * 60 * 1000;
      shaped = shaped.filter((item) => {
        if (item.status !== 'active' || !item.expiresAt) return false;
        const expMs = new Date(item.expiresAt).getTime();
        return !Number.isNaN(expMs) && expMs >= now.getTime() && expMs <= cutoff;
      });
    }
  }

  return shaped;
}

async function getLicenceById(id, { admin = null, customerAccountId = null } = {}) {
  const row = await db('image_licences as il')
    .leftJoin('events as e', 'il.gallery_id', 'e.id')
    .select('il.*', 'e.event_name as gallery_name', 'e.slug as gallery_slug')
    .where('il.id', id)
    .first();

  if (!row) throw new NotFoundError('Image licence', id);
  if (customerAccountId != null && Number(row.customer_account_id) !== Number(customerAccountId)) {
    throw new NotFoundError('Image licence', id);
  }
  if (admin) {
    await assertAdminGalleryAccess(admin, row.gallery_id);
  }
  return shapeLicence(row);
}

// ---------------------------------------------------------------------------
// PDF Confirmation Renderer
// ---------------------------------------------------------------------------

function formatMoney(priceCents, currency = 'EUR') {
  const amount = (Number(priceCents || 0) / 100).toFixed(2);
  return `${currency} ${amount}`;
}

function formatDateIso(value) {
  if (!value) return 'Unlimited / Perpetual';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return d.toISOString().slice(0, 10);
}

/**
 * Render a frozen licence confirmation PDF as a Buffer.
 *
 * @param {object} licence - Shaped licence object from shapeLicence / getLicenceById
 * @param {{ studioName?: string }} [opts]
 * @returns {Promise<Buffer>}
 */
function renderLicenceConfirmationPdf(licence, { studioName = 'Photography Studio' } = {}) {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ size: 'A4', margin: 50, info: { Title: `Licence ${licence.licenceNumber || ''}` } });
      const chunks = [];
      doc.on('data', (chunk) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      // Register Unicode-capable fonts (IBM Plex Sans when non-Latin/Unicode glyphs appear)
      const { registerFontsFor } = require('./pdf/fonts');
      const contentSample = [
        studioName,
        licence.galleryName,
        licence.licenseeName,
        licence.licenseeCompany,
        licence.licenceText,
      ].filter(Boolean).join(' ');
      const fonts = registerFontsFor(doc, {}, contentSample);
      if (fonts?.regular) doc.font(fonts.regular);

      // Header
      doc.fontSize(11).fillColor('#555555').text(String(studioName || 'Photography Studio'));
      doc.moveDown(0.3);
      doc.fontSize(20).fillColor('#111111').text('IMAGE USAGE LICENCE CONFIRMATION');
      doc.moveDown(0.4);
      doc.fontSize(10).fillColor('#444444')
        .text(`Licence Number: ${licence.licenceNumber || 'N/A'}`)
        .text(`Issued: ${formatDateIso(licence.issuedAt || licence.createdAt)}`)
        .text(`Status: ${String(licence.status || 'active').toUpperCase()}`);

      if (licence.galleryName) {
        doc.text(`Gallery: ${licence.galleryName}`);
      }
      if (licence.renewedFromId) {
        doc.text(`Renewal of Licence ID: #${licence.renewedFromId}`);
      }

      doc.moveDown(1);
      doc.moveTo(50, doc.y).lineTo(545, doc.y).strokeColor('#cccccc').stroke();
      doc.moveDown(0.8);

      // Licensee
      doc.fontSize(12).fillColor('#111111').text('Licensee');
      doc.moveDown(0.3);
      doc.fontSize(10).fillColor('#333333');
      if (licence.licenseeName) doc.text(`Name: ${licence.licenseeName}`);
      if (licence.licenseeCompany) doc.text(`Company: ${licence.licenseeCompany}`);
      if (licence.licenseeEmail) doc.text(`Email: ${licence.licenseeEmail}`);

      doc.moveDown(0.8);

      // Validity & Fee
      doc.fontSize(12).fillColor('#111111').text('Validity & Licence Fee');
      doc.moveDown(0.3);
      doc.fontSize(10).fillColor('#333333')
        .text(`Valid From: ${formatDateIso(licence.startsAt)}`)
        .text(`Valid Until: ${formatDateIso(licence.expiresAt)}`)
        .text(`Fee: ${formatMoney(licence.priceCents, licence.currency)}`);

      doc.moveDown(0.8);

      // Licensed Scope
      doc.fontSize(12).fillColor('#111111').text('Licensed Usage Scope');
      doc.moveDown(0.3);
      doc.fontSize(10).fillColor('#333333');
      const scopeList = Array.isArray(licence.scope) ? licence.scope : [];
      if (scopeList.length === 0) {
        doc.text('As specified in the licence terms below.');
      } else {
        for (const item of scopeList) {
          const groupLabel = item.groupLabel || item.groupSlug || 'Scope';
          const labels = Array.isArray(item.labels)
            ? item.labels.join(', ')
            : Array.isArray(item.options)
              ? item.options.map((o) => o.label || o).join(', ')
              : '';
          if (labels) {
            doc.text(`• ${groupLabel}: ${labels}`);
          }
        }
      }

      doc.moveDown(0.8);

      // Licensed Photos
      const photos = Array.isArray(licence.photos) ? licence.photos : [];
      doc.fontSize(12).fillColor('#111111').text(`Licensed Images (${photos.length})`);
      doc.moveDown(0.3);
      doc.fontSize(9.5).fillColor('#333333');
      if (photos.length === 0) {
        doc.text('No individual image filenames recorded.');
      } else {
        const displayLimit = 60;
        for (const p of photos.slice(0, displayLimit)) {
          const name = p.originalFilename || p.filename || `Photo #${p.id}`;
          doc.text(`• ${name}${p.id ? ` (ID: ${p.id})` : ''}`);
        }
        if (photos.length > displayLimit) {
          doc.text(`… and ${photos.length - displayLimit} additional licensed images.`);
        }
      }

      // Terms
      if (licence.licenceText) {
        doc.moveDown(0.8);
        doc.fontSize(12).fillColor('#111111').text('Licence Terms');
        doc.moveDown(0.3);
        doc.fontSize(9.5).fillColor('#333333').text(String(licence.licenceText), { lineGap: 2 });
      }

      // Legal Notice
      doc.moveDown(1);
      doc.moveTo(50, doc.y).lineTo(545, doc.y).strokeColor('#cccccc').stroke();
      doc.moveDown(0.6);
      doc.fontSize(8.5).fillColor('#666666').text(
        'Important Notice: This confirmation records copyright usage rights granted by the studio only. ' +
        'Model releases, property releases, trademark permissions, and other third-party clearances are separate and not included unless expressly stated in writing.',
        { lineGap: 2 },
      );

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

module.exports = {
  EXAMPLE_OPTION_GROUPS,
  EXAMPLE_LEGAL_DISCLAIMER,
  buildPlainSummary,
  computeExpiryDate,
  formatLicenceNumber,
  shapeCustomerLicenceRequest,
  ensureExampleOptionGroups,
  listOptionGroups,
  createOptionGroup,
  updateOptionGroup,
  deleteOptionGroup,
  createLicenceRequest,
  listLicenceRequests,
  getLicenceRequestById,
  createQuoteForRequest,
  declineLicenceRequest,
  issueFrozenLicence,
  freezeLicenceForAcceptedQuote,
  revokeLicenceForDeclinedQuote,
  renewLicence,
  listLicences,
  getLicenceById,
  renderLicenceConfirmationPdf,
};
