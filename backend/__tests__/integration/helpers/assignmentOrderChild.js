/**
 * Runs outside Jest on purpose: inside Jest a Date written through knex and
 * sqlite3 lands as "[object Object]", so the epoch-ms storage a manual
 * assignment gets in production cannot be seen there. Plain node stores it
 * the way a real SQLite install does. Used by conversionAssignmentOrder.
 *
 * argv: quoteId adminId customerId manualEventId
 * Prints the customer's gallery ids in getCustomerById order, as JSON.
 */
require('../../../src/database/crmAccess').enterTrustedCrmFixtureContext();
const { db } = require('../../../src/database/db');
const quoteService = require('../../../src/services/quoteService');
const customerAccountsService = require('../../../src/services/customerAccountsService');

(async () => {
  const [quoteId, adminId, customerId, manualEventId] = process.argv.slice(2).map(Number);
  const converted = await quoteService.convertToEvent(quoteId, adminId, { hold: true, skipInvoices: true });
  await new Promise((r) => setTimeout(r, 20));
  // The manual one is assigned later, so it is the newer assignment.
  await customerAccountsService.setAssignmentsForCustomer(customerId, [converted.eventId, manualEventId], adminId);
  const { events } = await customerAccountsService.getCustomerById(customerId);
  process.stdout.write(JSON.stringify({ convertedId: converted.eventId, order: events.map((e) => e.id) }));
  await db.destroy();
  // Service modules leave timers behind; nothing else is pending here.
  process.exit(0);
})().catch(async (e) => {
  process.stderr.write(String(e && e.stack));
  process.exit(1);
});
