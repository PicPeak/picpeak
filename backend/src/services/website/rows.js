/**
 * The two rows of website_documents (issue 2618): the draft and the
 * published document, each one JSON document.
 */
const { db } = require('../../database/db');

function parseDocument(row) {
  if (!row) return null;
  try {
    return JSON.parse(row.document);
  } catch {
    return null;
  }
}

async function readRow(state, conn = db) {
  return conn('website_documents').where({ state }).first();
}

/**
 * The draft row inside a transaction, locked on PostgreSQL (SQLite runs one
 * writer at a time anyway). Saving, publishing and deleting an upload all
 * take this lock first, so they run one after the other.
 */
async function lockDraftRow(trx) {
  const query = trx('website_documents').where({ state: 'draft' });
  if (trx.client.config.client === 'pg') query.forUpdate();
  return query.first();
}

module.exports = { parseDocument, readRow, lockDraftRow };
