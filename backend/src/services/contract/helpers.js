const { db } = require('../../database/db');
const logger = require('../../utils/logger');
const { getAppSetting } = require('../../utils/appSettings');
const { AppError } = require('../../utils/errors');
const { nextDocumentNumber } = require('../../utils/documentSequences');
const { hasColumnCached } = require('../../utils/schemaCache');
const { auditedUpdate } = require('../accountingHistory');


const SECTIONS_ORDER = ['basics', 'scope', 'privacy', 'commercial', 'nda', 'closing'];

/**
 * Build a proper {id, type, name} actor object for logActivity. The
 * db.js helper silently downgrades string actors (e.g. 'admin:1') to
 * actor_type='system' with null name, so the audit timeline showed
 * "system" for every admin-driven event. Fetching the admin's name
 * once per service call is a small read cost on a non-hot path.
 *
 * Pass `customerPublic()` for events triggered by the public token
 * (customer signing, customer wet-signed PDF upload).
 */
async function adminActor(adminId) {
  if (!adminId) return { type: 'system' };
  try {
    // admin_users only carries username + email (no first/last/name
    // columns — confirmed from db.js:265). Prefer username for the
    // audit timeline because it's the operator-chosen identifier
    // shown elsewhere in the admin UI; fall back to email when an
    // older install seeded a row without a username.
    const row = await db('admin_users')
      .where({ id: adminId })
      .select('id', 'username', 'email')
      .first();
    if (!row) return { id: adminId, type: 'admin', name: `Admin #${adminId}` };
    const displayName = row.username || row.email || `Admin #${adminId}`;
    return { id: adminId, type: 'admin', name: displayName };
  } catch (_) {
    return { id: adminId, type: 'admin', name: `Admin #${adminId}` };
  }
}

function customerPublicActor() {
  return { type: 'customer', name: 'Customer (public link)' };
}

/**
 * Fire a contract lifecycle event for the workflow engine. Best-effort:
 * resolves the customer email (so send_email actions have a recipient) and
 * never throws into the caller. No-op when the workflows flag is off (emit
 * fails closed). Mirrors quoteService.emitQuoteEvent.
 */
async function emitContractEvent(contract, status) {
  await emitContractWebhook(contract, WEBHOOK_CHANGE[status] || status);
  try {
    let customerEmail = null;
    if (contract.customer_account_id) {
      const c = await db('customer_accounts').where({ id: contract.customer_account_id }).first();
      customerEmail = c?.email || null;
    }
    await require('../workflows').emitWorkflowEvent(`contract.${status}`, {
      entityType: 'contract',
      entityId: contract.id,
      payload: {
        contractId: contract.id,
        contractNumber: contract.contract_number,
        customerAccountId: contract.customer_account_id || null,
        customerEmail,
        eventName: contract.event_name || null,
        title: contract.title || null,
      },
    });
  } catch (err) {
    logger.warn('Failed to emit contract workflow event', { contractId: contract.id, status, error: err.message });
  }
}

// Workflow trigger suffix → the webhook's `change`: the workflow's
// contract.signed is the binding moment, fully_signed in contract terms.
const WEBHOOK_CHANGE = { signed: 'fully_signed' };

/**
 * contract.updated for outbound webhooks, after the change committed.
 * `change` is what happened (sent, data_requested, signed_by_customer,
 * signed_by_admin, fully_signed, declined, expired, cancelled, reissued);
 * `status` is the contract's status as stored now. Only called at those
 * transitions, so a save that changes nothing never reaches it. No link or
 * token goes out. Never throws.
 */
async function emitContractWebhook(contract, change) {
  try {
    const webhookService = require('../webhookService');
    const current = await db('contracts').where({ id: contract.id }).first();
    const row = current || contract;
    let adminUrl = null;
    try {
      const { getAbsoluteFrontendUrl } = require('../../utils/frontendUrl');
      adminUrl = `${await getAbsoluteFrontendUrl(null, { override: process.env.ADMIN_URL })}/admin/clients/contracts/${row.id}`;
    } catch (_) { /* leave null */ }
    await webhookService.fire('contract.updated', {
      change,
      status: row.status,
      contract: {
        id: row.id,
        contract_number: row.contract_number || null,
        title: row.title || null,
        status: row.status,
        event_name: row.event_name || null,
        event_date: row.event_date || null,
        customer_account_id: row.customer_account_id || null,
        admin_url: adminUrl,
      },
      customer: await webhookService.buildCustomerSubject(row.customer_account_id || null),
    });
  } catch (err) {
    logger.warn('Failed to fire contract.updated webhook', { contractId: contract.id, change, error: err.message });
  }
}

/**
 * Privacy gate for the customer/admin IP captured at signing time.
 * The `crm_contracts_store_ip` setting (default true) controls
 * whether the IP is persisted into the DB. When off, this helper
 * returns null regardless of what the route passed in — same shape
 * the rest of the code expects, just with no IP data.
 *
 * Default-true means upgrades preserve current behaviour. Operators
 * with strict data-minimisation requirements opt out in Settings →
 * CRM-Settings → Contracts.
 */
async function maybeStoreIp(ip) {
  if (!ip) return null;
  const enabled = await getAppSetting('crm_contracts_store_ip');
  // Default true: only block when EXPLICITLY opted out. The audit
  // flagged that `enabled === false` missed legacy installs where
  // app_settings stored the toggle as a string ('false', '0') — those
  // would slip through and the IP would still get persisted despite
  // the operator's intent. Cover string/number/bool variants
  // defensively. Anything else (null, undefined, true) preserves
  // the default-on behavior.
  if (enabled === false) return null;
  if (enabled === 0 || enabled === '0') return null;
  if (typeof enabled === 'string' && enabled.toLowerCase() === 'false') return null;
  return ip;
}

// ---------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------


/**
 * Gap-free per-year contract number sequence. See
 * utils/documentSequences.js for the locking story; migration 132
 * created the underlying table. Atomic against concurrent admin
 * creates — the previous SELECT-MAX-then-INSERT raced and could
 * emit `C-2026-AB12C3` after 5 retries.
 */
async function nextContractNumber(trx) {
  return nextDocumentNumber('contract', 'crm_contracts_number_format', 'C-{YEAR}-{SEQ:04d}', trx);
}

function ensureCustomerActive(customer) {
  if (!customer) throw new AppError('Customer not found', 404);
  if (customer.is_active === false || customer.is_active === 0) {
    throw new AppError('Customer is deactivated', 409);
  }
}
/**
 * A historical import (imports.js, migration 327): the uploaded PDF is the
 * contract, so nothing may re-render, re-stamp, counter-sign or replace it.
 */
function assertNotImported(contract) {
  if (contract && contract.imported_at) {
    throw new AppError('This contract was imported from a PDF and cannot be changed.', 409, 'CONTRACT_IMPORTED');
  }
}
/**
 * A contract that asked for the customer's details and was never sent with
 * them (#1446): still waiting, or expired or cancelled while it waited.
 * Nothing of it but its number is shown to the customer.
 */
function neverFrozen(contract) {
  return contract.status === 'awaiting_data' || (!!contract.data_request && !contract.sent_at);
}

// Statuses a contract can die into without ever being signed, that should
// release the source quote's converted_contract_id back-pointer so a
// replacement contract can be created from it. 'expired' is the signing
// lifecycle's end for a contract nobody signed in time (issue 1446).
const QUOTE_RELEASING_CONTRACT_STATUSES = ['cancelled', 'declined', 'expired'];

/**
 * Release a quote's converted_contract_id back-pointer when the contract
 * it points at dies unsigned (cancelled / declined — see
 * QUOTE_RELEASING_CONTRACT_STATUSES above). Must run in the same
 * transaction as the contract's status change.
 *
 * The `where` guards on both the quote id AND the current back-pointer
 * value so a race can't clobber a different quote's newer pointer (e.g.
 * the quote was already re-converted to a fresh contract by the time this
 * transition lands).
 *
 * `hasBackPointer` is resolved by the caller BEFORE opening its
 * transaction — hasColumnCached reads via the global db and deadlocks the
 * single-connection SQLite pool when evaluated with a trx already open
 * (same landmine documented in conversions.js). Left undefined it's
 * resolved here instead, for callers (tests) that invoke this outside
 * that hot path.
 *
 * `quotes` is an audited table (accountingHistory.js), so the write goes
 * through auditedUpdate rather than a raw trx update.
 */
async function releaseQuoteOnDeadContract(trx, contractId, sourceQuoteId, hasBackPointer, context = { actor: { type: 'system' }, source: 'contract.quote_release' }) {
  if (!sourceQuoteId) return;
  const columnPresent = hasBackPointer === undefined
    ? await hasColumnCached('quotes', 'converted_contract_id')
    : hasBackPointer;
  if (!columnPresent) return;
  await auditedUpdate(
    trx,
    'quotes',
    { id: sourceQuoteId, converted_contract_id: contractId },
    { converted_contract_id: null, updated_at: new Date().toISOString() },
    context,
  );
}

module.exports = {
  SECTIONS_ORDER,
  neverFrozen,
  adminActor,
  customerPublicActor,
  emitContractEvent,
  emitContractWebhook,
  maybeStoreIp,
  nextContractNumber,
  ensureCustomerActive,
  assertNotImported,
  QUOTE_RELEASING_CONTRACT_STATUSES,
  releaseQuoteOnDeadContract,
};
