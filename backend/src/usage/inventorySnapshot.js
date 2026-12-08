'use strict';
const { MAX_INVENTORY_COUNT, inventoryKeysFor, WEBSITE_BLOCKS, PROJECT_PARTS } = require('./schema.cjs');
const { livePhotos } = require('../utils/photoVisibility');
const { formatBoolean } = require('../utils/dbCompat');

// Installation totals only. No entity rows, IDs, names, file metadata,
// groupings, logs, processing results or visitor actions reach this layer.
// usage.v3–v6 report galleries and photos; usage.v7 adds the totals listed in
// its catalog. Each value is one number for the whole installation.

function checkTotal(count) {
  if (!Number.isSafeInteger(count) || count < 0 || count > MAX_INVENTORY_COUNT)
    throw new Error('Usage inventory total is outside the supported range');
  return count;
}

async function has(db, table, columns = []) {
  if (!(await db.schema.hasTable(table))) return false;
  for (const column of columns) if (!(await db.schema.hasColumn(table, column))) return false;
  return true;
}

// The website builder's draft document, parsed. Only its structure is read:
// how many pages and menu entries, and which block types appear.
async function draftWebsite(db) {
  if (!(await has(db, 'website_documents', ['state', 'document']))) return null;
  const row = await db('website_documents').where({ state: 'draft' }).first('document');
  if (!row) return null;
  try {
    const document = JSON.parse(row.document);
    return document && typeof document === 'object' ? document : null;
  } catch {
    return null;
  }
}
const pagesOf = (document) => (Array.isArray(document?.pages) ? document.pages : []);
// A document without a stored menu shows its pages in page order
// (website/document.js normalizeMenu), so those are its menu entries.
const menuItemsOf = (document) => (Array.isArray(document?.menu?.items) ? document.menu.items : pagesOf(document));

async function inventorySnapshot(db, version = 'usage.v6') {
  const keys = inventoryKeysFor(version);
  const v7 = keys.includes('videos');
  // Table presence is read before the transaction, on the plain connection.
  const present = v7 ? {
    customers: await has(db, 'customer_accounts', ['is_active']),
    projects: await has(db, 'projects'),
    downloadsDisabled: await has(db, 'events', ['allow_downloads']),
    downloadLimit: await has(db, 'events', ['download_limit']),
  } : {};
  const website = v7 ? await draftWebsite(db) : null;
  const count = async (query) => Number((await query.count('* as count'))[0].count);
  return db.transaction(async (tx) => {
    const inventory = {
      galleries: await count(tx('events')),
      photos: await count(livePhotos(tx).where((q) => q.whereNull('media_type').orWhereNot('media_type', 'video'))),
    };
    if (v7) {
      // The exact complement of `photos`.
      inventory.videos = await count(livePhotos(tx).where('media_type', 'video'));
      inventory.customers = present.customers
        ? await count(tx('customer_accounts').where('is_active', formatBoolean(true))) : 0;
      inventory.projects = present.projects ? await count(tx('projects')) : 0;
      inventory.galleries_downloads_disabled = present.downloadsDisabled
        ? await count(tx('events').where('allow_downloads', formatBoolean(false))) : 0;
      inventory.galleries_download_limit = present.downloadLimit
        ? await count(tx('events').whereNotNull('download_limit')) : 0;
      inventory.website_pages = pagesOf(website).length;
      inventory.website_menu_items = menuItemsOf(website).length;
    }
    for (const value of Object.values(inventory)) checkTotal(value);
    return Object.fromEntries(keys.map((key) => [key, inventory[key]]));
  }, db.client.config.client === 'pg' ? { isolationLevel: 'repeatable read', readOnly: true } : {});
}

// Which block types from the fixed list appear in the draft, nothing more.
async function websiteBlocksSnapshot(db) {
  const types = new Set();
  for (const page of pagesOf(await draftWebsite(db)))
    for (const block of Array.isArray(page?.blocks) ? page.blocks : [])
      if (WEBSITE_BLOCKS.includes(block?.type)) types.add(block.type);
  return WEBSITE_BLOCKS.filter((type) => types.has(type)).sort();
}

// Which kinds of records are linked to at least one project. One existence
// check each; never a count, a project or a record.
const PROJECT_PART_SOURCES = {
  brief: 'project_briefs',
  hours: 'customer_hour_entries',
  quotes: 'quotes',
  contracts: 'contracts',
  invoices: 'invoices',
  documents: 'customer_documents',
  booking_requests: 'booking_requests',
};
async function projectPartsSnapshot(db) {
  const parts = [];
  for (const part of PROJECT_PARTS) {
    const table = PROJECT_PART_SOURCES[part];
    if (!table || !(await has(db, table, ['project_id']))) continue;
    if (await db(table).whereNotNull('project_id').select(db.raw('1 as present')).first()) parts.push(part);
  }
  return parts.sort();
}

module.exports = { inventorySnapshot, websiteBlocksSnapshot, projectPartsSnapshot };
