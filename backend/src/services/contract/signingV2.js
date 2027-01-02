'use strict';

/**
 * Signatures v2 (#1446).
 *
 * - Every customer signer signs with their own link, after confirming their
 *   email with a code (or from a customer-portal login with that email).
 * - Signers sign in parallel, or one after the other when the contract is
 *   sequential; the issuer counter-signs only once every customer has.
 * - Each signature is stamped into the signer's slot from the document's
 *   record, inside a transaction that locks the contract, so two signers
 *   signing at once can't overwrite each other's stamp.
 * - Every step goes into the chained event log (signingEvents). Completion
 *   draws the identifier band and issues the signing certificate.
 * - IP address and user agent are stored encrypted (when the "store IP"
 *   setting is on), never returned by the API except to the evidence view.
 *
 * Contracts sent before this (signing_version NULL) keep the single-link
 * flow in signatures.js.
 */

const fs = require('fs');
const crypto = require('crypto');
const { db, logActivity } = require('../../database/db');
const { readDocumentDateFormat } = require('../../utils/documentDateFormat');
const logger = require('../../utils/logger');
const { AppError } = require('../../utils/errors');
const { getAppSetting } = require('../../utils/appSettings');
const { getFrontendBaseUrl } = require('../../utils/frontendUrl');
const { formatShortDate } = require('../../utils/dateFormatter');
const { assertContractPdfPath } = require('../../utils/safePath');
const { resolveStoredPath, toStoredPath } = require('../../utils/storedPath');
const fieldEncryption = require('../../utils/fieldEncryption');
const emailProcessor = require('../emailProcessor');
const pdfStampService = require('../pdfStampService');
const documentArtifactService = require('../documentArtifactService');
const { ensureContractEmailTemplatesSeeded } = require('../contractEmailTemplates');
const signers = require('./signers');
const signingEvents = require('./signingEvents');
const { hasColumnCached } = require('../../utils/schemaCache');
const { canonicalSha256 } = require('../../utils/canonicalJson');
const { auditedUpdate } = require('../accountingHistory');
const {
  adminActor, customerPublicActor, emitContractEvent, maybeStoreIp, releaseQuoteOnDeadContract,
} = require('./helpers');
const { persistContractPdf, persistSignatureImage } = require('./signatureAssets');
const consents = require('./consents');

const VERSION = 2;
const CONSENT_VERSION = 'v1';
// Out to the signers: signing, or (first) collecting the customer's details.
const OPEN_STATUSES = ['sent', 'awaiting_data'];

const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');
const isV2 = (contract) => Number(contract && contract.signing_version) === VERSION;
const signerName = (row) => fieldEncryption.tryDecrypt(row.name_enc) || '';
const signerEmail = (row) => fieldEncryption.tryDecrypt(row.email_enc) || '';

function pdfInternals() {
  return require('../pdfService')._internal;
}

// ---------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------

/** The renderer's slot list: one per signer, customers first, the issuer last. */
function slotsFor(rows, locale) {
  const { t } = pdfInternals();
  return rows.map((row) => ({
    key: row.slot_key,
    role: row.role,
    label: t(locale, row.role === 'issuer' ? 'signature_signer_issuer' : 'signature_signer_customer'),
    name: signerName(row),
  }));
}

function invitationExpiry(contract) {
  return contract.valid_until
    ? new Date(new Date(contract.valid_until).getTime() + 14 * 24 * 60 * 60 * 1000)
    : new Date(Date.now() + 60 * 24 * 60 * 60 * 1000);
}

// Settings → General's date format; unset, the business country's default.
const readDateFormat = readDocumentDateFormat;

/** Theme and font settings for the stamp overlay — read before any transaction opens. */
async function stampFontOptions() {
  const profile = (await db('business_profile').where({ id: 1 }).first()) || {};
  return {
    issuer: { pdfFontFamily: profile.pdf_font_family || null },
    theme: await require('../pdfThemeService').resolveTheme('contract'),
  };
}

/** "14.09.2026, 14:32 (GMT+2)" */
function formatSignedAt(date, dateFormat) {
  const { formatDate } = pdfInternals();
  const parts = new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit', minute: '2-digit', hour12: false, timeZoneName: 'shortOffset',
  }).formatToParts(date);
  const part = (type) => (parts.find((p) => p.type === type) || {}).value || '';
  return `${formatDate(date, dateFormat)}, ${part('hour')}:${part('minute')} (${part('timeZoneName')})`;
}

function captionLines({ locale, name, signedAt, mode, via, dateFormat }) {
  const { t } = pdfInternals();
  return [
    `${t(locale, 'signed_label_name')}: ${name}`,
    `${t(locale, 'signed_label_date')}: ${formatSignedAt(signedAt, dateFormat)}`,
    `${t(locale, `signature_method_${mode}`)} · ${t(locale, `signature_verified_${via}`)}`,
  ];
}

async function unsignedManifest(contractId, conn) {
  const doc = await conn('generated_documents')
    .where({ doc_type: 'contract', doc_id: contractId, kind: 'unsigned' })
    .orderBy('id', 'desc')
    .first();
  try {
    return doc && doc.manifest ? JSON.parse(doc.manifest) : null;
  } catch (_) {
    return null;
  }
}

/**
 * What a signature is bound to, re-read under the contract's lock (#1446):
 * the frozen content recomputed against its stored sha256, and the
 * attachment manifest stored with the sent PDF recomputed against the
 * sha256 frozen at send. Either one disagreeing means the record changed
 * after it went out, and nobody signs it — nothing is written.
 *
 * Contracts sent before the manifest hash existed carry none and are not
 * checked for it. Returns the manifest sha256 the signature is bound to.
 */
function assertUnchangedSinceSend(contract, manifest) {
  const changed = () => new AppError(
    'This contract changed after it was sent, so it can\'t be signed. Please contact the sender.',
    409, 'CONTRACT_CHANGED',
  );
  if (contract.rendered_content_sha256 && !contract.rendered_content_redacted_at) {
    // A hash with no snapshot is a lost snapshot, not a legacy contract: it
    // would otherwise sign without the declarations frozen into it.
    const { parseContentSnapshot } = require('./renderContext');
    const snapshot = contract.rendered_content ? parseContentSnapshot(contract.rendered_content) : null;
    if (!snapshot || canonicalSha256(snapshot) !== contract.rendered_content_sha256) throw changed();
  }
  if (!contract.attachment_manifest_sha256) return null;
  const actual = require('./attachments').manifestSha256(manifest);
  if (actual !== contract.attachment_manifest_sha256) throw changed();
  return actual;
}

function slotFrom(manifest, key) {
  const slot = manifest && Array.isArray(manifest.slots) ? manifest.slots.find((s) => s.key === key) : null;
  if (!slot) throw new AppError('This signer has no signature slot in the document record', 500, 'SIGNATURE_SLOT_MISSING');
  return slot;
}

/** The PDF as it stands (the latest signed copy, or the sent one). */
function currentPdf(contract) {
  const file = resolveStoredPath(contract.signed_pdf_path || contract.pdf_path);
  if (!file || !fs.existsSync(file)) throw new AppError('The contract PDF is missing', 500, 'PDF_MISSING');
  return fs.readFileSync(assertContractPdfPath(file));
}

/**
 * The declarations frozen into a contract's content snapshot at send
 * (#1446), or null for a contract sent before they existed — that one
 * still signs with the single "I agree" confirmation.
 */
function frozenConsents(contract) {
  const snapshot = require('./renderContext').parseContentSnapshot(contract.rendered_content);
  if (!snapshot || !Array.isArray(snapshot.consents) || !snapshot.consents.length) return null;
  return consents.parseConsents(snapshot.consents);
}

function readSignature(input, requireDrawn, { needsAccepted = true } = {}) {
  const name = String((input && input.name) || '').trim().slice(0, 255);
  if (needsAccepted && (input && input.accepted) !== true) {
    throw new AppError('Confirm that you have read and agree to the contract.', 400, 'TOS_REQUIRED');
  }
  if (!name) throw new AppError('Your name is required.', 400, 'NAME_REQUIRED');
  const mode = input.mode === 'typed' ? 'typed' : 'drawn';
  if (mode === 'typed' && requireDrawn) {
    throw new AppError('A drawn signature is required for this contract.', 400, 'SIGNATURE_REQUIRED');
  }
  if (mode === 'drawn' && !input.signatureDataUrl) {
    throw new AppError('Draw your signature, or type your name instead.', 400, 'SIGNATURE_REQUIRED');
  }
  return { name, mode };
}

function removeQuietly(file) {
  if (!file) return;
  try {
    if (fs.existsSync(file)) fs.unlinkSync(file);
  } catch (err) {
    logger.warn('Could not remove a file after a failed signature', { file, message: err.message });
  }
}

async function adminDashboardUrl(contractId) {
  const frontendUrl = (await getFrontendBaseUrl()) || 'http://localhost:3000';
  return `${frontendUrl}/admin/clients/contracts/${contractId}`;
}

/** Mail to the business address (Settings → business profile). */
async function notifyAdmin(templateKey, data) {
  const profile = await db('business_profile').where({ id: 1 }).first();
  const to = profile && profile.email;
  if (!to) {
    logger.warn('No business email to notify about a contract', { templateKey });
    return;
  }
  try {
    await emailProcessor.queueEmail(null, to, templateKey, data);
  } catch (err) {
    logger.warn('Failed to queue a contract notification', { templateKey, message: err.message });
  }
}

// What of an error may reach the admin's page: an application code such as
// SIGNER_EMAIL_UNREADABLE. A message can be a raw SQL statement or a mail
// server's reply; it goes to the server log only.
const SAFE_FAILURE_CODE = /^[A-Z][A-Z0-9_]{1,63}$/;

function safeFailureCode(err) {
  return err && typeof err.code === 'string' && SAFE_FAILURE_CODE.test(err.code) ? err.code : null;
}

/**
 * A step that failed after its change committed — an invitation, a
 * reminder, the freeze after collected details, or what follows a
 * signature (the next signer's invitation, the certificate, the completion
 * emails). What committed stands, so this can't throw; it records the step
 * and a safe code on the contract, where the signing overview shows it and
 * the admin can run the step again. The error's detail is logged, not stored.
 */
async function recordFollowUpFailure(contractId, step, err) {
  logger.error('A contract follow-up step failed', { contractId, step, code: err && err.code, message: err && err.message });
  try {
    await auditedUpdate(db, 'contracts', { id: contractId }, {
      follow_up_failed_at: new Date().toISOString(),
      follow_up_error: `${step}:${safeFailureCode(err) || 'FAILED'}`,
    }, { source: `contract.follow_up.${step}` });
  } catch (markErr) {
    logger.warn('Could not record the failed follow-up step', { contractId, message: markErr.message });
  }
}

/**
 * Follow-up steps went through: clear the marker. With `steps`, only a
 * marker one of those steps set — a clean signature must not hide an
 * unrelated failed reminder or freeze.
 */
async function clearFollowUpFailure(contractId, { steps = null } = {}) {
  try {
    const match = (q) => {
      q.where({ id: contractId }).whereNotNull('follow_up_failed_at');
      if (steps) q.where((b) => { for (const step of steps) b.orWhere('follow_up_error', 'like', `${step}:%`); });
    };
    await auditedUpdate(db, 'contracts', match,
      { follow_up_failed_at: null, follow_up_error: null }, { source: 'contract.follow_up.cleared' });
  } catch (err) {
    logger.warn('Could not clear the failed follow-up marker', { contractId, message: err.message });
  }
}

async function bestEffortLog(type, meta, actor) {
  try {
    await logActivity(type, meta, null, actor);
  } catch (_) { /* logging is best-effort */ }
}

// ---------------------------------------------------------------------
// Sending and invitations
// ---------------------------------------------------------------------

/** What goes with an invitation: the sent PDF (unless switched off) and separate attachments. */
async function invitationAttachments(contract) {
  const list = [];
  if ((await getAppSetting('crm_contracts_pdf_attachment_enabled')) !== false && contract.pdf_path) {
    list.push({ filename: `${contract.contract_number}.pdf`, contentPath: resolveStoredPath(contract.pdf_path) || contract.pdf_path, contentType: 'application/pdf' });
  }
  const attachments = require('./attachments');
  for (const row of await attachments.loadContractAttachments(contract.id)) {
    if (row.delivery !== 'separate') continue;
    const { absolute } = attachments.readStoredFile(row);
    list.push({ filename: attachments.downloadName(row.name), contentPath: absolute, contentType: 'application/pdf' });
  }
  return list.length ? list : undefined;
}

/**
 * While a contract collects the customer's details first (`awaiting_data`,
 * dataCollection.js), only the first signer may act: they are the one
 * invited, reminded and let in. Afterwards the usual rule applies.
 */
function dueSigners(contract, rows) {
  const due = signers.signersDue(contract, rows);
  return contract.status === 'awaiting_data' ? due.filter((r) => Number(r.position) === 1) : due;
}

/**
 * The signer's address, or an error when it can't be read — a lost evidence
 * key decrypts to nothing, and a mail to '' must never be queued as if it
 * had gone somewhere.
 */
function deliverableEmail(row) {
  const email = signerEmail(row);
  if (!email) {
    throw new AppError('The signer\'s email address can\'t be read (check the evidence key).', 500, 'SIGNER_EMAIL_UNREADABLE');
  }
  return email;
}

async function sendInvitation(contract, row, token, template = 'contract_sent') {
  const to = deliverableEmail(row);
  const frontendUrl = (await getFrontendBaseUrl()) || 'http://localhost:3000';
  // Asking for details carries nothing of the contract: no title, no PDF, no
  // attachment — it isn't frozen yet, and the link is not verified yet.
  const asksForDetails = contract.status === 'awaiting_data';
  // The business's country picks the date order (MM/DD/YYYY in the US).
  const profile = await db('business_profile').where({ id: 1 }).first('country_code');
  return emailProcessor.queueEmail(null, to, asksForDetails ? 'contract_data_request' : template, {
    contract_number: contract.contract_number,
    customer_name: signerName(row),
    response_url: `${frontendUrl}/contract/${token}`,
    title: asksForDetails ? '' : (contract.title || ''),
    event_name: asksForDetails ? '' : (contract.event_name || ''),
    valid_until: formatShortDate(contract.valid_until, profile && profile.country_code),
    attachments: asksForDetails ? undefined : await invitationAttachments(contract),
  }, { customerAccountId: contract.customer_account_id });
}

/**
 * Lock the contract's customer row and say whether a link may be issued.
 * Erasure ends every way in and deactivates the account in one
 * transaction that takes this row first; a link issued under this lock is
 * either committed before it (and revoked by it) or refused after it.
 */
async function customerMayReceiveLink(trx, contract) {
  const customer = await trx('customer_accounts').where({ id: contract.customer_account_id }).forUpdate().first('is_active');
  return !customer || !(customer.is_active === false || customer.is_active === 0);
}

/**
 * Invite the customer signers who may sign now and haven't been invited:
 * all of them, or the next one of a sequential contract.
 */
async function inviteDue(contractId, actor = { type: 'system' }) {
  const contract = await db('contracts').where({ id: contractId }).first();
  const due = dueSigners(contract, await signers.listSigners(contractId)).filter((row) => row.status === 'pending');
  const expiresAt = invitationExpiry(contract);
  let invited = 0;
  for (const row of due) {
    let token;
    // A customer who takes no administrative emails (migration 300) still
    // gets the invitation: it is what lets them sign in the portal. But the
    // mail carrying the link is held back, so the chain the audit certificate
    // prints must not say "Signing link sent".
    const portalOnly = await require('../_adminEmailOptOut').isHeldBackFor(contract.customer_account_id, signerEmail(row));
    try {
      token = await db.transaction(async (trx) => {
        if (!(await customerMayReceiveLink(trx, contract))) return null;
        const created = await signers.createInvitation(trx, row.id, expiresAt, { fromStatuses: ['pending'] });
        await signingEvents.appendEvent(trx, contractId, {
          type: portalOnly ? 'invited_portal' : 'invited',
          actorType: actor.type === 'admin' ? 'admin' : 'system', actorLabel: actor.name || null, signerId: row.id,
        });
        return created;
      });
    } catch (err) {
      // Invited (or signed) by another run since the read above: theirs stands.
      if (err.code === 'SIGNER_NOT_DUE') continue;
      throw err;
    }
    // The customer was erased (or deactivated): nobody gets a link.
    if (token === null) break;
    // The invitation is committed before the mail goes out; undo it when the
    // send fails, or the signer sits at `invited` with a link nobody received
    // and every later inviteDue skips them.
    try {
      await sendInvitation(contract, row, token);
    } catch (err) {
      await signers.undoInvitation(row.id);
      // An address that can't be read is recorded on the contract for the
      // admin, and the other signers still get their links.
      if (err.code !== 'SIGNER_EMAIL_UNREADABLE') throw err;
      await recordFollowUpFailure(contractId, 'invitation', err);
      continue;
    }
    invited += 1;
  }
  return invited;
}

/** Before the send renders: the signers (the customer by default) and their slots. */
async function prepareSend(contract) {
  const rows = await db.transaction((trx) => signers.ensureSigners(trx, contract));
  return { rows, slots: slotsFor(rows, contract.language || 'de') };
}

/** After the send stored the PDF: mark it sent, log it, invite the signers. */
async function completeSend(contractId, {
  pdfPath, pdfSha256, adminId, freeze = null, lockVersion = null, sendInputs = null, fromStatus = 'draft',
}) {
  const actor = await adminActor(adminId);
  await db.transaction(async (trx) => {
    const now = new Date();
    // One claim for the whole send: the contract must still be the draft that
    // was rendered — same status, same lock_version — or this send is not the
    // one going out. Two overlapping sends, or an edit saved between the
    // render and here, lose it, and nothing they carry is written.
    const history = { actor: adminId, source: 'contract.send' };
    // The claim: still the draft that was rendered, same lock_version.
    // `awaiting_data` once the customer's details are in (dataCollection.js).
    const claim = (query) => {
      query.where({ id: contractId, status: fromStatus });
      if (lockVersion != null) query.where('lock_version', lockVersion);
    };
    // Lock order on PostgreSQL: the customer, then the contract, then the
    // signer rows. Erasure and every link issue take the customer row first
    // (customerMayReceiveLink); setSigners takes the contract, then the
    // signers. Any other order deadlocks against one of them.
    const pg = trx.client.config.client === 'pg';
    if (pg && sendInputs) {
      const target = await trx('contracts').where({ id: contractId }).first('customer_account_id');
      if (target && target.customer_account_id != null) {
        await trx('customer_accounts').where({ id: target.customer_account_id }).forUpdate().first('id');
      }
    }
    const draftQuery = trx('contracts').modify(claim);
    if (pg) draftQuery.forUpdate();
    const draft = await draftQuery.first();
    if (!draft) {
      throw new AppError(
        'This contract changed while it was being sent. Reload it and send again.',
        409, 'CONTRACT_CHANGED',
      );
    }
    // The customer and the signers are not under the contract's lock: still
    // the ones the PDF was rendered with (and the review checked), read with
    // their rows locked until this commits.
    if (sendInputs && await signers.readSendInputsSha256(trx, draft, { lock: true }) !== sendInputs) {
      throw new AppError(
        'The customer or the signers changed while the contract was being sent. Reload it and send again.',
        409, 'CONTRACT_CHANGED',
      );
    }
    // The text the rendered PDF shows, frozen with it (see sending.js).
    if (freeze) {
      const content = JSON.parse(freeze.renderedContent);
      await require('../albumProducts/retention').retain(trx, 'contract', contractId, content?.quote?.lineItems || []);
      for (const inc of freeze.inclusions) {
        await auditedUpdate(trx, 'contract_block_inclusions', { id: inc.id },
          { ...inc.columns, updated_at: now }, history);
      }
    }
    const sent = await auditedUpdate(trx, 'contracts', claim, {
      status: 'sent',
      sent_at: now.toISOString(),
      pdf_path: pdfPath,
      pdf_sha256: pdfSha256,
      signing_version: VERSION,
      lock_version: (Number(draft.lock_version) || 1) + 1,
      ...(freeze ? {
        rendered_content: freeze.renderedContent,
        rendered_content_sha256: freeze.contentSha256,
        attachment_manifest_sha256: freeze.manifestSha256 || null,
      } : {}),
      updated_at: now,
    }, history);
    // Frozen after the customer's details came in: the reminder ladder
    // starts again from here, not from the details request.
    if (sent && fromStatus === 'awaiting_data') {
      await trx('contract_signers').where({ contract_id: contractId }).update({ reminder_count: 0, reminded_at: null });
    }
    if (!sent) {
      throw new AppError(
        'This contract changed while it was being sent. Reload it and send again.',
        409, 'CONTRACT_CHANGED',
      );
    }
    const contract = await trx('contracts').where({ id: contractId }).first();
    await signingEvents.appendEvent(trx, contractId, {
      type: 'sent',
      // The freeze after collected details runs with no admin behind it.
      actorType: adminId ? 'admin' : 'system',
      actorLabel: actor.name || null,
      artifactSha256: pdfSha256,
      payload: {
        contentSha256: contract.rendered_content_sha256 || null,
        manifestSha256: contract.attachment_manifest_sha256 || null,
        order: contract.signing_order || 'parallel',
      },
    });
  });
  return inviteAfterCommit(contractId, actor);
}

/**
 * Invite the due signers of a contract whose state change has committed.
 * The contract is out whatever the mail does: a failed invitation is
 * recorded on it, the hourly sweep invites whoever is left pending, and
 * the caller answers with a warning instead of an error — an error there
 * reads as "nothing happened" and invites a second send.
 */
async function inviteAfterCommit(contractId, actor) {
  try {
    return { invited: await inviteDue(contractId, actor), invitationFailed: false };
  } catch (err) {
    await recordFollowUpFailure(contractId, 'invitation', err);
    return { invited: 0, invitationFailed: true };
  }
}

/**
 * A new link for one signer; the old one and its sessions stop working. The
 * admin's resend and a reminder both come through here — links are stored
 * as hashes only, so the one already sent can never be sent again.
 */
async function reissueInvitation(contractId, signerId, { actor, event, payload = {}, template = 'contract_sent' }) {
  const contract = await db('contracts').where({ id: contractId }).first();
  if (!contract) throw new AppError('Contract not found', 404);
  if (!isV2(contract) || !OPEN_STATUSES.includes(contract.status)) {
    throw new AppError('Links can only be sent again while the contract is out for signature', 409, 'CONTRACT_NOT_SIGNABLE');
  }
  const rows = await signers.listSigners(contractId);
  const row = rows.find((r) => r.id === Number(signerId));
  if (!row || row.role !== 'customer') throw new AppError('Signer not found', 404, 'SIGNER_NOT_FOUND');
  if (!dueSigners(contract, rows).some((r) => r.id === row.id)) {
    throw new AppError('This signer can\'t sign yet, or has already signed', 409, 'SIGNER_NOT_DUE');
  }
  // No administrative emails (migration 300): the mail carrying the new link
  // would be held back, yet the old link would stop working and the chain
  // would record a resend nobody received. Refuse instead.
  if (await require('../_adminEmailOptOut').isHeldBackFor(contract.customer_account_id, signerEmail(row))) {
    throw new AppError('This customer takes no administrative emails, so no link can be sent to them. They sign in the customer portal or on paper.', 409, 'NO_ADMIN_EMAILS');
  }
  const token = await db.transaction(async (trx) => {
    // An erased customer's partly signed contract stays `sent` with every way
    // in revoked; a new link must not open it again. Customer row first, as
    // erasure locks it.
    if (!(await customerMayReceiveLink(trx, contract))) throw new AppError('Customer is deactivated', 409);
    // Re-checked under the lock: an expiry or a decline committing since the
    // read above must not get a fresh link, nor an event past its seal.
    const current = await trx('contracts').where({ id: contractId }).forUpdate().first('status');
    if (!current || current.status !== contract.status) {
      throw new AppError('Links can only be sent again while the contract is out for signature', 409, 'CONTRACT_NOT_SIGNABLE');
    }
    const created = await signers.createInvitation(trx, row.id, invitationExpiry(contract));
    await signingEvents.appendEvent(trx, contractId, {
      type: event,
      actorType: actor.type === 'admin' ? 'admin' : 'system',
      actorLabel: actor.name || null,
      signerId: row.id,
      payload,
    });
    return created;
  });
  try {
    return await sendInvitation(contract, row, token, template);
  } catch (err) {
    await signers.undoInvitation(row.id);
    throw err;
  }
}

/** A new link for one signer (the old one stops working). */
async function resendInvitation(contractId, signerId, adminId) {
  const actor = await adminActor(adminId);
  await reissueInvitation(contractId, signerId, { actor: { ...actor, type: 'admin' }, event: 'invitation_resent' });
  // The admin's resend settles a failed invitation once nobody who may sign
  // is left without a link; the page shouldn't keep warning until the sweep.
  const contract = await db('contracts').where({ id: contractId }).first();
  if (contract && !dueSigners(contract, await signers.listSigners(contractId)).some((r) => r.status === 'pending')) {
    await clearFollowUpFailure(contractId, { steps: ['invitation', 'next_invitation'] });
  }
  return { resent: true };
}

/**
 * Remind a signer who hasn't signed yet (#1446): a new link in the reminder
 * mail, which says the earlier links no longer work. The hourly sweep sends
 * the steps of `crm_contracts_reminder_days`; the admin's "Send reminder"
 * comes through here too.
 *
 * `reminder_count` is the claim. It moves from the count the caller saw to
 * the next one only while the signer is still `invited`; the run that
 * didn't change the row sends nothing, so two replicas can't both send a
 * step. If the reminder then fails, the claim is handed back.
 */
async function sendReminder(contractId, signerId, { adminId = null, expectedCount = null } = {}) {
  const row = await db('contract_signers').where({ id: Number(signerId), contract_id: contractId }).first();
  if (!row || row.role !== 'customer') throw new AppError('Signer not found', 404, 'SIGNER_NOT_FOUND');
  const count = expectedCount == null ? (Number(row.reminder_count) || 0) : expectedCount;
  const claimed = await db('contract_signers')
    .where({ id: row.id, status: 'invited', reminder_count: count })
    .update({ reminder_count: count + 1, reminded_at: new Date().toISOString() });
  if (!claimed) {
    if (expectedCount != null) return { reminded: false };
    throw new AppError('This signer can\'t be reminded now: they haven\'t been invited yet, or have already answered.', 409, 'SIGNER_NOT_DUE');
  }
  const actor = adminId ? { ...(await adminActor(adminId)), type: 'admin' } : { type: 'system', name: null };
  let queued;
  try {
    queued = await reissueInvitation(contractId, row.id, {
      actor,
      event: 'reminded',
      payload: { step: count + 1, ...(adminId ? { manual: true } : {}) },
      template: 'contract_signature_reminder',
    });
  } catch (err) {
    await db('contract_signers').where({ id: row.id, reminder_count: count + 1 })
      .update({ reminder_count: count, reminded_at: row.reminded_at || null });
    throw err;
  }
  // Only a reminder that was queued to go out ('suppressed' is held back).
  if (queued === true) {
    try {
      const contract = await db('contracts').where({ id: contractId }).first();
      // The contract's customer only when they are this signer: another
      // signer's phone is not the customer's.
      const holder = await isAccountHolder(contract, row);
      // Asking for details carries no title, as the mail itself (sendInvitation).
      const asksForDetails = contract.status === 'awaiting_data';
      await require('../webhookService').fireReminderSent({
        reminderType: 'contract_signature',
        templateKey: asksForDetails ? 'contract_data_request' : 'contract_signature_reminder',
        customer: holder ? contract.customer_account_id : null,
        recipient: { name: signerName(row) || null, email: signerEmail(row) || null },
        subject: { type: 'contract', id: contract.id },
        details: {
          contract: {
            id: contract.id,
            contract_number: contract.contract_number || null,
            title: asksForDetails ? null : (contract.title || null),
            status: contract.status,
            customer_account_id: contract.customer_account_id || null,
          },
          signer_id: row.id,
          step: count + 1,
          manual: Boolean(adminId),
        },
      });
    } catch (err) {
      logger.warn('Failed to fire reminder.sent for a contract reminder', { contractId, error: err.message });
    }
  }
  return { reminded: true, step: count + 1 };
}

/** Cancelling a v2 contract withdraws every link and session. */
async function revokeOnCancel(contractId, adminId) {
  const actor = await adminActor(adminId);
  await db.transaction(async (trx) => {
    await signers.revokeAccess(trx, contractId);
    await signingEvents.appendEvent(trx, contractId, { type: 'revoked', actorType: 'admin', actorLabel: actor.name || null });
  });
}

// ---------------------------------------------------------------------
// The signer's side
// ---------------------------------------------------------------------

function assertReachable(contract, signer) {
  if (!isV2(contract) || signer.role !== 'customer') {
    throw new AppError('Signing link not found', 404, 'SIGNING_LINK_INVALID');
  }
  if (['cancelled', 'draft'].includes(contract.status)) {
    throw new AppError('This contract has been withdrawn', 410, 'CONTRACT_WITHDRAWN');
  }
}

/**
 * The invitation path — the emailed link, its code and the session it mints —
 * only works while the contract is still out for signature. A completed or
 * declined contract has an audit certificate naming the chain head it was
 * issued at, and a code request or a verification appends events past it.
 */
function assertInvitable(contract, signer) {
  assertReachable(contract, signer);
  if (contract.status === 'expired') {
    throw new AppError('The time to sign this contract has run out. Ask the sender for a new one.', 410, 'CONTRACT_EXPIRED');
  }
  // While the customer's details are collected, only the first signer's link
  // is live; any other is refused like one for a withdrawn contract.
  const collecting = contract.status === 'awaiting_data' && Number(signer.position) === 1;
  if (contract.status !== 'sent' && !collecting) {
    throw new AppError('This contract is no longer waiting for signatures', 410, 'CONTRACT_NOT_SIGNABLE');
  }
}

/**
 * What an unverified link shows: enough to recognise it, nothing about the
 * customer. Not the contract number either: the code step needs only the
 * issuer, the language and the masked address, and the number is shown once
 * the code is entered.
 */
async function invitationSummary(token) {
  const { signer, contract } = await signers.findInvitation(token);
  assertInvitable(contract, signer);
  const publicView = require('./publicView');
  const profile = await db('business_profile').where({ id: 1 }).first();
  return {
    status: contract.status,
    language: contract.language,
    issuer: await publicView.issuerSummary(profile),
    signer: { status: signer.status, maskedEmail: signers.maskEmail(signerEmail(signer)) },
  };
}

async function requestCode(token) {
  const { signer, contract } = await signers.findInvitation(token);
  assertInvitable(contract, signer);
  await ensureContractEmailTemplatesSeeded(db, logger);
  const { code, otpId, ttlMinutes, resendAfterSeconds } = await signers.issueOtp(signer.id);
  const email = signerEmail(signer);
  // Sent now, not queued — the way the quote and contract verification code
  // goes out (#1465). A queued code was "sent" as far as the page could
  // tell even when no mail server would ever deliver it, and the signer
  // waited for an email that didn't come. A code that fails to send is
  // removed again and the page says so.
  try {
    await emailProcessor.sendTemplateEmail(email, 'contract_signing_code', {
      contract_number: contract.contract_number,
      customer_name: signerName(signer),
      code,
      ttl_minutes: ttlMinutes,
    });
  } catch (err) {
    await signers.discardOtp(otpId);
    // No address and no code in the log line.
    logger.warn('Contract signing code email failed', { contractId: contract.id, signerId: signer.id, err: err.message });
    throw new AppError('The code could not be sent right now. Please try again later.', 503, 'EMAIL_UNAVAILABLE');
  }
  await signers.retireEarlierOtps(signer.id, otpId);
  await signingEvents.appendEvent(db, contract.id, { type: 'code_sent', actorType: 'system', signerId: signer.id });
  return { maskedEmail: signers.maskEmail(email), ttlMinutes, resendAfterSeconds };
}

async function verifyCode(token, code) {
  const { signer, contract } = await signers.findInvitation(token);
  assertInvitable(contract, signer);
  try {
    await signers.verifyOtp(signer.id, code);
  } catch (err) {
    // Wrong codes are counted per contract (signingSignals).
    err.signalContractId = contract.id;
    throw err;
  }
  const session = await openSession(contract.id, signer, 'otp');
  return { sessionToken: session.token, expiresAt: session.expiresAt };
}

/**
 * Mint a session and record the verification, under the contract's lock and
 * only while it is still out for signature. The status was checked before the
 * code was sent; a countersignature committing in between would otherwise
 * leave a `verified` event past the chain head the certificate printed —
 * which is the thing sealing exists to prevent.
 */
async function openSession(contractId, signer, via) {
  return db.transaction(async (trx) => {
    const current = await trx('contracts').where({ id: contractId }).forUpdate().first();
    const collecting = current && current.status === 'awaiting_data' && Number(signer.position) === 1;
    if (!current || (current.status !== 'sent' && !collecting)) {
      throw new AppError('This contract is no longer waiting for signatures', 410, 'CONTRACT_NOT_SIGNABLE');
    }
    const session = await signers.createSession(signer.id, via, trx);
    await signingEvents.appendEvent(trx, contractId, {
      type: 'verified', actorType: 'signer', actorLabel: signerName(signer), signerId: signer.id, payload: { via },
    });
    return session;
  });
}

async function sessionContext(sessionToken) {
  const context = await signers.findSession(sessionToken);
  assertReachable(context.contract, context.signer);
  // The deadline is checked on every call, as on the portal path: an open
  // session must not sign past it just because the hourly sweep hasn't run.
  if (OPEN_STATUSES.includes(context.contract.status)) {
    const deadline = await signers.signingDeadline(context.contract);
    if (deadline != null && deadline <= Date.now()) {
      throw new AppError('The time to sign this contract has run out. Ask the sender for a new one.', 410, 'CONTRACT_EXPIRED');
    }
  }
  return context;
}

function progress(rows) {
  return rows.map((row) => ({
    position: Number(row.position),
    role: row.role,
    name: signerName(row),
    status: row.status === 'signed' || row.status === 'declined' ? row.status : 'pending',
  }));
}

/**
 * Is this signer the customer account the contract belongs to?
 *
 * `contract_signers` carries no `customer_account_id`, so the email hash is
 * the link — the same one `portalSigningAccess` matches on when it opens a
 * session for a signed-in customer.
 */
async function isAccountHolder(contract, signer, conn = db) {
  if (!signer.email_hash || !contract.customer_account_id) return false;
  const customer = await conn('customer_accounts').where({ id: contract.customer_account_id }).first('email');
  if (!customer || !customer.email) return false;
  return fieldEncryption.hashEmail(customer.email) === signer.email_hash;
}

/**
 * The first time a session opens the contract, the log records a `viewed`
 * event — once per session, whatever the number of reloads or parallel
 * requests: the conditional update on `viewed_at` is the claim, and only the
 * request that wins it appends. Under the contract's lock and only while it
 * is still out for signature, like `openSession`: a sealed contract's chain
 * ends at the head its certificate prints.
 *
 * Recording it must not cost the signer the page, so a failure is logged
 * (ids only) and the view is served.
 */
async function recordViewOnce(contractId, signer, session) {
  if (session.viewed_at) return;
  try {
    await db.transaction(async (trx) => {
      const current = await trx('contracts').where({ id: contractId }).forUpdate().first('id', 'status');
      if (!current || current.status !== 'sent') return;
      const claimed = await trx('contract_signing_sessions')
        .where({ id: session.id })
        .whereNull('viewed_at')
        .update({ viewed_at: new Date().toISOString() });
      if (claimed !== 1) return;
      await signingEvents.appendEvent(trx, contractId, {
        type: 'viewed', actorType: 'signer', actorLabel: signerName(signer), signerId: signer.id,
        payload: { via: session.verified_via || null },
      });
    });
  } catch (err) {
    logger.warn('Could not record that a signer viewed the contract', { contractId, signerId: signer.id, message: err.message });
  }
}

/** Only the first signer, and only when they are the account holder, supplies details. */
async function assertDataSigner(contract, signer) {
  if (Number(signer.position) !== 1 || !(await isAccountHolder(contract, signer))) {
    throw new AppError('Only the customer can complete these details.', 403, 'DATA_REQUEST_SIGNER');
  }
}

const signerDisplayName = (row) => signerName(row);

/** The full contract for a verified signer, with where the signing stands. */
async function sessionView(sessionToken) {
  const { signer, contract, session } = await sessionContext(sessionToken);
  // Collecting details first: the form, and nothing of the contract — it
  // isn't frozen yet (dataCollection.js).
  if (contract.status === 'awaiting_data') {
    await assertDataSigner(contract, signer);
    return require('./dataCollection').dataView(contract, signer, session);
  }
  await recordViewOnce(contract.id, signer, session);
  const view = await require('./publicView').buildPublicView(contract.id);
  delete view.signedCustomerIp;
  // `recipient` is the account holder's block: display name, company and the
  // address their signing codes are sent to. A second signer is not that
  // person, and the address a co-signer authenticates with is exactly the
  // one signer's authentication data that must not reach another. The
  // display name stays — it is printed in the contract they are reading.
  if (view.recipient && !(await isAccountHolder(contract, signer))) {
    view.recipient = { displayName: view.recipient.displayName, companyName: null, email: null };
  }
  // What the signature is bound to (#1446): the content hash, and every
  // attachment as the manifest recorded it at send, with its own hash.
  view.contentSha256 = contract.rendered_content_sha256 || null;
  // The declarations to confirm, in the contract's language; null for a
  // contract sent before they were frozen (the single checkbox).
  const frozen = frozenConsents(contract);
  view.consents = frozen ? frozen.map((c) => ({
    key: c.key, required: c.required, version: c.version, text: consents.pickText(c, contract.language || 'de'),
  })) : null;
  // The legal notice as frozen at send (null for a contract sent before).
  const snapshot = require('./renderContext').parseContentSnapshot(contract.rendered_content);
  view.legalNotice = require('./legalNotice').pickNotice(snapshot && snapshot.legalNotice, contract.language || 'de');
  const recorded = await unsignedManifest(contract.id, db);
  view.manifest = {
    sha256: contract.attachment_manifest_sha256 || null,
    attachments: ((recorded && recorded.attachments) || []).map((a) => ({
      attachmentId: Number(a.attachmentId), name: a.name, delivery: a.delivery, pages: Number(a.pages), sha256: a.sha256,
    })),
  };
  const rows = await signers.listSigners(contract.id);
  const due = signers.signersDue(contract, rows).some((r) => r.id === signer.id);
  const canSign = contract.status === 'sent' && signer.status === 'invited' && due;
  view.canSign = canSign;
  // Several signers can't be represented by one uploaded paper copy, so the
  // panel isn't offered where wetUploadContext would refuse it.
  view.allowPdfUpload = view.allowPdfUpload && rows.filter((r) => r.role === 'customer').length === 1;
  view.signing = {
    name: signerName(signer),
    email: signerEmail(signer),
    status: signer.status,
    verifiedVia: session.verified_via,
    order: contract.signing_order || 'parallel',
    canSign,
    waitingForOthers: contract.status === 'sent' && signer.status === 'invited' && !due,
    canDecline: contract.status === 'sent' && signer.status === 'invited',
    signers: progress(rows),
  };
  return view;
}

/**
 * A wet-signed PDF replaces the whole document and completes the contract, so
 * it is accepted only from the signer whose turn it is, only while the
 * contract is still out for signature, and only when they are the single
 * customer signer. With several signers the server cannot tell whether the
 * paper carries the others' signatures, and accepting it would complete the
 * contract for all of them (or skip the countersignature) — those upload in
 * the browser, or the admin uploads the countersigned paper themselves.
 */
async function wetUploadContext(sessionToken) {
  const context = await sessionContext(sessionToken);
  const { contract, signer } = context;
  if (contract.status !== 'sent') {
    throw new AppError('This contract is not waiting for a signature', 409, 'CONTRACT_NOT_SIGNABLE');
  }
  const rows = await signers.listSigners(contract.id);
  if (signer.status !== 'invited' || !signers.signersDue(contract, rows).some((r) => r.id === signer.id)) {
    throw new AppError('It is not your turn to sign this contract.', 409, 'NOT_YOUR_TURN');
  }
  if (rows.filter((r) => r.role === 'customer').length > 1) {
    throw new AppError(
      'This contract has several signers, so an uploaded PDF cannot stand in for all of them. Please sign in your browser instead.',
      409, 'MULTIPLE_SIGNERS',
    );
  }
  return context;
}

const notReady = () => new AppError('The contract is not ready yet.', 409, 'CONTRACT_NOT_READY');

async function sessionPdf(sessionToken) {
  const { contract } = await sessionContext(sessionToken);
  if (contract.status === 'awaiting_data') throw notReady();
  return { contract, buffer: currentPdf(contract) };
}

async function sessionAttachment(sessionToken, attachmentId) {
  const { contract } = await sessionContext(sessionToken);
  if (contract.status === 'awaiting_data') throw notReady();
  try {
    return await require('./attachments').openContractAttachment(contract.id, attachmentId);
  } catch (err) {
    err.signalContractId = contract.id;
    throw err;
  }
}

/**
 * Whether a replayed signature carries the declaration answers recorded with
 * the first one (#1446). Contracts without frozen declarations have none.
 */
async function sameConsentAnswers(contract, signer, submitted) {
  const frozen = frozenConsents(contract);
  if (!frozen) return true;
  let given;
  try {
    given = consents.answers(frozen, submitted);
  } catch (_) {
    return false;
  }
  const recorded = new Map((await db('contract_signer_consents').where({ signer_id: signer.id }))
    .map((row) => [row.consent_key, row.accepted === true || row.accepted === 1]));
  return given.length === recorded.size && given.every((a) => recorded.get(a.key) === a.accepted);
}

/** A customer signer signs. Idempotent per `idempotencyKey`. */
async function sign(sessionToken, input, { ip = null, userAgent = null } = {}) {
  const { signer, contract, session } = await sessionContext(sessionToken);
  if (contract.status === 'awaiting_data') throw notReady();
  const requireDrawn = (await getAppSetting('crm_contracts_require_drawn_signature')) === true;
  // With declarations frozen at send, each is answered on its own and
  // checked below; the single `accepted` flag is the older contracts' path.
  const { name, mode } = readSignature(input, requireDrawn, { needsAccepted: !frozenConsents(contract) });
  const idempotencyKey = input.idempotencyKey ? String(input.idempotencyKey).slice(0, 64) : null;
  if (signer.status === 'signed') {
    if (idempotencyKey && signer.idempotency_key === idempotencyKey) {
      // A replay answers with the signature that was recorded — but only when
      // it IS the same signature. The key is generated once per link and
      // resent after a lost response, so a key arriving with a different name
      // or a different mode is not the request that succeeded, and answering
      // "done" would report a signature nobody made that way.
      if (signerName(signer) !== name || (signer.signature_mode || null) !== mode
        || !(await sameConsentAnswers(contract, signer, input.consents))) {
        throw Object.assign(new AppError(
          'This signature was already recorded with different details. Reload the page to see where the contract stands.',
          409, 'IDEMPOTENCY_KEY_REUSED',
        ), { signalContractId: contract.id });
      }
      return { status: contract.status, signedAt: signer.signed_at, replayed: true };
    }
    throw new AppError('You have already signed this contract.', 409, 'ALREADY_SIGNED');
  }

  // Everything that reads the global connection happens before the transaction.
  await ensureContractEmailTemplatesSeeded(db, logger);
  const storedIp = await maybeStoreIp(ip);
  const keepEvidence = storedIp !== null;
  const fontOptions = await stampFontOptions();
  const dateFormat = await readDateFormat();
  const locale = contract.language || 'de';
  const signaturePath = mode === 'drawn'
    ? await persistSignatureImage(contract, `signer-${signer.id}`, input.signatureDataUrl)
    : null;
  const imageBytes = signaturePath ? fs.readFileSync(signaturePath) : null;
  const signedAt = new Date();
  const via = session.verified_via;
  let written = null;

  let outcome;
  try {
    outcome = await db.transaction(async (trx) => {
      const current = await trx('contracts').where({ id: contract.id }).forUpdate().first();
      const row = await trx('contract_signers').where({ id: signer.id }).first();
      if (current.status !== 'sent') {
        throw new AppError(`This contract can't be signed now (status: ${current.status})`, 409, 'CONTRACT_NOT_SIGNABLE');
      }
      if (row.status === 'signed') throw new AppError('You have already signed this contract.', 409, 'ALREADY_SIGNED');
      const all = await signers.listSigners(contract.id, trx);
      if (!signers.signersDue(current, all).some((r) => r.id === row.id)) {
        throw new AppError('Another signer has to sign first.', 409, 'NOT_YOUR_TURN');
      }
      if (row.status !== 'invited') throw new AppError('This signing link is no longer valid.', 409, 'CONTRACT_NOT_SIGNABLE');

      const recorded = await unsignedManifest(contract.id, trx);
      const manifestSha256 = assertUnchangedSinceSend(current, recorded);
      // Every required declaration accepted, none unknown — against the
      // wording frozen at send, which the check above just re-hashed.
      const frozen = frozenConsents(current);
      const given = frozen ? consents.answers(frozen, input.consents) : null;
      const base = currentPdf(current);
      const slot = slotFrom(recorded, row.slot_key);
      const stamped = await pdfStampService.stampSlot({
        pdfBuffer: base,
        slot,
        imageBytes,
        typedName: mode === 'typed' ? name : null,
        captions: captionLines({ locale, name, signedAt, mode, via, dateFormat }),
        fontOptions,
      });
      const stored = await persistContractPdf(current, stamped, `signed-${row.slot_key}`, {
        kind: 'signed', conn: trx, templateVersionId: current.template_version_id,
      });
      written = stored.filePath;

      const updated = await trx('contract_signers').where({ id: row.id, status: 'invited' }).update({
        status: 'signed',
        signed_at: signedAt,
        name_enc: fieldEncryption.encrypt(name),
        signature_mode: mode,
        signature_path: toStoredPath(signaturePath),
        signature_sha256: imageBytes ? sha256(imageBytes) : null,
        consent_version: CONSENT_VERSION,
        content_sha256: current.rendered_content_sha256 || null,
        manifest_sha256: manifestSha256,
        document_sha256: sha256(base),
        ip_enc: keepEvidence ? fieldEncryption.encrypt(ip) : null,
        user_agent_enc: keepEvidence && userAgent ? fieldEncryption.encrypt(String(userAgent).slice(0, 512)) : null,
        idempotency_key: idempotencyKey,
        updated_at: signedAt,
      });
      if (!updated) throw new AppError('You have already signed this contract.', 409, 'ALREADY_SIGNED');
      if (given) {
        await trx('contract_signer_consents').insert(given.map((answer) => ({
          signer_id: row.id,
          consent_key: answer.key,
          version: answer.version,
          text_sha256: answer.textSha256,
          accepted: answer.accepted,
          accepted_at: answer.accepted ? signedAt.toISOString() : null,
          created_at: signedAt.toISOString(),
        })));
      }

      const customers = all.filter((r) => r.role === 'customer');
      const customersDone = customers.every((r) => r.id === row.id || r.status === 'signed');
      const contractUpdate = { signed_pdf_path: stored.storedPath, signed_pdf_sha256: stored.sha256, updated_at: signedAt };
      if (customersDone) {
        contractUpdate.status = 'signed_by_customer';
        contractUpdate.signed_by_customer_at = signedAt;
        contractUpdate.signed_customer_name = customers.map((r) => (r.id === row.id ? name : signerName(r))).join(', ').slice(0, 255);
      }
      await auditedUpdate(trx, 'contracts', { id: contract.id }, contractUpdate,
        { actor: { type: 'customer', name }, source: 'contract.sign.customer' });
      await signingEvents.appendEvent(trx, contract.id, {
        type: 'signed',
        actorType: 'signer',
        actorLabel: name,
        signerId: row.id,
        artifactSha256: stored.sha256,
        payload: {
          mode, via, slot: row.slot_key, documentSha256: sha256(base),
          contentSha256: current.rendered_content_sha256 || null, manifestSha256, consentVersion: CONSENT_VERSION,
          ...(given ? { consents: given } : {}),
        },
      });
      return { customersDone };
    });
  } catch (err) {
    // Nothing committed, so the files this attempt wrote are orphans.
    removeQuietly(signaturePath);
    removeQuietly(written);
    throw err;
  }

  // Committed: contract_signers.signature_path and contracts.signed_pdf_path
  // point at those files now, so nothing below may delete them — a failed
  // notice would otherwise take the signature and the signed PDF with it.
  // Each step is its own: one failing is recorded and the others still run.
  let followUpFailed = false;
  const step = async (label, run) => {
    try {
      await run();
    } catch (err) {
      followUpFailed = true;
      await recordFollowUpFailure(contract.id, label, err);
    }
  };
  if (!outcome.customersDone) await step('next_invitation', () => inviteDue(contract.id));
  // The admin hears about every signature (#1446) unless switched off, and
  // always once every customer has signed.
  const notifyEach = (await getAppSetting('crm_contracts_notify_each_signature')) !== false;
  if (outcome.customersDone || notifyEach) {
    await step('admin_notice', async () => notifyAdmin('contract_signed_admin_notification', {
      contract_number: contract.contract_number,
      customer_email: signerEmail(signer),
      signed_customer_name: name,
      admin_dashboard_url: await adminDashboardUrl(contract.id),
    }));
  }
  // The signer's own receipt, straight away.
  await step('signature_receipt', async () => {
    const profile = await db('business_profile').where({ id: 1 }).first();
    await emailProcessor.queueEmail(null, deliverableEmail(signer), 'contract_signature_received', {
      contract_number: contract.contract_number,
      customer_name: name,
      title: contract.title || '',
      signed_at: formatSignedAt(signedAt, dateFormat),
      issuer_name: (profile && profile.company_name) || '',
    }, { customerAccountId: contract.customer_account_id });
  });
  if (!followUpFailed) {
    await clearFollowUpFailure(contract.id, { steps: ['next_invitation', 'admin_notice', 'signature_receipt'] });
  }
  // Every customer has signed: the workflow engine hears it once (its
  // dedup key carries the trigger and the contract id).
  if (outcome.customersDone) await emitContractEvent(contract, 'signed_by_customer');
  await bestEffortLog('contract_signed_by_customer', { contractId: contract.id, signerId: signer.id }, customerPublicActor());
  return { status: outcome.customersDone ? 'signed_by_customer' : 'sent', signedAt };
}

async function decline(sessionToken, { reason } = {}) {
  const { signer, contract } = await sessionContext(sessionToken);
  if (signer.status === 'signed') throw new AppError('You have already signed this contract.', 409, 'ALREADY_SIGNED');
  await ensureContractEmailTemplatesSeeded(db, logger);
  const text = reason ? String(reason).trim().slice(0, 1000) : '';
  const now = new Date();
  // Resolved BEFORE the transaction opens — hasColumnCached deadlocks the
  // single-connection SQLite pool when evaluated with a trx already open.
  const hasQuoteContractBackPointer = contract.source_quote_id
    ? await hasColumnCached('quotes', 'converted_contract_id')
    : false;
  await db.transaction(async (trx) => {
    const current = await trx('contracts').where({ id: contract.id }).forUpdate().first();
    if (current.status !== 'sent') {
      throw new AppError(`This contract can't be declined now (status: ${current.status})`, 409, 'CONTRACT_NOT_SIGNABLE');
    }
    await trx('contract_signers').where({ id: signer.id }).update({
      status: 'declined', declined_at: now, decline_reason_enc: fieldEncryption.encrypt(text), updated_at: now,
    });
    const history = { actor: { type: 'customer', name: signerName(signer) }, source: 'contract.decline' };
    await auditedUpdate(trx, 'contracts', { id: contract.id }, { status: 'declined', declined_at: now, updated_at: now },
      history);
    // Release the source quote's converted_contract_id so a replacement
    // contract can be created from it (issue 1588).
    await releaseQuoteOnDeadContract(trx, contract.id, current.source_quote_id, hasQuoteContractBackPointer, history);
    await signers.revokeAccess(trx, contract.id);
    await signingEvents.appendEvent(trx, contract.id, {
      type: 'declined', actorType: 'signer', actorLabel: signerName(signer), signerId: signer.id, payload: { withReason: !!text },
    });
  });
  await notifyAdmin('contract_declined_admin_notification', {
    contract_number: contract.contract_number,
    signer_name: signerName(signer),
    reason: text,
    admin_dashboard_url: await adminDashboardUrl(contract.id),
  });
  await emitContractEvent(contract, 'declined');
  await bestEffortLog('contract_declined', { contractId: contract.id, signerId: signer.id }, customerPublicActor());
  return { status: 'declined' };
}

/**
 * The customer signers a paper copy still has to account for: everyone who
 * has neither signed in the browser nor declined.
 */
async function awaitingCustomerSigners(contractId, conn = db) {
  const rows = await signers.listSigners(contractId, conn);
  return rows.filter((r) => r.role === 'customer' && !['signed', 'declined'].includes(r.status));
}

/** Has any customer signer already signed this contract in the browser? */
async function electronicSignaturePresent(contractId, conn = db) {
  const rows = await signers.listSigners(contractId, conn);
  return rows.some((r) => r.role === 'customer' && r.status === 'signed');
}

/**
 * An admin uploading a wet-signed PDF completes the contract for everyone,
 * and the server cannot read whose signatures the paper actually bears. The
 * customer's own upload is simply refused when there is more than one signer
 * (wetUploadContext); the admin keeps the capability — it is how an offline
 * signature reaches the record at all — but has to state which signers the
 * copy covers, and the answer goes into the event log as the evidence that
 * they did.
 *
 * @returns {Promise<number[]>} the covered signer ids, in position order
 */
async function assertPaperCoversSigners(contractId, coversSignerIds) {
  // The upload replaces the signed PDF and completes the contract, so a
  // signature already given in the browser would be discarded while the log
  // records only the slots the paper covers. Once anyone has signed
  // electronically, the admin finishes in the browser instead.
  if (await electronicSignaturePresent(contractId)) {
    throw new AppError(
      'A signer has already signed this contract in the browser, so a paper copy can\'t replace it. Counter-sign in the browser instead.',
      409, 'ELECTRONIC_SIGNATURE_PRESENT',
    );
  }
  const awaiting = await awaitingCustomerSigners(contractId);
  if (!awaiting.length) return [];
  const ticked = new Set((Array.isArray(coversSignerIds) ? coversSignerIds : []).map(Number).filter(Number.isFinite));
  const known = new Set(awaiting.map((r) => Number(r.id)));
  const unknown = [...ticked].filter((id) => !known.has(id));
  if (unknown.length) {
    throw new AppError('Those signers don\'t belong to this contract.', 400, 'SIGNER_NOT_FOUND');
  }
  const missing = awaiting.filter((r) => !ticked.has(Number(r.id))).map((r) => Number(r.id));
  if (missing.length) {
    const err = new AppError(
      'Confirm which signers the uploaded copy carries. Every signer who hasn\'t signed yet has to be covered by it.',
      400, 'SIGNERS_NOT_COVERED',
    );
    err.details = { missingSignerIds: missing };
    throw err;
  }
  return awaiting.map((r) => Number(r.id));
}

/** A wet-signed upload on a v2 contract: logged, and every link withdrawn. */
async function recordWetUpload(contractId, { by, sha256: fileSha, coversSignerIds = null, uploadedByAdminId = null }) {
  await db.transaction(async (trx) => {
    await signers.revokeAccess(trx, contractId);
    await auditedUpdate(trx, 'contracts', { id: contractId }, { sealed_at: new Date().toISOString() },
      { actor: by === 'admin' ? { type: 'admin' } : { type: 'customer' }, source: 'contract.upload.signed_pdf' });
    await signingEvents.appendEvent(trx, contractId, {
      type: 'wet_upload',
      actorType: by === 'admin' ? 'admin' : 'signer',
      artifactSha256: fileSha || null,
      // Ids only: the log is evidence of which slots the paper stands in
      // for, and it never carries names or addresses.
      payload: {
        by,
        ...(coversSignerIds ? { coversSignerIds } : {}),
        ...(uploadedByAdminId ? { uploadedByAdminId: Number(uploadedByAdminId) } : {}),
      },
    });
  });
}

// ---------------------------------------------------------------------
// Counter-signature and completion
// ---------------------------------------------------------------------

async function countersign(contractId, input, { ip = null, userAgent = null, adminId = null } = {}) {
  const contract = await db('contracts').where({ id: contractId }).first();
  if (!contract) throw new AppError('Contract not found', 404);
  if (contract.status !== 'signed_by_customer') {
    throw new AppError('Every customer has to sign before you counter-sign.', 409, 'CUSTOMERS_PENDING');
  }
  const { name, mode } = readSignature({ ...input, accepted: true }, false);
  await ensureContractEmailTemplatesSeeded(db, logger);
  const actor = await adminActor(adminId);
  const storedIp = await maybeStoreIp(ip);
  const fontOptions = await stampFontOptions();
  const dateFormat = await readDateFormat();
  const locale = contract.language || 'de';
  const { t } = pdfInternals();
  const signaturePath = mode === 'drawn' ? await persistSignatureImage(contract, 'admin', input.signatureDataUrl) : null;
  const imageBytes = signaturePath ? fs.readFileSync(signaturePath) : null;
  const signedAt = new Date();
  let written = null;

  let finalSha;
  try {
    finalSha = await db.transaction(async (trx) => {
      const current = await trx('contracts').where({ id: contractId }).forUpdate().first();
      if (current.status !== 'signed_by_customer') {
        throw new AppError('Every customer has to sign before you counter-sign.', 409, 'CUSTOMERS_PENDING');
      }
      const issuer = await trx('contract_signers').where({ contract_id: contractId, role: 'issuer' }).first();
      if (!issuer || issuer.status === 'signed') throw new AppError('This contract is already counter-signed.', 409, 'ALREADY_SIGNED');

      const manifest = await unsignedManifest(contractId, trx);
      const manifestSha256 = assertUnchangedSinceSend(current, manifest);
      const base = currentPdf(current);
      const slot = slotFrom(manifest, issuer.slot_key);
      let pdf = await pdfStampService.stampSlot({
        pdfBuffer: base,
        slot,
        imageBytes,
        typedName: mode === 'typed' ? name : null,
        captions: captionLines({ locale, name, signedAt, mode, via: 'admin', dateFormat }),
        fontOptions,
      });
      // The identifier band under the lowest slot row.
      const lowest = Math.max(...manifest.slots.map((s) => Number(s.captionY)));
      pdf = await pdfStampService.stampBand({
        pdfBuffer: pdf,
        page: slot.page,
        y: lowest + 52,
        text: t(locale, 'signature_band', {
          number: current.contract_number,
          sha: current.pdf_sha256 || '',
          content: current.rendered_content_sha256 || '',
        }),
        fontOptions,
      });
      const stored = await persistContractPdf(current, pdf, 'fully-signed', {
        kind: 'signed', conn: trx, templateVersionId: current.template_version_id,
      });
      written = stored.filePath;

      await trx('contract_signers').where({ id: issuer.id }).update({
        status: 'signed',
        signed_at: signedAt,
        name_enc: fieldEncryption.encrypt(name),
        verified_via: 'admin',
        verified_at: signedAt,
        signature_mode: mode,
        signature_path: toStoredPath(signaturePath),
        signature_sha256: imageBytes ? sha256(imageBytes) : null,
        content_sha256: current.rendered_content_sha256 || null,
        manifest_sha256: manifestSha256,
        document_sha256: sha256(base),
        ip_enc: storedIp !== null ? fieldEncryption.encrypt(ip) : null,
        user_agent_enc: storedIp !== null && userAgent ? fieldEncryption.encrypt(String(userAgent).slice(0, 512)) : null,
        updated_at: signedAt,
      });
      await auditedUpdate(trx, 'contracts', { id: contractId }, {
        status: 'fully_signed',
        signed_by_admin_at: signedAt,
        signed_admin_name: name,
        signed_admin_signature_path: toStoredPath(signaturePath),
        signed_pdf_path: stored.storedPath,
        signed_pdf_sha256: stored.sha256,
        sealed_at: signedAt,
        updated_at: signedAt,
      }, { actor: adminId, source: 'contract.sign.admin' });
      await signingEvents.appendEvent(trx, contractId, {
        type: 'countersigned', actorType: 'admin', actorLabel: actor.name || name, signerId: issuer.id,
        artifactSha256: stored.sha256, payload: { mode, slot: issuer.slot_key, documentSha256: sha256(base), manifestSha256 },
      });
      await signingEvents.appendEvent(trx, contractId, {
        type: 'completed', actorType: 'system', artifactSha256: stored.sha256, payload: { signedPdfSha256: stored.sha256 },
      });
      // Sealed: the certificate names this chain head, so no held link may
      // append to the chain afterwards.
      await signers.revokeAccess(trx, contractId);
      return stored.sha256;
    });
  } catch (err) {
    // Nothing committed, so the files this attempt wrote are orphans.
    removeQuietly(signaturePath);
    removeQuietly(written);
    throw err;
  }

  // Sealed: the contract row points at the signed PDF and the admin's
  // signature, so nothing below may delete them.
  // The seal is the binding moment: reported once, here, whatever the
  // completion steps below do. Their retry (signatures.js resend) reports
  // `reissued`, never `signed` again.
  try {
    await emitContractEvent(contract, 'signed');
  } catch (err) {
    logger.warn('Failed to report the sealed contract', { contractId, error: err.message });
  }
  try {
    const certificatePath = await issueCertificate(contractId, finalSha);
    if (!certificatePath) throw new Error('the signing certificate could not be built');
    await sendCompletedEmails(contractId, certificatePath);
    await clearFollowUpFailure(contractId);
  } catch (err) {
    await recordFollowUpFailure(contractId, 'completion', err);
  }
  await bestEffortLog('contract_fully_signed', { contractId }, actor);
  return { status: 'fully_signed', signedAt };
}

/** The signing certificate, stored with its record. Returns its path (null on failure). */
async function issueCertificate(contractId, signedSha) {
  try {
    const contract = await db('contracts').where({ id: contractId }).first();
    const rows = await signers.listSigners(contractId);
    const events = await signingEvents.listEvents(contractId);
    const chain = await signingEvents.verifyChain(contractId);
    const profile = (await db('business_profile').where({ id: 1 }).first()) || {};
    const fontOptions = await stampFontOptions();
    const recorded = await unsignedManifest(contractId, db);
    // Each signer's answers to the declarations, with the wording's hash.
    const answered = new Map();
    for (const answer of await db('contract_signer_consents')
      .whereIn('signer_id', rows.map((row) => row.id)).orderBy('id', 'asc')) {
      const list = answered.get(Number(answer.signer_id)) || [];
      list.push({
        key: answer.consent_key,
        version: Number(answer.version),
        textSha256: answer.text_sha256,
        accepted: answer.accepted === true || answer.accepted === 1 || answer.accepted === '1',
      });
      answered.set(Number(answer.signer_id), list);
    }
    const { renderSigningCertificate } = require('../pdf/signingCertificate');
    const { buffer } = await renderSigningCertificate({
      contract,
      signers: rows.map((row) => ({
        role: row.role,
        name: signerName(row),
        email: row.role === 'customer' ? signerEmail(row) : null,
        verifiedVia: row.verified_via,
        signatureMode: row.signature_mode,
        signedAt: row.signed_at,
        documentSha256: row.document_sha256,
        consents: answered.get(Number(row.id)) || [],
      })),
      events,
      hashes: {
        content: contract.rendered_content_sha256,
        manifest: contract.attachment_manifest_sha256 || null,
        unsigned: contract.pdf_sha256,
        signed: signedSha,
      },
      attachments: (recorded && recorded.attachments) || [],
      legalNotice: require('./legalNotice').pickNotice(
        (require('./renderContext').parseContentSnapshot(contract.rendered_content) || {}).legalNotice,
        contract.language || 'de',
      ),
      chainHead: chain.head,
      locale: contract.language || 'de',
      theme: fontOptions.theme,
      issuer: { ...fontOptions.issuer, companyName: profile.company_name || null },
    });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const stored = await documentArtifactService.persist({
      docType: 'contract',
      docId: contractId,
      kind: 'audit',
      buffer,
      fileName: `${contract.contract_number}_certificate_${stamp}.pdf`,
      year: (contract.issue_date ? new Date(contract.issue_date) : new Date()).getFullYear(),
      manifest: { chainHead: chain.head, events: chain.count },
    });
    return stored.path;
  } catch (err) {
    logger.error('Failed to issue the signing certificate', { contractId, message: err.message });
    return null;
  }
}

/**
 * Both parties get the signed contract and its certificate. Failures are the
 * caller's to record (recordFollowUpFailure): swallowing them here left the
 * admin with a sealed contract, no email, and nothing on screen to say so.
 */
async function sendCompletedEmails(contractId, certificatePath) {
  {
    const contract = await db('contracts').where({ id: contractId }).first();
    const attachments = [{
      filename: `${contract.contract_number}-signed.pdf`, contentPath: resolveStoredPath(contract.signed_pdf_path) || contract.signed_pdf_path, contentType: 'application/pdf',
    }];
    if (certificatePath) {
      attachments.push({ filename: `${contract.contract_number}-certificate.pdf`, contentPath: certificatePath, contentType: 'application/pdf' });
    }
    const data = { contract_number: contract.contract_number, title: contract.title || '', attachments };
    const rows = await signers.listSigners(contractId);
    const sent = new Set();
    for (const row of rows.filter((r) => r.role === 'customer')) {
      const email = signerEmail(row);
      if (!email || sent.has(email)) continue;
      sent.add(email);
      await emailProcessor.queueEmail(null, email, 'contract_fully_signed', { ...data, customer_name: signerName(row) }, { customerAccountId: contract.customer_account_id });
    }
    const profile = await db('business_profile').where({ id: 1 }).first();
    if (profile && profile.email && !sent.has(profile.email.toLowerCase())) {
      await emailProcessor.queueEmail(null, profile.email, 'contract_fully_signed', { ...data, customer_name: profile.company_name || 'Team' });
    }
  }
}

// ---------------------------------------------------------------------
// Portal and admin views
// ---------------------------------------------------------------------

/**
 * Signing from the customer portal: a v2 contract opens a session for the
 * signer with the customer's email (no code needed, decision #19); a
 * contract from before gets a fresh one-hour link.
 */
async function portalSigningAccess(customer, contractId) {
  const contract = await db('contracts').where({ id: contractId, customer_account_id: customer.id }).first();
  if (!contract || contract.status === 'draft') throw new AppError('Contract not found', 404);
  // A contract sent before signatures v2 signs on the portal's own page with
  // the customer's session (upstream #1465): no token reaches the browser.
  if (!isV2(contract)) {
    // The older flow takes any typed name and has no signer to match a contact
    // against, so only the account holder signs there.
    if (customer.contactId) throw new AppError('You are not a signer of this contract. Use the link from the signing email.', 403, 'SIGNER_NOT_FOUND');
    if (contract.status !== 'sent') throw new AppError('This contract is not waiting for your signature', 409, 'CONTRACT_NOT_SIGNABLE');
    return { mode: 'portal' };
  }
  // The portal path has no link to expire, so the time to sign is checked
  // here: an expired contract, or one whose deadline passed before the
  // hourly job flipped it, opens nothing (#1446).
  const expiredError = () => new AppError(
    'The time to sign this contract has run out. Ask the sender for a new one.', 410, 'CONTRACT_EXPIRED',
  );
  if (contract.status === 'expired') throw expiredError();
  if (OPEN_STATUSES.includes(contract.status)) {
    const deadline = await signers.signingDeadline(contract);
    if (deadline != null && deadline <= Date.now()) throw expiredError();
  }
  // Only a contract still out for signature (or collecting the customer's
  // details) opens a session. A sealed one would append a `verified` event
  // and move the audit chain past the head its certificate prints.
  if (!OPEN_STATUSES.includes(contract.status)) {
    throw new AppError('This contract is no longer waiting for your signature', 409, 'CONTRACT_NOT_SIGNABLE');
  }
  const emailHash = fieldEncryption.hashEmail(customer.email);
  const row = (await signers.listSigners(contract.id)).find((r) => r.role === 'customer' && r.email_hash === emailHash);
  if (!row || (contract.status === 'awaiting_data' && Number(row.position) !== 1)) {
    throw new AppError('You are not a signer of this contract. Use the link from the signing email.', 403, 'SIGNER_NOT_FOUND');
  }
  const session = await openSession(contract.id, row, 'portal');
  return { mode: 'session', sessionToken: session.token, expiresAt: session.expiresAt };
}

/**
 * Which of these contracts wait for details from this person: portalSigningAccess
 * opens a contract in `awaiting_data` for its first customer signer only. A
 * contact usually is not one, the holder always was.
 */
async function portalDetailsContracts(customer, contracts) {
  const ids = contracts.filter((c) => isV2(c) && c.status === 'awaiting_data').map((c) => c.id);
  if (!ids.length) return new Set();
  const rows = await db('contract_signers')
    .whereIn('contract_id', ids)
    .where({ role: 'customer', position: 1, email_hash: fieldEncryption.hashEmail(customer.email) })
    .select('contract_id');
  return new Set(rows.map((row) => Number(row.contract_id)));
}

/**
 * Where the signed-in customer stands on each of their v2 contracts that
 * is out for signature (#1446), for the portal's Sign button: their signer
 * row is the one `portalSigningAccess` opens a session for (same email
 * hash). `{ canSign, state, waitingFor }` — state is `signed`, `declined`,
 * `waiting` (another signer is due first; `waitingFor` names them),
 * `not_signer`, or null when they may sign now.
 */
async function portalSignerStates(customer, contracts) {
  const out = new Map();
  const open = contracts.filter((c) => isV2(c) && c.status === 'sent');
  if (!open.length) return out;
  const emailHash = fieldEncryption.hashEmail(customer.email);
  const rows = await db('contract_signers').whereIn('contract_id', open.map((c) => c.id)).orderBy('position', 'asc');
  for (const contract of open) {
    const mine = rows.filter((r) => Number(r.contract_id) === Number(contract.id));
    const row = mine.find((r) => r.role === 'customer' && r.email_hash === emailHash);
    if (!row) { out.set(contract.id, { canSign: false, state: 'not_signer', waitingFor: null }); continue; }
    if (row.status === 'signed' || row.status === 'declined') {
      out.set(contract.id, { canSign: false, state: row.status, waitingFor: null });
      continue;
    }
    const due = signers.signersDue(contract, mine);
    if (!due.some((r) => r.id === row.id)) {
      out.set(contract.id, { canSign: false, state: 'waiting', waitingFor: due.length ? signerName(due[0]) : null });
      continue;
    }
    out.set(contract.id, { canSign: true, state: null, waitingFor: null });
  }
  return out;
}

function followUpToApi(contract) {
  const match = /^([a-z_]{1,64}):\s*(.*)$/s.exec(contract.follow_up_error || '');
  const code = match && SAFE_FAILURE_CODE.test(match[2]) && match[2] !== 'FAILED' ? match[2] : null;
  return { failedAt: contract.follow_up_failed_at, step: match ? match[1] : null, code };
}

async function adminOverview(contractId) {
  const contract = await db('contracts').where({ id: contractId }).first();
  if (!contract) throw new AppError('Contract not found', 404);
  const rows = await signers.listSigners(contractId);
  const events = await signingEvents.listEvents(contractId);
  return {
    version: contract.signing_version == null ? null : Number(contract.signing_version),
    order: contract.signing_order || 'parallel',
    // A follow-up step that failed and is worth an admin's attention: which
    // step and a safe code, never the stored text itself — rows written
    // before the marker was reduced to that still carry raw error messages.
    followUp: contract.follow_up_failed_at ? followUpToApi(contract) : null,
    // noMail: the customer takes no administrative emails (migration 300) and
    // this signer is them — their link is never mailed, so the card offers no
    // resend or reminder and doesn't say "Link sent".
    signers: await Promise.all(rows.map(async (row) => ({
      ...signers.signerToApi(row),
      noMail: await require('../_adminEmailOptOut').isHeldBackFor(contract.customer_account_id, signerEmail(row)),
    }))),
    events: events.map((e) => ({
      seq: e.seq, type: e.type, actorType: e.actorType, actorLabel: e.actorLabel, signerId: e.signerId,
      occurredAt: e.occurredAt, eventHash: e.eventHash, artifactSha256: e.artifactSha256,
    })),
    chain: events.length ? await signingEvents.verifyChain(contractId) : null,
  };
}

/** The encrypted evidence, decrypted — logged every time it's opened. */
async function revealEvidence(contractId, adminId) {
  const contract = await db('contracts').where({ id: contractId }).first();
  if (!contract) throw new AppError('Contract not found', 404);
  const rows = await signers.listSigners(contractId);
  await bestEffortLog('contract_signing_evidence_viewed', { contractId }, await adminActor(adminId));
  return rows.map((row) => ({
    signerId: row.id,
    name: signerName(row),
    ip: fieldEncryption.tryDecrypt(row.ip_enc),
    userAgent: fieldEncryption.tryDecrypt(row.user_agent_enc),
    declineReason: fieldEncryption.tryDecrypt(row.decline_reason_enc),
    signatureSha256: row.signature_sha256 || null,
    documentSha256: row.document_sha256 || null,
  }));
}

module.exports = {
  VERSION,
  isV2,
  slotsFor,
  prepareSend,
  completeSend,
  inviteDue,
  inviteAfterCommit,
  resendInvitation,
  sendReminder,
  revokeOnCancel,
  invitationSummary,
  requestCode,
  verifyCode,
  sessionView,
  sessionPdf,
  wetUploadContext,
  sessionAttachment,
  sessionContext,
  sign,
  decline,
  awaitingCustomerSigners,
  assertPaperCoversSigners,
  electronicSignaturePresent,
  recordWetUpload,
  countersign,
  issueCertificate,
  clearFollowUpFailure,
  portalSigningAccess,
  portalSignerStates,
  portalDetailsContracts,
  adminOverview,
  revealEvidence,
  notifyAdmin,
  adminDashboardUrl,
  isAccountHolder,
  assertDataSigner,
  dueSigners,
  signerDisplayName,
  OPEN_STATUSES,
  invitationExpiry,
  recordFollowUpFailure,
  _internal: { formatSignedAt, captionLines, readDateFormat },
};
