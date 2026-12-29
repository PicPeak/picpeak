'use strict';

/**
 * Album drafts application service (#2251).
 *
 * Manages timestamp-first draft creation, bounded generation jobs,
 * append-only versioned revisions (so regeneration and retries never overwrite
 * manual edits or approval history), explicit publication, authenticated
 * client review notes, and exact-version approval with live source-freshness
 * invalidation.
 */

const crypto = require('crypto');
const { AppError, NotFoundError } = require('../../utils/errors');
const {
  livePhotos,
  applyPhotoVisibilityFilter,
  wherePhotoProcessed,
  whereNotVideo,
} = require('../../utils/photoVisibility');
const {
  FORMAT_PRESETS,
  DEFAULT_MAX_CROP,
  adaptSpreads,
  chooseCoverPhoto,
} = require('./layoutEngine');
const { STRATEGY_VERSION } = require('./timestampSelection');
const { validateSpreads, preflightRevisionMetadata } = require('./validation');
const {
  canonicalSha256,
  buildSourceManifest,
  computeDesignSha256,
  computeApprovalSha256,
  evaluateSourceFreshness,
} = require('./identity');

const ACTIVE_JOB_STATUSES = ['queued', 'running'];
const MAX_PHOTO_ID = 2147483647;
const MAX_COMMENT_LENGTH = 2000;
const MAX_COMMENTS_PER_DRAFT = 200;
const PHOTO_SELECT_COLS = [
  'photos.id',
  'photos.event_id',
  'photos.filename',
  'photos.original_filename',
  'photos.width',
  'photos.height',
  'photos.captured_at',
  'photos.captured_at_wall',
  'photos.favorite_count',
  'photos.category_id',
  'photos.sort_order',
  'photos.size_bytes',
  'photos.content_sha256',
  'photos.rendition_version',
  'photos.edit_applied_rev',
  'photos.visibility',
  'photos.deleted_at',
];

const parseJson = (raw, fallback) => {
  if (raw === null || raw === undefined || raw === '') return fallback;
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
};

const isUniqueViolation = (err) => (
  ['23505', 'SQLITE_CONSTRAINT', 'SQLITE_CONSTRAINT_UNIQUE'].includes(err?.code)
  || /UNIQUE constraint failed|duplicate key value/i.test(err?.message || '')
);

/**
 * Canonical eligible photo query matching `albumProducts/photos.js`:
 * guest visibility, live (not trashed), processed, not video, not moderated.
 */
function eligiblePhotosQuery(conn, eventId) {
  return whereNotVideo(
    wherePhotoProcessed(
      applyPhotoVisibilityFilter(livePhotos(conn).where('photos.event_id', eventId), 'guest'),
    ),
  ).whereNull('photos.moderation_status');
}

async function countEligiblePhotos(conn, eventId) {
  const row = await eligiblePhotosQuery(conn, eventId).count('* as count').first();
  return Number(row?.count || 0);
}

async function loadEligiblePhotosByIds(conn, eventId, photoIds) {
  const uniqueIds = [...new Set((photoIds || []).map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0))];
  if (!uniqueIds.length) return new Map();
  const byId = new Map();
  const chunkSize = 500;
  for (let i = 0; i < uniqueIds.length; i += chunkSize) {
    const chunk = uniqueIds.slice(i, i + chunkSize);
    const rows = await eligiblePhotosQuery(conn, eventId)
      .whereIn('photos.id', chunk)
      .select(PHOTO_SELECT_COLS);
    for (const r of rows) byId.set(String(r.id), r);
  }
  return byId;
}

function collectRevisionPhotoIds(revisions) {
  const ids = [];
  for (const rev of revisions) {
    if (!rev) continue;
    for (const idStr of Object.keys(rev.sourceManifest || {})) {
      const id = Number(idStr);
      if (Number.isInteger(id) && id > 0) ids.push(id);
    }
    for (const sp of rev.spreads || []) {
      for (const slot of sp?.slots || []) {
        const id = Number(slot?.photoId);
        if (Number.isInteger(id) && id > 0) ids.push(id);
      }
    }
  }
  return ids;
}

async function loadEligiblePhotos(conn, eventId) {
  const hasCategories = await conn.schema.hasTable('photo_categories');
  const query = eligiblePhotosQuery(conn, eventId);
  if (hasCategories) {
    query.leftJoin('photo_categories', 'photo_categories.id', 'photos.category_id');
    query.select([...PHOTO_SELECT_COLS, 'photo_categories.name as category_name']);
  } else {
    query.select(PHOTO_SELECT_COLS);
  }
  const hasSortOrder = await conn.schema.hasColumn('photos', 'sort_order');
  if (hasSortOrder) {
    query.orderByRaw('CASE WHEN photos.sort_order IS NULL THEN 1 ELSE 0 END');
    query.orderBy('photos.sort_order', 'asc');
  }
  query.orderBy('photos.captured_at', 'asc');
  query.orderBy('photos.filename', 'asc');
  query.orderBy('photos.id', 'asc');
  const rows = await query;
  const byId = new Map(rows.map((r) => [String(r.id), r]));
  return { rows, byId };
}

function normalizePhotoIdList(ids, fieldName) {
  if (ids === undefined || ids === null) return [];
  if (!Array.isArray(ids)) throw new AppError(`${fieldName} must be an array of photo IDs`, 400);
  const out = [];
  const seen = new Set();
  for (const raw of ids) {
    const id = Number(raw);
    if (!Number.isInteger(id) || id < 1 || id > MAX_PHOTO_ID) {
      throw new AppError(`${fieldName} contains an invalid photo ID`, 400);
    }
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function toCm(value, unit) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  if (unit === 'mm') return n / 10;
  if (unit === 'in') return n * 2.54;
  return n;
}

function dimensionsToSpreadSpec(rawWidth, rawHeight, unit = 'cm') {
  const w = toCm(rawWidth, unit);
  const h = toCm(rawHeight, unit);
  if (!w || !h) return null;
  // Preserve explicit (width, height) order so closed landscape books like
  // 30x22 cm are NOT swapped to portrait. Double width only when closed (< 1.8).
  const openW = (w / h) >= 1.8 ? w : w * 2;
  const openH = h;
  const ratio = Math.round((openW / openH) * 100) / 100;
  if (ratio < 1.1 || ratio > 4.0) return null;
  return {
    widthCm: Math.round(openW * 100) / 100,
    heightCm: Math.round(openH * 100) / 100,
    spreadRatio: ratio,
  };
}

function parseDimensionsCm(label) {
  if (typeof label !== 'string') return null;
  const match = /(\d+(?:\.\d+)?)\s*[×xX]\s*(\d+(?:\.\d+)?)(?:\s*(mm|cm|in))?/.exec(label);
  if (!match) return null;
  return dimensionsToSpreadSpec(Number(match[1]), Number(match[2]), match[3] || 'cm');
}

function extractStructuredSizeFromSelection(selection) {
  if (!selection || typeof selection !== 'object') return null;
  if (Array.isArray(selection.attributes)) {
    for (const attr of selection.attributes) {
      for (const opt of attr?.options || []) {
        if (opt?.width != null && opt?.height != null && opt?.unit) {
          const spec = dimensionsToSpreadSpec(opt.width, opt.height, opt.unit);
          if (spec) return spec;
        }
      }
    }
  }
  return null;
}

function shapeForRatio(ratio) {
  if (ratio >= 2.25) return 'landscape';
  if (ratio <= 1.72) return 'portrait';
  return 'square';
}

function normalizeFormatSpec(input, fallback = FORMAT_PRESETS.landscape) {
  if (!input) return { ...fallback };
  if (typeof input === 'string' && FORMAT_PRESETS[input]) {
    return { ...FORMAT_PRESETS[input] };
  }
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new AppError('Invalid format specification', 400);
  }
  if (typeof input.shape === 'string' && FORMAT_PRESETS[input.shape] && !input.spreadRatio) {
    return { ...FORMAT_PRESETS[input.shape], ...(input.linkedOfferId ? { linkedOfferId: input.linkedOfferId } : {}) };
  }
  const spreadRatio = Number(input.spreadRatio);
  if (!Number.isFinite(spreadRatio) || spreadRatio < 1.1 || spreadRatio > 4.0) {
    throw new AppError('spreadRatio must be between 1.1 and 4.0', 400);
  }
  const shape = typeof input.shape === 'string' && FORMAT_PRESETS[input.shape]
    ? input.shape
    : shapeForRatio(spreadRatio);
  const spec = {
    shape,
    spreadRatio: Math.round(spreadRatio * 100) / 100,
    label: typeof input.label === 'string' && input.label.trim()
      ? input.label.trim().slice(0, 80)
      : `${FORMAT_PRESETS[shape].label.split(' (')[0]} (${spreadRatio.toFixed(2)}:1)`,
  };
  if (Number(input.widthCm) > 0 && Number(input.heightCm) > 0) {
    spec.widthCm = Number(input.widthCm);
    spec.heightCm = Number(input.heightCm);
  }
  if (typeof input.linkedOfferId === 'string' && input.linkedOfferId.trim()) {
    spec.linkedOfferId = input.linkedOfferId.trim();
  }
  return spec;
}

/**
 * Read-only lookup of a `#2222` event_album_products offer to derive spread
 * aspect ratio without modifying prices, quotes, or commercial snapshots.
 */
async function resolveLinkedOfferFormat(conn, eventId, offerId) {
  if (!offerId) return null;
  if (!(await conn.schema.hasTable('event_album_products'))) {
    throw new AppError('Album product offers are not available', 400);
  }
  const offer = await conn('event_album_products')
    .where({ id: offerId, event_id: eventId })
    .first('id', 'product_id', 'selection');
  if (!offer) {
    throw new NotFoundError('Linked album product offer');
  }
  let productName = null;
  if (offer.product_id && (await conn.schema.hasTable('album_product_catalogue'))) {
    const cat = await conn('album_product_catalogue').where({ id: 1 }).first('products');
    const products = parseJson(cat?.products, []);
    const matched = Array.isArray(products) ? products.find((p) => p?.id === offer.product_id) : null;
    productName = matched?.name || null;
  }
  const selection = parseJson(offer.selection, {}) || {};
  const structuredDims = extractStructuredSizeFromSelection(selection);
  const labelFallback = selection.model?.name
    || selection.product?.name
    || selection.sizeLabel
    || selection.formatLabel
    || productName;
  const dims = structuredDims || parseDimensionsCm(labelFallback) || parseDimensionsCm(productName);
  const displayLabel = selection.product?.name || productName;
  if (dims) {
    return {
      shape: shapeForRatio(dims.spreadRatio),
      spreadRatio: dims.spreadRatio,
      widthCm: dims.widthCm,
      heightCm: dims.heightCm,
      label: displayLabel ? `${displayLabel} (${dims.spreadRatio}:1)` : FORMAT_PRESETS[shapeForRatio(dims.spreadRatio)].label,
      linkedOfferId: offer.id,
    };
  }
  return {
    ...FORMAT_PRESETS.landscape,
    linkedOfferId: offer.id,
    label: displayLabel ? `${displayLabel} (2.67:1)` : FORMAT_PRESETS.landscape.label,
  };
}

function hydrateRevision(row) {
  if (!row) return null;
  return {
    id: row.id,
    draftId: row.draft_id,
    revisionNumber: Number(row.revision_number),
    parentRevisionId: row.parent_revision_id || null,
    sourceKind: row.source_kind,
    strategy: row.strategy,
    title: row.title || null,
    formatSpec: parseJson(row.format_spec_json, FORMAT_PRESETS.landscape),
    spreads: parseJson(row.spreads_json, []),
    coverPhotoId: row.cover_photo_id === null || row.cover_photo_id === undefined ? null : Number(row.cover_photo_id),
    coverCrop: parseJson(row.cover_crop_json, { focusX: 0.5, focusY: 0.5 }),
    sourceManifest: parseJson(row.source_manifest_json, {}),
    sourceManifestSha256: row.source_manifest_sha256,
    designSha256: row.design_sha256,
    generatorReport: parseJson(row.generator_report_json, null),
    isFrozen: Boolean(row.is_frozen),
    createdByAdminId: row.created_by_admin_id || null,
    createdAt: row.created_at,
  };
}

function hydrateJob(row) {
  if (!row) return null;
  return {
    id: row.id,
    draftId: row.draft_id,
    eventId: Number(row.event_id),
    status: row.status,
    strategy: row.strategy,
    dedupKey: row.dedup_key,
    params: parseJson(row.params_json, {}),
    attempts: Number(row.attempts || 0),
    resultRevisionId: row.result_revision_id || null,
    durationMs: row.duration_ms === null || row.duration_ms === undefined ? null : Number(row.duration_ms),
    error: row.error || null,
    createdAt: row.created_at,
    startedAt: row.started_at || null,
    finishedAt: row.finished_at || null,
  };
}

function hydrateApproval(row, liveRevision, freshness) {
  const matchesDesign = liveRevision
    && row.revision_id === liveRevision.id
    && row.design_sha256 === liveRevision.designSha256
    && row.source_manifest_sha256 === liveRevision.sourceManifestSha256;
  const fresh = Boolean(matchesDesign && freshness?.fresh);
  return {
    id: row.id,
    draftId: row.draft_id,
    revisionId: row.revision_id,
    designSha256: row.design_sha256,
    sourceManifestSha256: row.source_manifest_sha256,
    approvalSha256: row.approval_sha256,
    actorType: row.actor_type,
    actorName: row.actor_name || null,
    notes: row.notes || null,
    approvedAt: row.approved_at,
    status: fresh ? 'fresh' : 'stale',
    staleReason: fresh
      ? null
      : (!matchesDesign ? 'revision_changed' : 'sources_changed'),
  };
}

function hydrateComment(row) {
  return {
    id: row.id,
    draftId: row.draft_id,
    revisionId: row.revision_id,
    spreadId: row.spread_id || null,
    authorType: row.author_type,
    authorName: row.author_name || null,
    body: row.body,
    resolvedAt: row.resolved_at || null,
    createdAt: row.created_at,
  };
}

function computeApprovalStatus(draft, publishedRevision, approvals, freshness) {
  if (!approvals || approvals.length === 0) return 'none';
  if (!draft.published_revision_id || !publishedRevision) return 'stale';
  const latest = approvals[0];
  const matchesPublished = latest.revision_id === publishedRevision.id
    && latest.design_sha256 === publishedRevision.designSha256
    && latest.source_manifest_sha256 === publishedRevision.sourceManifestSha256;
  if (!matchesPublished) return 'stale';
  return freshness?.fresh ? 'approved' : 'stale';
}

function createService({ db, nudgeWorker = () => {}, logActivity = async () => {} }) {
  const nowIso = () => new Date().toISOString();

  async function requireDraft(eventId, draftId, conn = db) {
    const draft = await conn('album_drafts').where({ id: draftId, event_id: eventId }).first();
    if (!draft) throw new NotFoundError('Album draft');
    return draft;
  }

  async function listAvailableOffers(eventId) {
    if (!(await db.schema.hasTable('event_album_products'))) return [];
    const rows = await db('event_album_products')
      .where({ event_id: eventId })
      .orderBy('created_at', 'desc')
      .select('id', 'product_id', 'status');
    const names = new Map();
    if (rows.length && (await db.schema.hasTable('album_product_catalogue'))) {
      const cat = await db('album_product_catalogue').where({ id: 1 }).first('products');
      const products = parseJson(cat?.products, []);
      if (Array.isArray(products)) {
        for (const p of products) {
          if (p?.id && p?.name) names.set(p.id, p.name);
        }
      }
    }
    return rows.map((r) => ({ id: r.id, name: names.get(r.product_id) || 'Album offer', status: r.status }));
  }

  async function listForEvent(eventId) {
    const [eligiblePhotoCount, drafts, offers] = await Promise.all([
      countEligiblePhotos(db, eventId),
      db('album_drafts').where({ event_id: eventId }).orderBy('updated_at', 'desc'),
      listAvailableOffers(eventId),
    ]);

    const publishedIds = drafts.map((d) => d.published_revision_id).filter(Boolean);
    const currentIds = drafts.map((d) => d.current_revision_id).filter(Boolean);
    const revIds = [...new Set([...publishedIds, ...currentIds])];
    const revRows = revIds.length
      ? await db('album_draft_revisions').whereIn('id', revIds)
      : [];
    const revById = new Map(revRows.map((r) => [r.id, hydrateRevision(r)]));
    const publishedRevs = publishedIds.map((id) => revById.get(id)).filter(Boolean);
    const liveById = await loadEligiblePhotosByIds(db, eventId, collectRevisionPhotoIds(publishedRevs));

    const items = [];
    for (const draft of drafts) {
      const [latestJobRow, approvalRows] = await Promise.all([
        db('album_draft_jobs').where({ draft_id: draft.id }).orderBy('created_at', 'desc').first(),
        db('album_draft_approvals').where({ draft_id: draft.id }).orderBy('approved_at', 'desc'),
      ]);
      const currentRev = draft.current_revision_id ? revById.get(draft.current_revision_id) || null : null;
      const publishedRev = draft.published_revision_id ? revById.get(draft.published_revision_id) || null : null;
      const pubFreshness = publishedRev ? evaluateSourceFreshness(publishedRev, liveById) : null;
      const approvalStatus = computeApprovalStatus(draft, publishedRev, approvalRows, pubFreshness);
      items.push({
        id: draft.id,
        eventId: Number(draft.event_id),
        title: draft.title,
        linkedOfferId: draft.linked_offer_id || null,
        currentRevisionId: draft.current_revision_id || null,
        currentRevisionNumber: currentRev?.revisionNumber ?? null,
        spreadCount: currentRev ? currentRev.spreads.length : 0,
        photoCount: currentRev ? currentRev.spreads.reduce((sum, sp) => sum + sp.slots.length, 0) : 0,
        publishedRevisionId: draft.published_revision_id || null,
        publishedAt: draft.published_at || null,
        approvalStatus,
        activeJob: latestJobRow && ACTIVE_JOB_STATUSES.includes(latestJobRow.status) ? hydrateJob(latestJobRow) : null,
        updatedAt: draft.updated_at,
        createdAt: draft.created_at,
      });
    }

    return {
      eligiblePhotoCount,
      linkedOffers: offers,
      drafts: items,
    };
  }

  async function getDraft(eventId, draftId) {
    const draft = await requireDraft(eventId, draftId);
    const [{ rows: eligibleRows, byId: liveById }, revRows, jobRows, approvalRows, commentRows, offers] = await Promise.all([
      loadEligiblePhotos(db, eventId),
      db('album_draft_revisions').where({ draft_id: draft.id }).orderBy('revision_number', 'desc'),
      db('album_draft_jobs').where({ draft_id: draft.id }).orderBy('created_at', 'desc').limit(10),
      db('album_draft_approvals').where({ draft_id: draft.id }).orderBy('approved_at', 'desc'),
      db('album_draft_comments').where({ draft_id: draft.id }).orderBy('created_at', 'asc'),
      listAvailableOffers(eventId),
    ]);

    const currentRow = revRows.find((r) => r.id === draft.current_revision_id) || revRows[0] || null;
    const publishedRow = revRows.find((r) => r.id === draft.published_revision_id) || null;
    const currentRevision = hydrateRevision(currentRow);
    const publishedRevision = hydrateRevision(publishedRow);
    const currentPreflight = currentRevision
      ? preflightRevisionMetadata(currentRevision, liveById, currentRevision.formatSpec)
      : null;
    const publishedFreshness = publishedRevision
      ? evaluateSourceFreshness(publishedRevision, liveById)
      : null;
    const approvalStatus = computeApprovalStatus(draft, publishedRevision, approvalRows, publishedFreshness);

    const revisions = revRows.map((row) => ({
      id: row.id,
      revisionNumber: Number(row.revision_number),
      parentRevisionId: row.parent_revision_id || null,
      sourceKind: row.source_kind,
      strategy: row.strategy,
      spreadCount: parseJson(row.spreads_json, []).length,
      photoCount: parseJson(row.spreads_json, []).reduce((sum, sp) => sum + (sp.slots?.length || 0), 0),
      isFrozen: Boolean(row.is_frozen),
      isCurrent: row.id === draft.current_revision_id,
      isPublished: row.id === draft.published_revision_id,
      hasApproval: approvalRows.some((a) => a.revision_id === row.id),
      designSha256: row.design_sha256,
      createdAt: row.created_at,
    }));

    const availablePhotos = eligibleRows.map((p) => ({
      id: Number(p.id),
      filename: p.original_filename || p.filename,
      width: p.width === null || p.width === undefined ? null : Number(p.width),
      height: p.height === null || p.height === undefined ? null : Number(p.height),
      capturedAtWall: p.captured_at_wall || null,
      capturedAt: p.captured_at || null,
      favoriteCount: Number(p.favorite_count || 0),
      categoryName: p.category_name || null,
    }));

    return {
      draft: {
        id: draft.id,
        eventId: Number(draft.event_id),
        title: draft.title,
        linkedOfferId: draft.linked_offer_id || null,
        currentRevisionId: draft.current_revision_id || null,
        publishedRevisionId: draft.published_revision_id || null,
        publishedAt: draft.published_at || null,
        mustUsePhotoIds: parseJson(draft.must_use_photo_ids, []),
        excludedPhotoIds: parseJson(draft.excluded_photo_ids, []),
        approvalStatus,
        createdAt: draft.created_at,
        updatedAt: draft.updated_at,
      },
      currentRevision,
      preflight: currentPreflight,
      publishedFreshness,
      revisions,
      latestJob: jobRows[0] ? hydrateJob(jobRows[0]) : null,
      jobs: jobRows.map(hydrateJob),
      approvals: approvalRows.map((a) => hydrateApproval(a, publishedRevision, publishedFreshness)),
      comments: commentRows.map(hydrateComment),
      eligiblePhotoCount: eligibleRows.length,
      availablePhotos,
      linkedOffers: offers,
    };
  }

  async function createDraft(eventId, adminId, { title, linkedOfferId = null, formatPreset = 'landscape' } = {}) {
    const cleanTitle = typeof title === 'string' && title.trim() ? title.trim().slice(0, 120) : 'Album draft';
    let validOfferId = null;
    if (linkedOfferId) {
      const resolved = await resolveLinkedOfferFormat(db, eventId, linkedOfferId);
      validOfferId = resolved.linkedOfferId;
    } else if (formatPreset && !FORMAT_PRESETS[formatPreset]) {
      throw new AppError('Unknown format preset', 400);
    }

    const id = crypto.randomUUID();
    const ts = nowIso();
    await db('album_drafts').insert({
      id,
      event_id: eventId,
      title: cleanTitle,
      linked_offer_id: validOfferId,
      current_revision_id: null,
      published_revision_id: null,
      must_use_photo_ids: '[]',
      excluded_photo_ids: '[]',
      created_by_admin_id: adminId || null,
      created_at: ts,
      updated_at: ts,
    });
    return getDraft(eventId, id);
  }

  async function deleteDraft(eventId, draftId, adminId) {
    const draft = await requireDraft(eventId, draftId);
    await db.transaction(async (trx) => {
      // Explicit child deletes keep SQLite clean when FK cascades are off.
      await trx('album_draft_comments').where({ draft_id: draft.id }).del();
      await trx('album_draft_approvals').where({ draft_id: draft.id }).del();
      await trx('album_draft_jobs').where({ draft_id: draft.id }).del();
      await trx('album_draft_revisions').where({ draft_id: draft.id }).del();
      await trx('album_drafts').where({ id: draft.id, event_id: eventId }).del();
    });
    try {
      await logActivity('album_draft_deleted', { draftId: draft.id, title: draft.title }, eventId, { type: 'admin', id: adminId });
    } catch (_) { /* non-fatal */ }
    return { deleted: true };
  }

  async function enqueueGeneration(eventId, draftId, adminId, input = {}) {
    const draft = await requireDraft(eventId, draftId);
    const targetPhotos = input.targetPhotos === undefined ? 80 : Number(input.targetPhotos);
    if (!Number.isInteger(targetPhotos) || targetPhotos < 10 || targetPhotos > 100) {
      throw new AppError('targetPhotos must be an integer between 10 and 100', 400);
    }
    const photosPerSpread = input.photosPerSpread === undefined ? 3 : Number(input.photosPerSpread);
    if (!Number.isInteger(photosPerSpread) || photosPerSpread < 1 || photosPerSpread > 4) {
      throw new AppError('photosPerSpread must be an integer between 1 and 4', 400);
    }

    const { rows: eligibleRows, byId: liveById } = await loadEligiblePhotos(db, eventId);
    const seedFromFavorites = Boolean(input.seedFromFavorites);
    let mustUseIds = input.mustUsePhotoIds !== undefined
      ? normalizePhotoIdList(input.mustUsePhotoIds, 'mustUsePhotoIds')
      : parseJson(draft.must_use_photo_ids, []);
    const excludedIds = input.excludedPhotoIds !== undefined
      ? normalizePhotoIdList(input.excludedPhotoIds, 'excludedPhotoIds')
      : parseJson(draft.excluded_photo_ids, []);

    if (seedFromFavorites) {
      const favIds = eligibleRows
        .filter((p) => Number(p.favorite_count || 0) > 0)
        .map((p) => Number(p.id));
      mustUseIds = [...new Set([...mustUseIds, ...favIds])];
    }

    for (const id of mustUseIds) {
      if (!liveById.has(String(id))) {
        throw new AppError(`Must-use photo ${id} is not eligible in this gallery`, 400, 'PHOTO_UNAVAILABLE');
      }
    }
    for (const id of excludedIds) {
      if (!liveById.has(String(id))) {
        throw new AppError(`Excluded photo ${id} is not eligible in this gallery`, 400, 'PHOTO_UNAVAILABLE');
      }
    }

    const excludedSet = new Set(excludedIds);
    const effectiveMustUse = mustUseIds.filter((id) => !excludedSet.has(id));
    if (effectiveMustUse.length > targetPhotos) {
      throw new AppError(
        `There are more must-use photos (${effectiveMustUse.length}) than the target photo count (${targetPhotos}).`,
        400,
        'TOO_MANY_MUST_USE',
      );
    }

    let linkedOfferId = input.linkedOfferId !== undefined ? (input.linkedOfferId || null) : draft.linked_offer_id;
    let formatSpec;
    if (linkedOfferId) {
      formatSpec = await resolveLinkedOfferFormat(db, eventId, linkedOfferId);
    } else {
      formatSpec = normalizeFormatSpec(input.formatSpec || FORMAT_PRESETS.landscape);
    }

    const sourceSetHash = canonicalSha256(
      eligibleRows.map((p) => [
        Number(p.id),
        p.captured_at_wall || p.captured_at || null,
        p.width || null,
        p.height || null,
        p.content_sha256 || null,
        p.rendition_version ?? null,
        p.edit_applied_rev ?? null,
        p.sort_order ?? null,
      ]),
    );
    const groupByCategory = Boolean(input.groupByCategory);
    const params = {
      targetPhotos,
      photosPerSpread,
      formatSpec,
      mustUsePhotoIds: effectiveMustUse,
      excludedPhotoIds: excludedIds,
      groupByCategory,
      strategy: STRATEGY_VERSION,
    };
    const dedupKey = canonicalSha256({
      draftId: draft.id,
      sourceSetHash,
      formatSpec,
      strategy: STRATEGY_VERSION,
      targetPhotos,
      photosPerSpread,
      mustUsePhotoIds: [...effectiveMustUse].sort((a, b) => a - b),
      excludedPhotoIds: [...excludedIds].sort((a, b) => a - b),
      groupByCategory,
    });

    const ts = nowIso();
    await db('album_drafts').where({ id: draft.id }).update({
      linked_offer_id: linkedOfferId,
      must_use_photo_ids: JSON.stringify(effectiveMustUse),
      excluded_photo_ids: JSON.stringify(excludedIds),
      updated_at: ts,
    });

    const jobId = crypto.randomUUID();
    try {
      await db('album_draft_jobs').insert({
        id: jobId,
        draft_id: draft.id,
        event_id: eventId,
        status: 'queued',
        strategy: STRATEGY_VERSION,
        dedup_key: dedupKey,
        active_dedup_key: dedupKey,
        params_json: JSON.stringify(params),
        attempts: 0,
        requested_by_admin_id: adminId || null,
        created_at: ts,
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        const existing = await db('album_draft_jobs').where({ active_dedup_key: dedupKey }).first();
        if (existing) {
          nudgeWorker();
          return { job: hydrateJob(existing), deduplicated: true };
        }
      }
      throw err;
    }

    nudgeWorker();
    const created = await db('album_draft_jobs').where({ id: jobId }).first();
    return { job: hydrateJob(created), deduplicated: false };
  }

  async function getJob(eventId, draftId, jobId) {
    await requireDraft(eventId, draftId);
    const row = await db('album_draft_jobs').where({ id: jobId, draft_id: draftId, event_id: eventId }).first();
    if (!row) throw new NotFoundError('Generation job');
    return { job: hydrateJob(row) };
  }

  async function cancelJob(eventId, draftId, jobId) {
    await requireDraft(eventId, draftId);
    const row = await db('album_draft_jobs').where({ id: jobId, draft_id: draftId, event_id: eventId }).first();
    if (!row) throw new NotFoundError('Generation job');
    if (ACTIVE_JOB_STATUSES.includes(row.status)) {
      await db('album_draft_jobs').where({ id: row.id }).update({
        status: 'cancelled',
        active_dedup_key: null,
        claim: null,
        heartbeat: null,
        finished_at: nowIso(),
        error: 'Cancelled by photographer',
      });
    }
    const updated = await db('album_draft_jobs').where({ id: row.id }).first();
    return { job: hydrateJob(updated) };
  }

  async function saveManualEdit(eventId, draftId, adminId, input = {}) {
    const draft = await requireDraft(eventId, draftId);
    const mutationId = typeof input.mutationId === 'string' && input.mutationId.trim()
      ? input.mutationId.trim().slice(0, 64)
      : null;

    if (mutationId) {
      const existing = await db('album_draft_revisions')
        .where({ draft_id: draft.id, mutation_id: mutationId })
        .first();
      if (existing) {
        return { revision: hydrateRevision(existing), idempotentReplay: true };
      }
    }

    const { byId: liveById } = await loadEligiblePhotos(db, eventId);
    const validation = validateSpreads(input.spreads, liveById);
    if (!validation.valid) {
      throw new AppError(validation.errors[0] || 'Invalid draft layout', 400, 'VALIDATION_FAILED');
    }

    let validatedCoverCrop = null;
    if (input.coverCrop !== undefined && input.coverCrop !== null) {
      if (typeof input.coverCrop !== 'object' || Array.isArray(input.coverCrop)) {
        throw new AppError('coverCrop must be an object with focusX and focusY in [0, 1]', 400);
      }
      const fx = input.coverCrop.focusX === undefined ? 0.5 : Number(input.coverCrop.focusX);
      const fy = input.coverCrop.focusY === undefined ? 0.5 : Number(input.coverCrop.focusY);
      if (!Number.isFinite(fx) || !Number.isFinite(fy) || fx < 0 || fx > 1 || fy < 0 || fy > 1) {
        throw new AppError('coverCrop focusX and focusY must be finite numbers in [0, 1]', 400);
      }
      validatedCoverCrop = { focusX: fx, focusY: fy };
    }

    const ts = nowIso();
    let savedRow;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        savedRow = await db.transaction(async (trx) => {
          const draftQ = trx('album_drafts').where({ id: draft.id, event_id: eventId });
          if (trx.client.config.client === 'pg') draftQ.forUpdate();
          const freshDraft = await draftQ.first();
          if (!freshDraft) throw new NotFoundError('Album draft');

          const currentRow = freshDraft.current_revision_id
            ? await trx('album_draft_revisions').where({ id: freshDraft.current_revision_id }).first()
            : null;
          const currentNumber = currentRow ? Number(currentRow.revision_number) : 0;

          if (input.expectedRevisionNumber !== undefined && input.expectedRevisionNumber !== null) {
            if (Number(input.expectedRevisionNumber) !== currentNumber) {
              throw new AppError(
                'This draft changed in another tab. Reload before saving your edit.',
                409,
                'REVISION_CONFLICT',
              );
            }
          }

          const nextTitle = typeof input.title === 'string' && input.title.trim()
            ? input.title.trim().slice(0, 120)
            : (currentRow?.title || freshDraft.title);
          const formatSpec = input.formatSpec
            ? normalizeFormatSpec(input.formatSpec)
            : (currentRow ? parseJson(currentRow.format_spec_json, FORMAT_PRESETS.landscape) : FORMAT_PRESETS.landscape);
          const coverPhotoId = input.coverPhotoId !== undefined
            ? (input.coverPhotoId === null ? null : Number(input.coverPhotoId))
            : (currentRow?.cover_photo_id ?? null);
          if (coverPhotoId !== null && !liveById.has(String(coverPhotoId))) {
            throw new AppError('Cover photo is not available in this gallery', 400, 'PHOTO_UNAVAILABLE');
          }
          const coverCrop = validatedCoverCrop
            || (currentRow ? parseJson(currentRow.cover_crop_json, { focusX: 0.5, focusY: 0.5 }) : { focusX: 0.5, focusY: 0.5 });

          const maxRow = await trx('album_draft_revisions')
            .where({ draft_id: draft.id })
            .max('revision_number as maxRev')
            .first();
          const nextNumber = Number(maxRow?.maxRev || 0) + 1;

          const { manifest, manifestSha256 } = buildSourceManifest(validation.normalizedSpreads, coverPhotoId, liveById);
          const designSha256 = computeDesignSha256({
            title: nextTitle,
            formatSpec,
            spreads: validation.normalizedSpreads,
            coverPhotoId,
            coverCrop,
          });

          const revId = crypto.randomUUID();
          const insertRow = {
            id: revId,
            draft_id: draft.id,
            revision_number: nextNumber,
            parent_revision_id: currentRow?.id || null,
            source_kind: 'manual_edit',
            strategy: currentRow?.strategy || STRATEGY_VERSION,
            title: nextTitle,
            format_spec_json: JSON.stringify(formatSpec),
            spreads_json: JSON.stringify(validation.normalizedSpreads),
            cover_photo_id: coverPhotoId,
            cover_crop_json: JSON.stringify(coverCrop),
            source_manifest_json: JSON.stringify(manifest),
            source_manifest_sha256: manifestSha256,
            design_sha256: designSha256,
            generator_report_json: currentRow?.generator_report_json || null,
            mutation_id: mutationId,
            is_frozen: false,
            created_by_admin_id: adminId || null,
            created_at: ts,
          };
          await trx('album_draft_revisions').insert(insertRow);
          // Never overwrite published_revision_id or historical approvals!
          // Keep album_drafts.title frozen when an older published revision differs.
          const updateDraft = { current_revision_id: revId, updated_at: ts };
          if (!freshDraft.published_revision_id || freshDraft.published_revision_id === revId) {
            updateDraft.title = nextTitle;
          }
          await trx('album_drafts').where({ id: draft.id }).update(updateDraft);
          return insertRow;
        });
        break;
      } catch (err) {
        if (mutationId && isUniqueViolation(err)) {
          const existing = await db('album_draft_revisions')
            .where({ draft_id: draft.id, mutation_id: mutationId })
            .first();
          if (existing) {
            return { revision: hydrateRevision(existing), idempotentReplay: true };
          }
        }
        if (attempt < 3 && isUniqueViolation(err)) continue;
        throw err;
      }
    }

    return { revision: hydrateRevision(savedRow), idempotentReplay: false };
  }

  async function reflowRevision(eventId, draftId, revisionId, adminId, { targetFormatSpec } = {}) {
    const draft = await requireDraft(eventId, draftId);
    const sourceRow = await db('album_draft_revisions').where({ id: revisionId, draft_id: draft.id }).first();
    if (!sourceRow) throw new NotFoundError('Draft revision');
    const source = hydrateRevision(sourceRow);
    const formatSpec = normalizeFormatSpec(targetFormatSpec);
    const { byId: liveById } = await loadEligiblePhotos(db, eventId);

    const reflowed = adaptSpreads(source.spreads, liveById, formatSpec, { maxCrop: DEFAULT_MAX_CROP });
    const coverPhotoId = chooseCoverPhoto(source.coverPhotoId, reflowed.spreads, liveById, formatSpec.spreadRatio / 2);
    const coverCrop = coverPhotoId === source.coverPhotoId ? source.coverCrop : { focusX: 0.5, focusY: 0.5 };
    const revTitle = source.title || draft.title;
    const { manifest, manifestSha256 } = buildSourceManifest(reflowed.spreads, coverPhotoId, liveById);
    const designSha256 = computeDesignSha256({
      title: revTitle,
      formatSpec,
      spreads: reflowed.spreads,
      coverPhotoId,
      coverCrop,
    });
    const ts = nowIso();
    const revId = crypto.randomUUID();
    let savedRow;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        savedRow = await db.transaction(async (trx) => {
          const draftQ = trx('album_drafts').where({ id: draft.id });
          if (trx.client.config.client === 'pg') draftQ.forUpdate();
          await draftQ.first();
          const maxRow = await trx('album_draft_revisions')
            .where({ draft_id: draft.id })
            .max('revision_number as maxRev')
            .first();
          const nextNumber = Number(maxRow?.maxRev || 0) + 1;
          const insertRow = {
            id: revId,
            draft_id: draft.id,
            revision_number: nextNumber,
            parent_revision_id: source.id,
            source_kind: 'reflow',
            strategy: source.strategy,
            title: revTitle,
            format_spec_json: JSON.stringify(formatSpec),
            spreads_json: JSON.stringify(reflowed.spreads),
            cover_photo_id: coverPhotoId,
            cover_crop_json: JSON.stringify(coverCrop),
            source_manifest_json: JSON.stringify(manifest),
            source_manifest_sha256: manifestSha256,
            design_sha256: designSha256,
            generator_report_json: JSON.stringify({
              ...(source.generatorReport || {}),
              layout: reflowed.layoutReport,
              reflowedFromRevisionNumber: source.revisionNumber,
            }),
            mutation_id: null,
            is_frozen: false,
            created_by_admin_id: adminId || null,
            created_at: ts,
          };
          await trx('album_draft_revisions').insert(insertRow);
          await trx('album_drafts').where({ id: draft.id }).update({
            current_revision_id: revId,
            updated_at: ts,
          });
          return insertRow;
        });
        break;
      } catch (err) {
        if (attempt < 3 && isUniqueViolation(err)) continue;
        throw err;
      }
    }

    return { revision: hydrateRevision(savedRow) };
  }

  async function activateRevision(eventId, draftId, revisionId) {
    const draft = await requireDraft(eventId, draftId);
    const rev = await db('album_draft_revisions').where({ id: revisionId, draft_id: draft.id }).first();
    if (!rev) throw new NotFoundError('Draft revision');
    await db('album_drafts').where({ id: draft.id }).update({
      current_revision_id: rev.id,
      updated_at: nowIso(),
    });
    return getDraft(eventId, draft.id);
  }

  async function publishRevision(eventId, draftId, revisionId, adminId) {
    const draft = await requireDraft(eventId, draftId);
    const revRow = await db('album_draft_revisions').where({ id: revisionId, draft_id: draft.id }).first();
    if (!revRow) throw new NotFoundError('Draft revision');
    const revision = hydrateRevision(revRow);
    const { byId: liveById } = await loadEligiblePhotos(db, eventId);

    const validation = validateSpreads(revision.spreads, liveById);
    if (!validation.valid) {
      throw new AppError(validation.errors[0] || 'Draft cannot be published because some photos are unavailable', 409, 'SOURCES_CHANGED');
    }
    const freshness = evaluateSourceFreshness(revision, liveById);
    if (!freshness.fresh) {
      throw new AppError(
        'One or more photos changed, were hidden, or were removed since this revision was built. Refresh or regenerate before publishing.',
        409,
        'SOURCES_CHANGED',
      );
    }

    const ts = nowIso();
    await db.transaction(async (trx) => {
      await trx('album_draft_revisions').where({ id: revision.id }).update({ is_frozen: true });
      await trx('album_drafts').where({ id: draft.id }).update({
        title: revision.title || draft.title,
        published_revision_id: revision.id,
        published_at: ts,
        published_by_admin_id: adminId || null,
        updated_at: ts,
      });
    });

    try {
      await logActivity('album_draft_published', {
        draftId: draft.id,
        revisionId: revision.id,
        revisionNumber: revision.revisionNumber,
      }, eventId, { type: 'admin', id: adminId });
    } catch (_) { /* non-fatal */ }

    return getDraft(eventId, draft.id);
  }

  async function unpublishDraft(eventId, draftId, adminId) {
    const draft = await requireDraft(eventId, draftId);
    await db('album_drafts').where({ id: draft.id }).update({
      published_revision_id: null,
      updated_at: nowIso(),
    });
    try {
      await logActivity('album_draft_unpublished', { draftId: draft.id }, eventId, { type: 'admin', id: adminId });
    } catch (_) { /* non-fatal */ }
    return getDraft(eventId, draft.id);
  }

  async function resolveComment(eventId, draftId, commentId, resolved) {
    await requireDraft(eventId, draftId);
    const comment = await db('album_draft_comments').where({ id: commentId, draft_id: draftId }).first();
    if (!comment) throw new NotFoundError('Comment');
    const resolvedAt = resolved ? nowIso() : null;
    await db('album_draft_comments').where({ id: comment.id }).update({ resolved_at: resolvedAt });
    return { comment: hydrateComment({ ...comment, resolved_at: resolvedAt }) };
  }

  // ---- Client-facing methods (strictly published revisions & sanitized payloads) ----

  async function getClientDrafts(eventId) {
    const drafts = await db('album_drafts')
      .where({ event_id: eventId })
      .whereNotNull('published_revision_id')
      .orderBy('published_at', 'desc');
    const publishedIds = drafts.map((d) => d.published_revision_id).filter(Boolean);
    const revRows = publishedIds.length
      ? await db('album_draft_revisions').whereIn('id', publishedIds)
      : [];
    const revById = new Map(revRows.map((r) => [r.id, hydrateRevision(r)]));
    const liveById = await loadEligiblePhotosByIds(
      db,
      eventId,
      collectRevisionPhotoIds([...revById.values()]),
    );

    const result = [];
    for (const draft of drafts) {
      const rev = revById.get(draft.published_revision_id);
      if (!rev) continue;
      const freshness = evaluateSourceFreshness(rev, liveById);
      const [approvalRows, commentRows] = await Promise.all([
        db('album_draft_approvals').where({ draft_id: draft.id }).orderBy('approved_at', 'desc'),
        db('album_draft_comments').where({ draft_id: draft.id, revision_id: rev.id }).orderBy('created_at', 'asc'),
      ]);
      const approvalStatus = computeApprovalStatus(draft, rev, approvalRows, freshness);
      const latestApproval = approvalRows[0]
        ? hydrateApproval(approvalRows[0], rev, freshness)
        : null;

      // Strip internal filenames/storage paths; client renders strictly via
      // existing watermarked /api/gallery/:slug/preview/:photoId routes
      // (with /thumbnail/:photoId fallback).
      const sanitizedSpreads = rev.spreads.map((sp) => ({
        id: sp.id,
        chapter: sp.chapter || null,
        layout: sp.layout,
        rects: sp.rects,
        slots: sp.slots.map((slot) => ({
          photoId: Number(slot.photoId),
          focusX: Number(slot.focusX ?? 0.5),
          focusY: Number(slot.focusY ?? 0.5),
          available: liveById.has(String(slot.photoId)),
        })),
      }));

      result.push({
        id: draft.id,
        title: rev.title || draft.title,
        revisionId: rev.id,
        revisionNumber: rev.revisionNumber,
        designSha256: rev.designSha256,
        sourceManifestSha256: rev.sourceManifestSha256,
        formatSpec: rev.formatSpec,
        coverPhotoId: rev.coverPhotoId,
        coverCrop: rev.coverCrop,
        spreads: sanitizedSpreads,
        fresh: freshness.fresh,
        missingPhotoCount: freshness.missingPhotoIds.length,
        changedPhotoCount: freshness.changedPhotoIds.length,
        approvalStatus,
        latestApproval: latestApproval
          ? {
            id: latestApproval.id,
            approvedAt: latestApproval.approvedAt,
            status: latestApproval.status,
            staleReason: latestApproval.staleReason,
            actorName: latestApproval.actorName,
          }
          : null,
        publishedAt: draft.published_at,
        comments: commentRows.map(hydrateComment),
      });
    }

    return { drafts: result };
  }

  async function addClientComment(eventId, draftId, { revisionId, spreadId = null, body, actor }) {
    const cleanBody = typeof body === 'string' ? body.trim() : '';
    if (!cleanBody || cleanBody.length > MAX_COMMENT_LENGTH) {
      throw new AppError(`Comment must be between 1 and ${MAX_COMMENT_LENGTH} characters`, 400);
    }
    const cleanSpreadId = typeof spreadId === 'string' && spreadId.trim() ? spreadId.trim().slice(0, 64) : null;
    const id = crypto.randomUUID();
    const ts = nowIso();

    const row = await db.transaction(async (trx) => {
      const draftQ = trx('album_drafts').where({ id: draftId, event_id: eventId });
      if (trx.client.config.client === 'pg') draftQ.forUpdate();
      const draft = await draftQ.first();
      if (!draft) throw new NotFoundError('Album draft');
      if (!draft.published_revision_id || draft.published_revision_id !== revisionId) {
        throw new AppError('Comments can only be added to the currently published draft revision', 409, 'REVISION_STALE');
      }
      if (cleanSpreadId) {
        const revRow = await trx('album_draft_revisions').where({ id: revisionId, draft_id: draft.id }).first('spreads_json');
        const spreads = parseJson(revRow?.spreads_json, []);
        if (!Array.isArray(spreads) || !spreads.some((sp) => sp?.id === cleanSpreadId)) {
          throw new AppError('Referenced spread does not exist in this revision', 400, 'INVALID_SPREAD');
        }
      }
      const commentCountRow = await trx('album_draft_comments')
        .where({ draft_id: draft.id })
        .count('* as count')
        .first();
      if (Number(commentCountRow?.count || 0) >= MAX_COMMENTS_PER_DRAFT) {
        throw new AppError(`Maximum of ${MAX_COMMENTS_PER_DRAFT} comments reached for this draft`, 429, 'COMMENT_LIMIT_REACHED');
      }
      const insertRow = {
        id,
        draft_id: draft.id,
        revision_id: revisionId,
        spread_id: cleanSpreadId,
        author_type: actor?.type || 'client',
        customer_account_id: actor?.customerAccountId || null,
        author_name: actor?.name ? String(actor.name).trim().slice(0, 100) : null,
        body: cleanBody,
        resolved_at: null,
        created_at: ts,
      };
      await trx('album_draft_comments').insert(insertRow);
      return insertRow;
    });
    return { comment: hydrateComment(row) };
  }

  async function approvePublishedRevision(eventId, draftId, {
    revisionId,
    designSha256,
    sourceManifestSha256,
    actorName,
    notes,
    actor,
  }) {
    const { byId: liveById } = await loadEligiblePhotos(db, eventId);
    const approvedAt = nowIso();
    const cleanActorType = actor?.type === 'customer' ? 'customer' : 'client';
    const sessionDigest = actor?.sessionDigest || null;
    const id = crypto.randomUUID();

    const { row, rev, freshness } = await db.transaction(async (trx) => {
      const draftQ = trx('album_drafts').where({ id: draftId, event_id: eventId });
      if (trx.client.config.client === 'pg') draftQ.forUpdate();
      const draft = await draftQ.first();
      if (!draft) throw new NotFoundError('Album draft');
      if (!draft.published_revision_id || draft.published_revision_id !== revisionId) {
        throw new AppError('This draft revision is no longer the published version. Reload and review the latest draft.', 409, 'REVISION_STALE');
      }
      const revRow = await trx('album_draft_revisions').where({ id: revisionId, draft_id: draft.id }).first();
      if (!revRow) throw new NotFoundError('Draft revision');
      const hydrated = hydrateRevision(revRow);

      if (designSha256 !== hydrated.designSha256 || sourceManifestSha256 !== hydrated.sourceManifestSha256) {
        throw new AppError('This draft changed before your approval was submitted. Reload and review it again.', 409, 'REVISION_STALE');
      }

      const liveFreshness = evaluateSourceFreshness(hydrated, liveById);
      if (!liveFreshness.fresh) {
        throw new AppError('One or more photos changed since this draft was published. Ask the studio to publish a fresh draft.', 409, 'REVISION_STALE');
      }

      const approvalSha256 = computeApprovalSha256({
        draftId: draft.id,
        revisionId: hydrated.id,
        designSha256: hydrated.designSha256,
        sourceManifestSha256: hydrated.sourceManifestSha256,
        approvedAt,
        actorType: cleanActorType,
        sessionDigest,
      });
      const insertRow = {
        id,
        draft_id: draft.id,
        revision_id: hydrated.id,
        design_sha256: hydrated.designSha256,
        source_manifest_sha256: hydrated.sourceManifestSha256,
        approval_sha256: approvalSha256,
        actor_type: cleanActorType,
        customer_account_id: actor?.customerAccountId || null,
        actor_name: typeof actorName === 'string' && actorName.trim() ? actorName.trim().slice(0, 100) : null,
        session_digest: sessionDigest,
        notes: typeof notes === 'string' && notes.trim() ? notes.trim().slice(0, 1000) : null,
        approved_at: approvedAt,
      };
      await trx('album_draft_revisions').where({ id: hydrated.id }).update({ is_frozen: true });
      await trx('album_draft_approvals').insert(insertRow);
      return { row: insertRow, rev: hydrated, freshness: liveFreshness };
    });

    try {
      await logActivity('album_draft_approved', {
        draftId,
        revisionId: rev.id,
        revisionNumber: rev.revisionNumber,
        approvalSha256: row.approval_sha256,
      }, eventId, { type: cleanActorType, id: actor?.customerAccountId || null });
    } catch (_) { /* non-fatal */ }

    return { approval: hydrateApproval(row, rev, freshness) };
  }

  return {
    listForEvent,
    getDraft,
    createDraft,
    deleteDraft,
    enqueueGeneration,
    getJob,
    cancelJob,
    saveManualEdit,
    reflowRevision,
    activateRevision,
    publishRevision,
    unpublishDraft,
    resolveComment,
    getClientDrafts,
    addClientComment,
    approvePublishedRevision,
  };
}

let singleton = null;
function application() {
  if (!singleton) {
    const { db, logActivity } = require('../../database/db');
    singleton = createService({
      db,
      nudgeWorker: () => require('./worker').nudge(),
      logActivity,
    });
  }
  return singleton;
}

module.exports = {
  createService,
  application,
  eligiblePhotosQuery,
  loadEligiblePhotos,
};
