/**
 * Who may hand out a portal login for a customer.
 *
 * A portal login, the customer's own or a contact's, acts for the customer:
 * it sees every gallery assigned to the customer and every quote, invoice,
 * contract and document of the customer, whoever on the studio side made
 * them. The admin routes, in contrast, keep each photographer's CRM rows and
 * galleries apart (crmAccess.js, ownership.js). Giving out a login — adding
 * a contact, moving a login to another address, widening a contact's rights,
 * sending an invitation or a password reset — would therefore let an admin
 * read another photographer's records through the portal.
 *
 * Rule: a Super Admin may always. Any other admin only for a customer they
 * created, and only while nothing of the customer belongs to someone else:
 * no quote, invoice or contract created by another admin (or by nobody, a
 * legacy row whose owner cannot be told), no document uploaded by another
 * admin, and no assigned or document-linked gallery the caller does not own
 * (the owner rule CRM callers of filterOwnedEventIds keep, as PUT
 * /customers/:id/events does).
 */
const { db } = require('../database/db');
const { withTrustedCrmAccess } = require('../database/crmAccess');
const { filterOwnedEventIds } = require('../middleware/ownership');
const { AppError } = require('../utils/errors');

const CRM_ROOTS = ['quotes', 'invoices', 'contracts'];

function forbidden() {
  return new AppError(
    'Only a Super Admin can give portal access to this customer: it was created by another admin, '
      + 'or it has galleries or records of another admin that a portal login would see.',
    403,
    'PORTAL_GRANT_FORBIDDEN',
  );
}

// Rows of another admin, or of no recorded admin, hold the customer.
const notBy = (query, column, adminId) => query.where((q) => q.whereNull(column).orWhereNot(column, adminId));

async function mayGrantPortalAccess(admin, customerId) {
  if (admin && admin.roleName === 'super_admin') return true;
  const adminId = Number(admin && admin.id);
  if (!Number.isInteger(adminId) || adminId <= 0) return false;

  // Trusted: the caller's scoped view would hide exactly the foreign rows.
  return withTrustedCrmAccess('portal grant ownership check', async () => {
    const customer = await db('customer_accounts').where('id', customerId).first('id', 'created_by_admin_id');
    // A missing customer is the route's 404 to answer.
    if (!customer) return true;
    if (Number(customer.created_by_admin_id) !== adminId) return false;

    for (const table of CRM_ROOTS) {
      const foreign = await notBy(db(table).where('customer_account_id', customerId), 'created_by_admin_id', adminId)
        .first('id');
      if (foreign) return false;
    }

    const documents = await db('customer_documents').where('customer_account_id', customerId)
      .select('uploader_type', 'uploader_id', 'event_id');
    if (documents.some((d) => d.uploader_type === 'admin' && Number(d.uploader_id) !== adminId)) return false;

    const assigned = await db('event_customer_assignments').where('customer_account_id', customerId).pluck('event_id');
    const eventIds = [...new Set([...assigned, ...documents.map((d) => d.event_id)]
      .filter((id) => id != null).map(Number))];
    if (eventIds.length) {
      const { denied } = await filterOwnedEventIds(admin, eventIds);
      if (denied.length) return false;
    }
    return true;
  });
}

/** Throws 403 PORTAL_GRANT_FORBIDDEN unless `admin` may give out a login for the customer. */
async function assertMayGrantPortalAccess(admin, customerId) {
  if (!(await mayGrantPortalAccess(admin, customerId))) throw forbidden();
}

module.exports = { assertMayGrantPortalAccess, mayGrantPortalAccess };
