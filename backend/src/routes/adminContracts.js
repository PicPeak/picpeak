/**
 * Admin → Contracts Routes
 *
 * Endpoint mounted at /api/admin/contracts. Surface:
 *   GET    /                            list (filter + sort + paginate)
 *   POST   /                            create (status=draft, seeded with all active system blocks)
 *   POST   /import                      attach a historical contract PDF (no email, no clauses)
 *   GET    /:id                         detail (contract + included blocks)
 *   PUT    /:id                         update (block toggles + scalars; draft only)
 *   GET    /:id/send-preview            what a send would freeze and deliver, and its problems (read-only)
 *   POST   /:id/send                    render PDF + mint token + queue email
 *   POST   /:id/cancel                  cancel (draft|sent)
 *   POST   /:id/countersign             admin in-browser counter-signature
 *   POST   /:id/upload-signed-pdf       attach wet-signed PDF (multer single)
 *   GET    /:id/paper-signature-coverage  signers a paper copy must cover
 *   GET    /:id/pdf                     download / preview the system PDF
 *   GET    /:id/signed-pdf              download the wet-signed PDF (when present)
 *   GET    /:id/certificate             download the signing certificate
 *   GET    /:id/preview                 render fresh PDF for preview (no DB write)
 *   GET    /blocks                      list block library
 *   POST   /blocks                      create admin-authored block
 *   PUT    /blocks/:id                  update a block (system blocks: body remains editable)
 *   DELETE /blocks/:id                  delete an admin-authored block (system blocks refuse)
 *
 * Permissions: `contracts.view` for reads, `contracts.manage` for writes.
 * The global `contracts` feature flag is checked at the route layer.
 */

const express = require('express');
const { capabilityEvidence } = require('../usage/capabilityEvidence');
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const multer = require('multer');
const { assertContractPdfPath } = require('../utils/safePath');
const { pipeStreamToResponse } = require('../utils/streamResponse');
const { resolveStoredPath, toStoredPath } = require('../utils/storedPath');
const { body, header, param, query } = require('express-validator');
const { adminAuth } = require('../middleware/auth');
const { requirePermission } = require('../middleware/permissions');
const { handleAsync, validateRequest, successResponse } = require('../utils/routeHelpers');
const { validateFileType, validateFileContent } = require('../utils/fileSecurityUtils');
const { buildContentDisposition } = require('../utils/filenameSanitizer');
const { toDateOnly } = require('../utils/dateOnly');
const contractService = require('../services/contractService');
const accountingHistory = require('../services/accountingHistory');
const contractBlocksService = require('../services/contractBlocksService');
const contractContent = require('../services/contract/content');
const contractAttachments = require('../services/contract/attachments');
const { IMPORT_STATUSES } = require('../services/contract/imports');
const { db } = require('../database/db');
const { clientIpForAudit } = require('../utils/clientIp');

const router = express.Router();

// ----- feature flag gate (admin global) -------------------------------
async function requireContractsFlag(req, res, next) {
  try {
    const row = await db('feature_flags').where({ key: 'contracts' }).first();
    const enabled = row && (row.value === true || row.value === 1 || row.value === '1');
    if (!enabled) {
      return res.status(403).json({ error: 'Contracts feature is disabled', code: 'CONTRACTS_DISABLED' });
    }
    next();
  } catch (err) {
    next(err);
  }
}

router.use(adminAuth);
router.use(requireContractsFlag);
router.use('/:id', require('../database/crmAccess').requireCrmDocument('contracts'));

// ----- multer upload (wet-signed PDF) --------------------------------
const { getStoragePath } = require('../config/storage');

const signedPdfStorage = multer.diskStorage({
  destination: async (req, file, cb) => {
    const uploadDir = path.join(getStoragePath(), 'uploads/contracts/signed');
    fs.mkdirSync(uploadDir, { recursive: true });
    cb(null, uploadDir);
  },
  filename: (req, file, cb) => {
    const contractId = Number(req.params.id);
    if (!Number.isInteger(contractId) || contractId <= 0) {
      return cb(new Error('Invalid contract id'));
    }
    const ext = path.extname(file.originalname) || '.pdf';
    // The random part keeps two uploads in the same millisecond apart. They
    // shared one file, and the request that lost the compare-and-set in
    // attachSignedPdfUpload then deleted the winner's PDF with its cleanup.
    cb(null, `contract-${contractId}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}${ext}`);
  },
});

const signedPdfUpload = multer({
  storage: signedPdfStorage,
  // CVE-2026-82333: single unnamed `file` field only — no legitimate
  // array-indexed field names, so reject any bracket-index field name.
  limits: { fileSize: 10 * 1024 * 1024, fieldArrayIndexLimit: 0 }, // 10 MB
  fileFilter: (req, file, cb) => {
    const allowed = ['application/pdf'];
    if (validateFileType(file.originalname, file.mimetype, allowed)) return cb(null, true);
    return cb(new Error('Only PDF files are allowed'));
  },
});

// Historical contract imports (POST /import). Stored under
// business-docs/contract/imports/<year>/ — inside the contract roots that
// assertContractPdfPath serves from, apart from the renderer's own output.
const importedContractStorage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    const dir = path.join(getStoragePath(), 'business-docs', 'contract', 'imports', String(new Date().getFullYear()));
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  // Never the client's file name: it is not ours to trust, and two imports
  // in one millisecond must not share a file.
  filename: (_req, _file, cb) => {
    cb(null, `imported-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.pdf`);
  },
});

// Dates on POST /import, after isISO8601({ strict: true }) (which rejects
// 2023-02-30). A calendar date (YYYY-MM-DD, optionally with a time): ISO
// 8601 also allows ordinal and week dates (2023-123, 2023-W05), which Date
// cannot read, and the service would then throw a RangeError. Not before
// 2000; signing dates (`past`) not in the future, with a day of slack for
// time zones. Event and expiry dates may be ahead.
function isImportDate({ past }) {
  return (value) => {
    const d = new Date(value);
    if (!/^\d{4}-\d{2}-\d{2}([T ]|$)/.test(String(value)) || Number.isNaN(d.getTime())) {
      throw new Error('Must be a calendar date (YYYY-MM-DD)');
    }
    if (d < new Date('2000-01-01T00:00:00Z')) throw new Error('Must not be before 2000-01-01');
    if (past && d > new Date(Date.now() + 24 * 60 * 60 * 1000)) throw new Error('Must not be in the future');
    return true;
  };
}

const importedContractUpload = multer({
  storage: importedContractStorage,
  // CVE-2026-82333: single unnamed `pdf` field only.
  limits: { fileSize: 10 * 1024 * 1024, fieldArrayIndexLimit: 0 },
  fileFilter: (req, file, cb) => {
    if (validateFileType(file.originalname, file.mimetype, ['application/pdf'])) return cb(null, true);
    return cb(new Error('Only PDF files are allowed'));
  },
});

// ---------------------------------------------------------------------
// Transforms (snake_case DB → camelCase API)
// ---------------------------------------------------------------------

function transformContract(c, inclusions, textSections, attachmentRows) {
  if (!c) return null;
  return {
    id: c.id,
    contractNumber: c.contract_number,
    customerAccountId: c.customer_account_id,
    // Migration 121 — Project Overview link (undefined on pre-121 DBs).
    projectId: c.project_id ?? null,
    customer: {
      email: c.customer_email,
      displayName: c.customer_display_name,
      firstName: c.customer_first_name,
      lastName: c.customer_last_name,
      companyName: c.customer_company_name,
      preferredLanguage: c.customer_preferred_language,
      // No administrative emails (migration 300): the send action becomes
      // Issue — the document is issued (in the portal when the customer has access), no mail goes out.
      noAdminEmails: c.customer_no_admin_emails === true || c.customer_no_admin_emails === 1,
    },
    status: c.status,
    // Cross-document lineage UUID. See adminQuotes
    // transform for the same note; lets the lineage card fetch every
    // related doc in one query.
    dealUuid: c.deal_uuid || null,
    language: c.language,
    // `date` columns: a bare day on both engines (see utils/dateOnly).
    issueDate: toDateOnly(c.issue_date),
    validUntil: toDateOnly(c.valid_until),
    title: c.title,
    // Event snapshot fields. Null when
    // the standalone contract didn't set them OR when the column
    // hasn't migrated yet on this install — the API surface stays
    // stable either way.
    eventName: c.event_name || null,
    eventDate: toDateOnly(c.event_date),
    eventTimeStart: c.event_time_start || null,
    eventTimeEnd: c.event_time_end || null,
    introText: c.intro_text,
    outroText: c.outro_text,
    pdfPath: c.pdf_path,
    signedPdfPath: c.signed_pdf_path,
    // Audit defence: SHA-256 hashes of the on-disk PDFs computed at
    // each write. Either party can re-hash the PDF they hold and
    // compare against these to prove the file hasn't been tampered
    // with since we issued it.
    pdfSha256: c.pdf_sha256 || null,
    signedPdfSha256: c.signed_pdf_sha256 || null,
    // Surface the post-sign re-stamp failure marker so
    // the admin detail page can render a recovery banner. Null when
    // the most recent stamp succeeded (or the migration hasn't run on
    // this install — the front-end branches on truthiness).
    signedPdfRenderFailedAt: c.signed_pdf_render_failed_at || null,
    signedPdfRenderError: c.signed_pdf_render_error || null,
    sentAt: c.sent_at,
    signedByCustomerAt: c.signed_by_customer_at,
    signedByAdminAt: c.signed_by_admin_at,
    signedCustomerName: c.signed_customer_name,
    signedCustomerIp: c.signed_customer_ip,
    signedCustomerSignaturePath: c.signed_customer_signature_path,
    signedAdminName: c.signed_admin_name,
    signedAdminIp: c.signed_admin_ip,
    signedAdminSignaturePath: c.signed_admin_signature_path,
    createdByAdminId: c.created_by_admin_id,
    // Lineage back-pointers. Surfaced so the
    // ContractDetailPage can render "Linked quote" + "Linked
    // invoices" panels alongside the existing block list. The
    // values are nullable when the back-pointers haven't been
    // populated (e.g. dev DB without the column migration; the
    // service writes them through hasColumn guards).
    sourceQuoteId: c.source_quote_id || null,
    convertedEventId: c.converted_event_id || null,
    // Contract templates (#1445).
    templateId: c.template_id || null,
    templateVersionId: c.template_version_id || null,
    templateName: c.template_name || null,
    templateVersion: c.template_version_number == null ? null : Number(c.template_version_number),
    lockVersion: c.lock_version == null ? 1 : Number(c.lock_version),
    renderedContentSha256: c.rendered_content_sha256 || null,
    // Migration 327 — set on contracts imported from a PDF (POST /import).
    importedAt: c.imported_at || null,
    isImported: !!c.imported_at,
    // Collect-then-freeze (#1446): when the customer's details came in.
    dataCollectedAt: c.data_collected_at || null,
    textSections: Array.isArray(textSections)
      ? textSections.map((s) => ({
        id: s.id,
        section: s.section,
        position: s.position,
        heading: s.heading || null,
        body: contractContent.parseLocaleMap(s.body),
      }))
      : undefined,
    attachments: Array.isArray(attachmentRows) ? attachmentRows.map(contractAttachments.inclusionToApi) : undefined,
    createdAt: c.created_at,
    updatedAt: c.updated_at,
    inclusions: Array.isArray(inclusions)
      ? inclusions.map((inc) => ({
        id: inc.id,
        blockId: inc.block_id,
        section: inc.section,
        position: inc.position,
        included: inc.included === true || inc.included === 1 || inc.included === '1',
        block: {
          slug: inc.block_slug,
          name: inc.block_name,
          description: inc.block_description,
          bodyText: inc.block_body_text,
          bodyTextDe: inc.block_body_text_de,
          bodyTextRu: inc.block_body_text_ru ?? null,
          bodyTextPt: inc.block_body_text_pt ?? null,
          bodyTextNl: inc.block_body_text_nl ?? null,
          bodyTextFr: inc.block_body_text_fr ?? null,
          bodyTextPl: inc.block_body_text_pl ?? null,
          isSystem: inc.block_is_system === true || inc.block_is_system === 1 || inc.block_is_system === '1',
        },
        bodyTextSnapshot: inc.body_text_snapshot,
        bodyTextDeSnapshot: inc.body_text_de_snapshot,
        // #1445: every frozen language, and the per-contract override.
        snapshot: contractContent.inclusionSnapshot(inc),
        bodyOverride: contractContent.parseLocaleMap(inc.body_override),
      }))
      : undefined,
  };
}

function transformBlock(b) {
  if (!b) return null;
  return {
    id: b.id,
    slug: b.slug,
    section: b.section,
    name: b.name,
    description: b.description,
    bodyText: b.body_text,
    bodyTextDe: b.body_text_de,
    // Additional language bodies. Fall back to null
    // on schema-drift (column missing on a not-yet-migrated install)
    // so the field always exists on the JSON shape.
    bodyTextRu: b.body_text_ru ?? null,
    bodyTextPt: b.body_text_pt ?? null,
    bodyTextNl: b.body_text_nl ?? null,
    bodyTextFr: b.body_text_fr ?? null,
    bodyTextPl: b.body_text_pl ?? null,
    isSystem: b.is_system === true || b.is_system === 1 || b.is_system === '1',
    isActive: b.is_active === true || b.is_active === 1 || b.is_active === '1',
    displayOrder: b.display_order,
    createdAt: b.created_at,
    updatedAt: b.updated_at,
  };
}

// ---------------------------------------------------------------------
// Block library — placed BEFORE /:id routes so 'blocks' isn't captured
// as an id (express-validator wouldn't matter, but Express order would).
// ---------------------------------------------------------------------

router.get(
  '/blocks',
  requirePermission('contracts.view'),
  [
    query('section').optional().isString(),
    query('includeInactive').optional().isBoolean(),
    query('forNewContract').optional().isBoolean(),
    query('customerAccountId').optional().isInt({ min: 1 }).toInt(),
  ],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const blocks = await contractBlocksService.listBlocks({
      section: req.query.section,
      includeInactive: req.query.includeInactive === 'true' || req.query.includeInactive === true,
      forNewContract: req.query.forNewContract === 'true' || req.query.forNewContract === true,
      customerAccountId: req.query.customerAccountId || null,
    });
    return successResponse(res, { blocks: blocks.map(transformBlock) });
  }),
);

router.post(
  '/blocks',
  requirePermission('contracts.manage'),
  [
    body('section').isString().isIn(contractBlocksService.ALLOWED_SECTIONS),
    body('name').isString().isLength({ min: 1, max: 128 }),
    body('bodyText').isString().isLength({ min: 1 }),
    body('bodyTextDe').optional({ nullable: true }).isString(),
    body('bodyTextRu').optional({ nullable: true }).isString(),
    body('bodyTextPt').optional({ nullable: true }).isString(),
    body('bodyTextNl').optional({ nullable: true }).isString(),
    body('bodyTextFr').optional({ nullable: true }).isString(),
    body('bodyTextPl').optional({ nullable: true }).isString(),
    body('description').optional({ nullable: true }).isString().isLength({ max: 255 }),
    body('displayOrder').optional({ nullable: true }).isInt({ min: 0 }),
    body('isActive').optional().isBoolean(),
  ],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const block = await contractBlocksService.createBlock(req.body);
    return successResponse(res, { block: transformBlock(block) }, 201);
  }),
);

router.put(
  '/blocks/:id',
  requirePermission('contracts.manage'),
  [
    param('id').isInt({ min: 1 }),
    body('section').optional().isString().isIn(contractBlocksService.ALLOWED_SECTIONS),
    body('name').optional().isString().isLength({ min: 1, max: 128 }),
    body('bodyText').optional().isString().isLength({ min: 1 }),
    body('bodyTextDe').optional({ nullable: true }).isString(),
    body('bodyTextRu').optional({ nullable: true }).isString(),
    body('bodyTextPt').optional({ nullable: true }).isString(),
    body('bodyTextNl').optional({ nullable: true }).isString(),
    body('bodyTextFr').optional({ nullable: true }).isString(),
    body('bodyTextPl').optional({ nullable: true }).isString(),
    body('description').optional({ nullable: true }).isString().isLength({ max: 255 }),
    body('displayOrder').optional({ nullable: true }).isInt({ min: 0 }),
    body('isActive').optional().isBoolean(),
  ],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const block = await contractBlocksService.updateBlock(parseInt(req.params.id, 10), req.body);
    return successResponse(res, { block: transformBlock(block) });
  }),
);

router.delete(
  '/blocks/:id',
  requirePermission('contracts.manage'),
  [param('id').isInt({ min: 1 })],
  handleAsync(async (req, res) => {
    validateRequest(req);
    await contractBlocksService.deleteBlock(parseInt(req.params.id, 10));
    return successResponse(res, { ok: true });
  }),
);

// ---------------------------------------------------------------------
// Contracts
// ---------------------------------------------------------------------

router.get(
  '/',
  requirePermission('contracts.view'),
  [
    query('status').optional().isString(),
    query('customerAccountId').optional().isInt({ min: 1 }),
    query('q').optional().isString(),
    query('sort').optional().isIn(['newest', 'oldest', 'issue_asc', 'issue_desc', 'customer_asc', 'customer_desc']),
    query('page').optional().isInt({ min: 1 }),
    query('pageSize').optional().isInt({ min: 1, max: 200 }),
    // The project page's add window: whether attaching each contract takes
    // anything out of another project (projectService.attachMovesFor).
    query('attachTo').optional({ values: 'falsy' }).isInt({ min: 1 }),
  ],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const filters = {};
    if (req.query.status) {
      filters.status = String(req.query.status).split(',').map((s) => s.trim()).filter(Boolean);
    }
    if (req.query.customerAccountId) filters.customerAccountId = parseInt(req.query.customerAccountId, 10);
    if (req.query.q) filters.q = String(req.query.q);
    const page = parseInt(req.query.page, 10) || 1;
    const pageSize = parseInt(req.query.pageSize, 10) || 25;
    const result = await contractService.listContracts({
      filters,
      sort: req.query.sort || 'issue_desc',
      page,
      pageSize,
    });
    // How far the customer signers have got, for the derived "partly signed
    // (1 of 2)" label (#1446) — derived here, never stored as a status.
    const progress = await require('../services/contract/signers')
      .customerSignerProgress(result.rows.map((row) => row.id));
    const moves = await require('../services/projectService')
      .attachMovesFor(req.admin, result.rows, req.query.attachTo ? parseInt(req.query.attachTo, 10) : null);
    return successResponse(res, {
      contracts: result.rows.map((row, i) => ({
        ...transformContract(row),
        signerProgress: progress.get(Number(row.id)) || null,
        ...(moves ? { attachMoves: moves[i] } : {}),
      })),
      total: result.total,
      page: result.page,
      pageSize: result.pageSize,
    });
  }),
);

router.post(
  '/',
  requirePermission('contracts.manage'),
  [
    body('customerAccountId').isInt({ min: 1 }),
    body('language').optional({ nullable: true }).isString().isLength({ max: 8 }),
    body('title').optional({ nullable: true }).isString().isLength({ max: 255 }),
    body('eventName').optional({ nullable: true }).isString().isLength({ max: 255 }),
    body('eventDate').optional({ nullable: true }).isISO8601(),
    body('eventTimeStart').optional({ nullable: true }).isString().isLength({ max: 8 }),
    body('eventTimeEnd').optional({ nullable: true }).isString().isLength({ max: 8 }),
    body('introText').optional({ nullable: true }).isString(),
    body('outroText').optional({ nullable: true }).isString(),
    body('issueDate').optional({ nullable: true }).isISO8601(),
    body('validUntil').optional({ nullable: true }).isISO8601(),
    body('blocks').optional().isArray(),
    body('blocks.*.blockId').optional().isInt({ min: 1 }),
    body('blocks.*.included').optional().isBoolean(),
    body('blocks.*.position').optional().isInt({ min: 0 }),
    // Contract templates (#1445): the version to start from, per-clause
    // overrides and free-text sections.
    body('templateVersionId').optional({ nullable: true }).isInt({ min: 1 }),
    body('blocks.*.body').optional({ nullable: true }).isObject(),
    body('textSections').optional().isArray({ max: 100 }),
    body('textSections.*.section').optional().isString().isLength({ max: 32 }),
    body('textSections.*.position').optional().isInt({ min: 0 }),
    body('textSections.*.heading').optional({ nullable: true }).isString().isLength({ max: 255 }),
    body('textSections.*.body').optional({ nullable: true }).isObject(),
    // The editor sends one key per save and reuses it on retry (issue 1447).
    header('Idempotency-Key').optional()
      .matches(/^[A-Za-z0-9_-]{8,128}$/)
      .withMessage('Idempotency-Key must be 8-128 letters, digits, "-" or "_"'),
  ],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const { id, replayed } = await contractService.createContractIdempotent(
      req.body, req.admin?.id, req.get('Idempotency-Key') || null,
    );
    // One line per successful create, keyed by outcome, so log monitoring can
    // count created drafts and idempotent replays separately. Failures are
    // logged by the error handler with the same requestId and an errorCode
    // (VALIDATION_ERROR, IDEMPOTENCY_KEY_CONFLICT, ...) or errorClass.
    require('../utils/logger').info('contract_create', {
      outcome: replayed ? 'replayed' : 'created',
      contractId: id,
      adminId: req.admin?.id,
      requestId: req.id,
    });
    const data = await contractService.getContractById(id);
    return successResponse(
      res,
      { contract: transformContract(data.contract, data.inclusions, data.textSections, data.attachments), ...(replayed && { replayed: true }) },
      replayed ? 200 : 201,
    );
  }),
);

router.get(
  '/:id',
  requirePermission('contracts.view'),
  [param('id').isInt({ min: 1 })],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const data = await contractService.getContractById(parseInt(req.params.id, 10));
    if (!data) return res.status(404).json({ error: 'Contract not found' });
    const contract = transformContract(data.contract, data.inclusions, data.textSections, data.attachments);
    // Whether {{customer_address}} would print empty — the Send path then
    // offers to ask the customer for their details first (#1446).
    if (data.contract.status === 'draft') {
      const customer = await db('customer_accounts').where({ id: data.contract.customer_account_id })
        .first('address_line1', 'address_line2', 'postal_code', 'city');
      contract.customerAddressMissing = require('../services/contract/dataCollection').addressMissing(customer);
    }
    return successResponse(res, { contract });
  }),
);

// The PDFs generated for this contract (#1445): unsigned, signed, audit
// certificate — kind, sha256, size, pages, template version. No paths.
router.get(
  '/:id/documents',
  requirePermission('contracts.view'),
  [param('id').isInt({ min: 1 })],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const id = parseInt(req.params.id, 10);
    const exists = await db('contracts').where({ id }).first('id');
    if (!exists) return res.status(404).json({ error: 'Contract not found' });
    const documents = await require('../services/documentArtifactService').listForDocument('contract', id);
    return successResponse(res, { documents });
  }),
);

// POST /import — attach a historical contract PDF to a customer's account,
// for studios moving from another tool. The row is written finished, in
// one insert: the uploaded PDF as the contract (and as the signed copy when
// signed), its SHA-256, the historical dates. No clauses are seeded, no
// signing link is minted and no email is queued — the regular path
// (create → send → upload signed PDF) emails the customer twice about a
// contract they signed long ago. Mirrors POST /api/admin/invoices/import.
//
// Form fields (multipart/form-data):
//   pdf                 file (required, application/pdf, max 10MB)
//   customerAccountId   int (required)
//   status              'fully_signed' | 'cancelled'
//   issueDate           calendar date (required; also the sent date)
//   title, language, eventName, eventDate, validUntil      (optional)
//   signedByCustomerAt  calendar date (optional, defaults to issueDate)
//   signedByAdminAt     calendar date (optional, defaults to signedByCustomerAt)
//   signedCustomerName, signedAdminName                    (optional)
// Header Idempotency-Key (optional): a retried submit with the same key
// returns the contract the first one created (200, replayed) and drops
// the second upload.
router.post(
  '/import',
  requirePermission('contracts.manage'),
  importedContractUpload.single('pdf'),
  [
    body('customerAccountId').isInt({ min: 1 }),
    body('status').isIn(IMPORT_STATUSES),
    body('issueDate').isISO8601({ strict: true }).bail().custom(isImportDate({ past: true })),
    body('title').optional({ values: 'falsy' }).isString().isLength({ max: 255 }),
    body('language').optional({ values: 'falsy' }).isString().isLength({ max: 8 }),
    body('eventName').optional({ values: 'falsy' }).isString().isLength({ max: 255 }),
    body('eventDate').optional({ values: 'falsy' }).isISO8601({ strict: true }).bail().custom(isImportDate({ past: false })),
    body('validUntil').optional({ values: 'falsy' }).isISO8601({ strict: true }).bail().custom(isImportDate({ past: false })),
    body('signedByCustomerAt').optional({ values: 'falsy' }).isISO8601({ strict: true }).bail().custom(isImportDate({ past: true })),
    body('signedByAdminAt').optional({ values: 'falsy' }).isISO8601({ strict: true }).bail().custom(isImportDate({ past: true })),
    body('signedCustomerName').optional({ values: 'falsy' }).isString().isLength({ max: 255 }),
    body('signedAdminName').optional({ values: 'falsy' }).isString().isLength({ max: 255 }),
    header('Idempotency-Key').optional()
      .matches(/^[A-Za-z0-9_-]{8,128}$/)
      .withMessage('Idempotency-Key must be 8-128 letters, digits, "-" or "_"'),
  ],
  handleAsync(async (req, res) => {
    // Multer has written the file. Anything that refuses the import must
    // not leave it behind; once the row is committed it is the contract.
    let contractId = null;
    let replayed = false;
    try {
      validateRequest(req);
      if (!req.file) {
        return res.status(400).json({ error: 'PDF file is required', code: 'NO_FILE' });
      }
      if (!(await validateFileContent(req.file.path, 'application/pdf'))) {
        await fs.promises.unlink(req.file.path).catch(() => {});
        return res.status(400).json({ error: 'The uploaded file is not a PDF.', code: 'INVALID_PDF' });
      }
      // The file is about to be recorded as the contract's PDF; it has to be
      // one the PDF routes will serve.
      assertContractPdfPath(req.file.path);
      ({ id: contractId, replayed } = await contractService.importContract({
        ...req.body,
        customerAccountId: parseInt(req.body.customerAccountId, 10),
      }, req.file.path, req.admin?.id, { idempotencyKey: req.get('Idempotency-Key') || null }));
    } catch (err) {
      if (req.file && req.file.path && !contractId) await fs.promises.unlink(req.file.path).catch(() => {});
      throw err;
    }
    // A replay answers with the first import; this request's copy of the
    // file belongs to no contract.
    if (replayed) await fs.promises.unlink(req.file.path).catch(() => {});
    require('../utils/logger').info('contract_import', {
      outcome: replayed ? 'replayed' : 'created',
      contractId, status: req.body.status, adminId: req.admin?.id, requestId: req.id,
    });
    const data = await contractService.getContractById(contractId);
    return successResponse(
      res,
      { contract: transformContract(data.contract, data.inclusions, data.textSections, data.attachments), ...(replayed && { replayed: true }) },
      replayed ? 200 : 201,
      'Contract imported',
    );
  }),
);

router.put(
  '/:id',
  requirePermission('contracts.manage'),
  [
    param('id').isInt({ min: 1 }),
    body('title').optional({ nullable: true }).isString().isLength({ max: 255 }),
    body('eventName').optional({ nullable: true }).isString().isLength({ max: 255 }),
    body('eventDate').optional({ nullable: true }).isISO8601(),
    body('eventTimeStart').optional({ nullable: true }).isString().isLength({ max: 8 }),
    body('eventTimeEnd').optional({ nullable: true }).isString().isLength({ max: 8 }),
    body('introText').optional({ nullable: true }).isString(),
    body('outroText').optional({ nullable: true }).isString(),
    body('language').optional({ nullable: true }).isString().isLength({ max: 8 }),
    body('issueDate').optional({ nullable: true }).isISO8601(),
    body('validUntil').optional({ nullable: true }).isISO8601(),
    body('blocks').optional().isArray(),
    body('blocks.*.blockId').optional().isInt({ min: 1 }),
    body('blocks.*.included').optional().isBoolean(),
    body('blocks.*.position').optional().isInt({ min: 0 }),
    body('blocks.*.body').optional({ nullable: true }).isObject(),
    body('textSections').optional().isArray({ max: 100 }),
    body('textSections.*.section').optional().isString().isLength({ max: 32 }),
    body('textSections.*.position').optional().isInt({ min: 0 }),
    body('textSections.*.heading').optional({ nullable: true }).isString().isLength({ max: 255 }),
    body('textSections.*.body').optional({ nullable: true }).isObject(),
    // Optimistic lock (#1445): the lockVersion the editor loaded.
    body('lockVersion').optional().isInt({ min: 1 }),
    body('attachments').optional().isArray({ max: 20 }),
    body('attachments.*.attachmentId').optional().isInt({ min: 1 }),
    body('attachments.*.delivery').optional().isIn(['merged', 'separate']),
  ],
  handleAsync(async (req, res) => {
    validateRequest(req);
    await contractService.updateContract(parseInt(req.params.id, 10), req.body, req.admin?.id);
    const data = await contractService.getContractById(parseInt(req.params.id, 10));
    return successResponse(res, { contract: transformContract(data.contract, data.inclusions, data.textSections, data.attachments) });
  }),
);

// The pre-send review (#1445): read-only, nothing is written or logged.
router.get(
  '/:id/send-preview',
  requirePermission('contracts.manage'),
  [param('id').isInt({ min: 1 })],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const { buildSendPreview } = require('../services/contract/sendPreview');
    return successResponse(res, await buildSendPreview(parseInt(req.params.id, 10)));
  }),
);

router.post(
  '/:id/send',
  requirePermission('contracts.manage'),
  // collectData (#1446): ask the customer to complete their details first;
  // the contract is frozen and sent once they have.
  [
    param('id').isInt({ min: 1 }),
    body('reviewToken').optional({ nullable: true }).isString().isLength({ min: 64, max: 64 }),
    body('collectData').optional().isBoolean(),
  ],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const result = await contractService.sendContract(parseInt(req.params.id, 10), req.admin?.id, {
      reviewToken: req.body && req.body.reviewToken ? req.body.reviewToken : null,
      collectData: req.body && req.body.collectData === true,
    });
    return successResponse(res, result);
  }),
);

router.post(
  '/:id/cancel',
  requirePermission('contracts.manage'),
  [param('id').isInt({ min: 1 })],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const result = await contractService.cancelContract(parseInt(req.params.id, 10), req.admin?.id);
    return successResponse(res, result);
  }),
);

// Convert a fully-signed contract into an event + scheduled invoices.
// Delegates to quoteService via the contract's source_quote_id; refuses
// when source_quote_id is null (standalone contracts have no line items
// to replay).
router.post(
  '/:id/convert-to-event',
  // Same rule as the quote conversions: the destination domain's permission
  // is required too (Codex security audit 2026-09-30).
  // Delegates to quoteService.convertToEvent, which schedules the invoices
  // too, so bills.manage is required as well.
  requirePermission(['contracts.manage', 'events.create', 'bills.manage'], { requireAll: true }),
  [param('id').isInt({ min: 1 })],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const result = await contractService.convertToEvent(parseInt(req.params.id, 10), req.admin?.id);
    if (!result.alreadyConverted) capabilityEvidence(res, 'crm_document_conversion');
    return successResponse(res, result, 200,
      result.alreadyConverted ? 'Already converted to event' : 'Contract converted to event');
  }),
);

// Convert a fully-signed contract into invoice(s) only — no event.
router.post(
  '/:id/convert-to-invoice',
  requirePermission(['contracts.manage', 'bills.manage'], { requireAll: true }),
  [param('id').isInt({ min: 1 })],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const result = await contractService.convertToInvoiceOnly(parseInt(req.params.id, 10), req.admin?.id);
    if (!result.alreadyConverted) capabilityEvidence(res, 'crm_document_conversion');
    return successResponse(res, result, 200, 'Invoices created from contract');
  }),
);

// Re-render the signed PDF (when it's a system render, not a wet-
// signed upload) and resend the contract_fully_signed email to both
// parties. Recovery action for contracts where the initial dual-party
// send failed silently, or where the customer claims they didn't
// receive the email.
router.post(
  '/:id/resend-signed',
  requirePermission('contracts.manage'),
  [param('id').isInt({ min: 1 })],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const result = await contractService.rerenderAndResend(parseInt(req.params.id, 10), req.admin?.id);
    return successResponse(res, result, 200, 'Signed contract re-sent to both parties');
  }),
);

// Re-stamp one or both signature images on a contract whose original
// sign happened before the canvas worked correctly. The admin draws
// the missing signature(s) on the detail page; this endpoint persists
// the PNGs, updates signature_path columns, and re-renders the PDF.
// The customer's typed name + timestamp + IP stay untouched — only
// the image bound to those evidence fields gets refreshed.
router.post(
  '/:id/restamp-signatures',
  requirePermission('contracts.manage'),
  [
    param('id').isInt({ min: 1 }),
    body('customerSignatureDataUrl').optional({ nullable: true }).isString(),
    body('adminSignatureDataUrl').optional({ nullable: true }).isString(),
  ],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const result = await contractService.restampSignatures(
      parseInt(req.params.id, 10),
      {
        customerSignatureDataUrl: req.body.customerSignatureDataUrl || null,
        adminSignatureDataUrl: req.body.adminSignatureDataUrl || null,
      },
      req.admin?.id,
    );
    return successResponse(res, result, 200, 'Signatures re-stamped and PDF re-rendered');
  }),
);

// Signers and the signing log (#1446). Reading needs contracts.view;
// changing the signers, sending a link again and opening the encrypted
// evidence need contracts.manage. Signers only change on drafts.
router.get(
  '/:id/signers',
  requirePermission('contracts.view'),
  [param('id').isInt({ min: 1 })],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const signingV2 = require('../services/contract/signingV2');
    return successResponse(res, await signingV2.adminOverview(parseInt(req.params.id, 10)));
  }),
);

router.put(
  '/:id/signers',
  requirePermission('contracts.manage'),
  [
    param('id').isInt({ min: 1 }),
    body('order').optional().isIn(['parallel', 'sequential']),
    body('signers').isArray({ min: 1, max: 5 }),
    body('signers.*.name').isString().trim().isLength({ min: 1, max: 255 }),
    body('signers.*.email').isString().trim().isEmail().isLength({ max: 255 }),
  ],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const id = parseInt(req.params.id, 10);
    await require('../services/contract/signers').setSigners(id, { signers: req.body.signers, order: req.body.order });
    return successResponse(res, await require('../services/contract/signingV2').adminOverview(id));
  }),
);

router.post(
  '/:id/signers/:signerId/resend',
  requirePermission('contracts.manage'),
  [param('id').isInt({ min: 1 }), param('signerId').isInt({ min: 1 })],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const signingV2 = require('../services/contract/signingV2');
    return successResponse(res, await signingV2.resendInvitation(
      parseInt(req.params.id, 10), parseInt(req.params.signerId, 10), req.admin?.id,
    ));
  }),
);

// A reminder for one signer (#1446): a new link in the reminder mail — the
// same function the hourly reminder ladder uses.
router.post(
  '/:id/signers/:signerId/remind',
  requirePermission('contracts.manage'),
  [param('id').isInt({ min: 1 }), param('signerId').isInt({ min: 1 })],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const signingV2 = require('../services/contract/signingV2');
    return successResponse(res, await signingV2.sendReminder(
      parseInt(req.params.id, 10), parseInt(req.params.signerId, 10), { adminId: req.admin?.id },
    ));
  }),
);

// The encrypted evidence (IP address, user agent, a decline reason),
// decrypted for a dispute. Every opening is written to the activity log.
router.get(
  '/:id/signing-evidence',
  requirePermission('contracts.manage'),
  [param('id').isInt({ min: 1 })],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const signingV2 = require('../services/contract/signingV2');
    return successResponse(res, { evidence: await signingV2.revealEvidence(parseInt(req.params.id, 10), req.admin?.id) });
  }),
);

router.post(
  '/:id/countersign',
  requirePermission('contracts.manage'),
  [
    param('id').isInt({ min: 1 }),
    body('name').isString().isLength({ min: 1, max: 255 }),
    body('signatureDataUrl').optional({ nullable: true }).isString(),
    body('mode').optional().isIn(['drawn', 'typed']),
  ],
  handleAsync(async (req, res) => {
    validateRequest(req);
    // req.ip only (utils/clientIp): X-Forwarded-For can be set by anyone.
    const ip = clientIpForAudit(req);
    const result = await contractService.recordAdminCountersignature(
      parseInt(req.params.id, 10),
      {
        name: req.body.name, ip, userAgent: req.get('user-agent') || null,
        signatureDataUrl: req.body.signatureDataUrl, mode: req.body.mode,
      },
      req.admin?.id,
    );
    return successResponse(res, result);
  }),
);

/**
 * A wet-signed PDF the admin holds on paper. It completes the contract for
 * everyone, so on a signatures-v2 contract the admin states which customer
 * signers the copy carries (#1446) — `coversSignerIds`, a JSON array or a
 * comma-separated list, since this is a multipart body. The service refuses
 * the upload unless it accounts for every signer who has not signed or
 * declined, and records the answer in the event log. Once any signer has
 * signed in the browser the upload is refused outright
 * (ELECTRONIC_SIGNATURE_PRESENT).
 */
function parseCoversSignerIds(raw) {
  if (raw === undefined || raw === null || raw === '') return [];
  const list = Array.isArray(raw)
    ? raw
    : String(raw).trim().startsWith('[')
      ? (() => { try { return JSON.parse(raw); } catch (_) { return []; } })()
      : String(raw).split(',');
  return (Array.isArray(list) ? list : []).map((value) => Number(String(value).trim()))
    .filter((value) => Number.isInteger(value) && value > 0);
}

router.post(
  '/:id/upload-signed-pdf',
  requirePermission('contracts.manage'),
  [param('id').isInt({ min: 1 })],
  signedPdfUpload.single('file'),
  handleAsync(async (req, res) => {
    // Multer has written the file by now. Whatever refuses the upload from
    // here on — validation, a missing or unsignable contract, a failed
    // write — the file must not stay behind under the storage root.
    try {
      validateRequest(req);
      if (!req.file) {
        return res.status(400).json({ error: 'No file uploaded', code: 'NO_FILE' });
      }
      // The filter above only saw the reported type and the file name. The upload
      // becomes the authoritative signed contract, so its bytes must be a PDF.
      if (!(await validateFileContent(req.file.path, 'application/pdf'))) {
        await fs.promises.unlink(req.file.path).catch(() => {});
        return res.status(400).json({ error: 'The uploaded file is not a PDF.', code: 'INVALID_PDF' });
      }
      const result = await contractService.attachSignedPdfUpload(
        parseInt(req.params.id, 10),
        req.file.path,
        'admin',
        req.admin.id,
        { coversSignerIds: parseCoversSignerIds(req.body && req.body.coversSignerIds) },
      );
      return successResponse(res, result);
    } catch (err) {
      // The service removes the file on the refusals it knows; this covers
      // everything else — unless the contract already points at the file,
      // which means the upload committed and something after it failed.
      // A lookup that fails says nothing either way; the file stays, as an
      // orphan at worst, rather than deleting the PDF a fully_signed contract
      // may point at.
      if (req.file && req.file.path) {
        let verdict = 'unknown';
        try {
          const committed = await db('contracts')
            .where({ id: parseInt(req.params.id, 10), signed_pdf_path: toStoredPath(req.file.path) })
            .first();
          verdict = committed ? 'committed' : 'not_committed';
        } catch (lookupErr) {
          require('../utils/logger').warn('Signed PDF upload: could not verify whether the upload committed; keeping the file', {
            contractId: req.params.id, path: req.file.path, error: lookupErr.message,
          });
        }
        if (verdict === 'not_committed') await fs.promises.unlink(req.file.path).catch(() => {});
      }
      throw err;
    }
  }),
);

// Which customer signers an uploaded paper copy would have to cover: the
// list the upload dialog ticks off (#1446). `electronicSignaturePresent`
// says the upload would be refused because someone already signed in the
// browser.
router.get(
  '/:id/paper-signature-coverage',
  requirePermission('contracts.manage'),
  [param('id').isInt({ min: 1 })],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const signingV2 = require('../services/contract/signingV2');
    const signers = require('../services/contract/signers');
    const contractId = parseInt(req.params.id, 10);
    const rows = await signingV2.awaitingCustomerSigners(contractId);
    return successResponse(res, {
      signers: rows.map(signers.signerToApi).map((s) => ({ id: s.id, position: s.position, name: s.name, status: s.status })),
      // A signature given in the browser rules the paper copy out entirely.
      electronicSignaturePresent: await signingV2.electronicSignaturePresent(contractId),
    });
  }),
);

router.get(
  '/:id/pdf',
  requirePermission('contracts.view'),
  [param('id').isInt({ min: 1 })],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const data = await contractService.getContractById(parseInt(req.params.id, 10));
    if (!data) return res.status(404).json({ error: 'Contract not found' });
    if (!data.contract.pdf_path) {
      return res.status(404).json({ error: 'PDF not yet rendered', code: 'PDF_MISSING' });
    }
    if (!fs.existsSync(resolveStoredPath(data.contract.pdf_path) || '')) {
      return res.status(404).json({ error: 'PDF file missing from disk', code: 'PDF_MISSING_ON_DISK' });
    }
    // Defence-in-depth: reject any path that resolves outside the
    // contract storage roots before we open the stream. Today the DB
    // paths are always written by the service layer, but a future
    // migration bug or hand-edited row should not turn this endpoint
    // into an arbitrary-file-read primitive.
    const safePath = assertContractPdfPath(data.contract.pdf_path);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `inline; filename="${data.contract.contract_number}.pdf"`,
    );
    // existsSync above does not close the window: the read stream opens
    // lazily, and a file removed in between errors outside handleAsync.
    pipeStreamToResponse(fs.createReadStream(safePath), res, { context: `contract ${data.contract.id} PDF` });
  }),
);

router.get(
  '/:id/signed-pdf',
  requirePermission('contracts.view'),
  [param('id').isInt({ min: 1 })],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const data = await contractService.getContractById(parseInt(req.params.id, 10));
    if (!data) return res.status(404).json({ error: 'Contract not found' });
    if (!data.contract.signed_pdf_path) {
      return res.status(404).json({ error: 'No signed PDF uploaded', code: 'SIGNED_PDF_MISSING' });
    }
    if (!fs.existsSync(resolveStoredPath(data.contract.signed_pdf_path) || '')) {
      return res.status(404).json({ error: 'Signed PDF missing from disk', code: 'SIGNED_PDF_MISSING_ON_DISK' });
    }
    const safePath = assertContractPdfPath(data.contract.signed_pdf_path);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `inline; filename="${data.contract.contract_number}-signed.pdf"`,
    );
    pipeStreamToResponse(fs.createReadStream(safePath), res, { context: `contract ${data.contract.id} signed PDF` });
  }),
);

// The signing certificate — the evidence record issued when the contract was
// completed (#1446). Until this route existed it only ever left the server as
// an email attachment.
router.get(
  '/:id/certificate',
  requirePermission('contracts.view'),
  [param('id').isInt({ min: 1 })],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const { readCertificate } = require('../services/contract/signatureAssets');
    const { fileName, buffer } = await readCertificate(parseInt(req.params.id, 10));
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', buildContentDisposition(fileName, 'attachment'));
    return res.send(buffer);
  }),
);

// Change history (migration 219): every change to this contract, and its
// included blocks, with old and new values, oldest first.
router.get(
  '/:id/history',
  requirePermission('contracts.view'),
  [param('id').isInt({ min: 1 })],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const entries = await accountingHistory.listHistory('contract', parseInt(req.params.id, 10));
    return successResponse(res, { entries });
  }),
);

// Audit trail — chronological activity_logs entries for this contract.
// Used by the AuditTrailCard on the admin detail page; read-only.
router.get(
  '/:id/audit-trail',
  requirePermission('contracts.view'),
  [param('id').isInt({ min: 1 })],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const entries = await contractService.getAuditTrail(parseInt(req.params.id, 10));
    return successResponse(res, { entries });
  }),
);

// Integrity check — re-hashes pdf_path + signed_pdf_path on disk and
// compares to the stored pdf_sha256 / signed_pdf_sha256. Lets the admin
// confirm a contract PDF on disk still matches what was issued, catching
// backup-corruption / manual-edit cases without needing to drop to a shell.
// The itemised integrity report (#1446): every artefact re-hashed against
// what was recorded, the event chain, the manifest. `?format=pdf` renders it
// as a one-page report. Each run is logged with its overall result.
router.get(
  '/:id/verify-integrity',
  requirePermission('contracts.view'),
  [param('id').isInt({ min: 1 }), query('format').optional().isIn(['json', 'pdf'])],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const report = await require('../services/contract/integrity')
      .integrityReport(parseInt(req.params.id, 10), { adminId: req.admin?.id });
    if (req.query.format !== 'pdf') return successResponse(res, report);
    const contract = await db('contracts').where({ id: report.contractId }).first('language');
    const profile = (await db('business_profile').where({ id: 1 }).first()) || {};
    const theme = await require('../services/pdfThemeService').resolveTheme('contract');
    const buffer = await require('../services/pdf/integrityReport').renderIntegrityReport({
      report,
      locale: (contract && contract.language) || 'de',
      theme,
      issuer: { pdfFontFamily: profile.pdf_font_family || null, companyName: profile.company_name || null },
    });
    res.set('Content-Type', 'application/pdf');
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Content-Disposition', buildContentDisposition(`${report.contractNumber}-integrity.pdf`, 'attachment'));
    return res.send(buffer);
  }),
);

router.get(
  '/:id/preview',
  requirePermission('contracts.view'),
  [param('id').isInt({ min: 1 })],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const buffer = await contractService.renderContractPdfBuffer(parseInt(req.params.id, 10));
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="contract-preview.pdf"');
    return res.send(buffer);
  }),
);

module.exports = router;
