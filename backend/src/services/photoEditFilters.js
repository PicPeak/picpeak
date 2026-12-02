/**
 * The photo editor's filters (issue 2619): film looks as 3D LUTs, applied
 * last in the edit (photoEditMath.applyLut) at a strength of 0..100 %.
 *
 * Where they come from:
 *   - built in: our own looks, generated data (src/constants/
 *     photoEditFilters.json, from utils/photoEditLooks.js); the studio can
 *     hide one (editor settings, hidden_filters) and show it again, never
 *     delete it;
 *   - imported: an Adobe/Resolve .cube file (3D only), checked strictly;
 *   - saved from the editor: the light and colour of an edit baked into a
 *     LUT (bakeLook).
 *
 * Storage: in the database, so every backup, restore and portable export
 * carries them with no files of their own. A LUT is stored once by the
 * SHA-256 of its data (photo_edit_luts) and never changed; a filter row
 * (photo_edit_filters) names the LUT it has now. An edit names its LUT by
 * that hash, next to the filter's id. So a filter renamed, given another
 * LUT, or deleted never changes or breaks a photo that uses it: the photo
 * keeps the look it was saved with until it is saved again.
 *
 * LUT rows nothing refers to any more are collected (collectLuts, after
 * the review of PR 2697): not named by a filter, a preset, or any photo's
 * saved or applied edit (trashed photos too: they can come back), and
 * unused for a grace period (LUT_GRACE_MS). Every save path checks its LUT
 * first (filterRefusal), which marks it used: a row a save on this or
 * another replica has just accepted is never taken before that save
 * writes. A gallery archive carries the LUTs its edits name (its own
 * entry, archiveService), so a restore after the rows went has them. What
 * still holds a hash outside the database (an exported preset, an editor
 * open for longer than the grace with an old filter in its undo) is
 * refused when it is saved, never rendered without its look. Collected on
 * a filter's replace and delete and by the edit pass now and then. The
 * install's LUT data is capped (LUT_MAX_BYTES). Rows still never change:
 * the decoded cache below holds what a hash names, whether or not the row
 * is still there; a save still checks the database.
 */

const { db } = require('../database/db');
const math = require('../utils/photoEditMath');
const { encodeLut, LOOKS } = require('../utils/photoEditLooks');

const BUILTINS = require('../constants/photoEditFilters.json').filters;
const BUILTIN_BY_ID = new Map(BUILTINS.map((filter) => [filter.id, filter]));
const BUILTIN_BY_HASH = new Map(BUILTINS.map((filter) => [filter.hash, filter]));
const BUILTIN_NAMES = new Map(LOOKS.map((look) => [look.id, look.name]));

const { minSize: MIN_SIZE, maxSize: MAX_SIZE, cubeBytes: MAX_CUBE_BYTES } = math.LIMITS.lut;
const NAME_MAX = 80;
const MAX_FILTERS = 200;
// A LUT row unused this long, and named by nothing, is collected.
const LUT_GRACE_MS = 24 * 3600 * 1000;
// At most this much LUT data an install keeps (base64 text), unless PHOTO_EDIT_LUT_MAX_BYTES says otherwise.
const LUT_MAX_BYTES = 256 * 1024 * 1024;
const lutMaxBytes = () => {
  const value = Number(process.env.PHOTO_EDIT_LUT_MAX_BYTES);
  return Number.isFinite(value) && value > 0 ? value : LUT_MAX_BYTES;
};
// Points per axis of a look baked from the sliders: their curves are
// smooth, 33 is the common size of a .cube look.
const BAKE_SIZE = 33;
// A .cube value outside this range is not a colour, whatever the domain.
const VALUE_RANGE = [-1, 2];
// Decoded LUTs kept in this process, by hash (a render, a preview fetch).
const CACHE_ENTRIES = 24;

const customId = (row) => `u${row.id}`;
const rowIdOf = (id) => (/^u[1-9][0-9]{0,9}$/.test(String(id)) ? Number(String(id).slice(1)) : null);

/** A name as stored: trimmed, control characters out, at most NAME_MAX; null when nothing is left. */
function cleanName(raw) {
  if (typeof raw !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const name = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, NAME_MAX);
  return name || null;
}

function cleanAmount(raw) {
  return Number.isInteger(raw) && raw >= 1 && raw <= 100 ? raw : null;
}

// ------------------------------------------------------------------ LUTs

const cache = new Map();

/** A stored LUT row as { size, data: Float32Array (0..1) }. */
function decodeRow(row) {
  const bytes = Buffer.from(row.data, 'base64');
  const values = new Float32Array(bytes.length / 2);
  for (let i = 0; i < values.length; i++) values[i] = bytes.readUInt16LE(i * 2) / 65535;
  return { size: Number(row.size), data: values };
}

/**
 * Store LUT values (0..1, size^3 * 3) once; returns its hash. The cap is
 * counted and the row written in one transaction, the LUT table locked on
 * PostgreSQL (SQLite has one writer): two LUTs stored at once cannot both
 * pass a cap only one of them fits.
 */
async function storeLut(size, values, conn = db) {
  if (!conn.isTransaction) return db.transaction((trx) => storeLut(size, values, trx));
  await lockTable(conn, 'photo_edit_luts');
  const { data, hash } = encodeLut(values);
  // Stored already: marked used in the same statement that finds it, so a
  // clean-up cannot take it before the filter or edit that is handed this
  // hash names it. Gone (or never there): written.
  const found = await conn('photo_edit_luts').where({ hash }).update({ used_at: new Date().toISOString() });
  if (!found) {
    if ((await lutBytes(conn)) + data.length > lutMaxBytes()) {
      // What nothing names goes first; still too much, the new one is refused.
      await collectLuts({ conn });
      if ((await lutBytes(conn)) + data.length > lutMaxBytes()) {
        throw Object.assign(new Error('The studio keeps no more LUT data: delete filters it no longer uses'), { status: 409 });
      }
    }
    await conn('photo_edit_luts').insert({ hash, size, data, created_at: new Date().toISOString() }).onConflict('hash').ignore();
  }
  return hash;
}

const lutBytes = async (conn = db) => Number((await conn('photo_edit_luts').sum({ n: conn.raw('length(data)') }).first()).n) || 0;

/**
 * Delete the LUT rows nothing names any more and nobody has used within the
 * grace (see the top of this file). One statement a row, the reference
 * check in it, so a reference written meanwhile keeps the row. Built-ins'
 * rows stay (any edit may name them again; they are written back on use
 * anyway). Returns the hashes removed.
 */
async function collectLuts({ conn = db, now = Date.now() } = {}) {
  const cutoff = new Date(now - LUT_GRACE_MS).toISOString();
  const candidates = await conn('photo_edit_luts')
    .whereRaw('coalesce(used_at, created_at) < ?', [cutoff])
    .whereNotIn('hash', conn('photo_edit_filters').select('lut_hash'))
    .pluck('hash');
  const removed = [];
  for (const hash of candidates) {
    if (BUILTIN_BY_HASH.has(hash)) continue;
    const like = `%"lut":"${hash}"%`;
    const deleted = await conn('photo_edit_luts').where({ hash })
      .whereRaw('coalesce(used_at, created_at) < ?', [cutoff])
      .whereNotExists(conn('photo_edit_filters').select(conn.raw('1')).where('lut_hash', hash))
      .whereNotExists(conn('photo_edit_presets').select(conn.raw('1')).where('params', 'like', like))
      .whereNotExists(conn('photos').select(conn.raw('1')).where((q) => q.where('edit_params', 'like', like).orWhere('edit_applied_params', 'like', like)))
      .del();
    if (deleted) removed.push(hash);
  }
  return removed;
}

/**
 * The LUT of `hash` ({ size, data }), or null when there is none. A built-in
 * look's LUT is written to the database the first time it is asked for, so
 * a backup has every LUT an edit names, also after the built-in data changes
 * in a later version.
 */
async function lutForHash(hash, conn = db) {
  if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) return null;
  if (cache.has(hash)) return cache.get(hash);
  let row = await conn('photo_edit_luts').where({ hash }).first();
  if (!row && BUILTIN_BY_HASH.has(hash)) {
    const builtin = BUILTIN_BY_HASH.get(hash);
    row = { hash, size: builtin.size, data: builtin.data };
    await conn('photo_edit_luts').insert({ ...row, created_at: new Date().toISOString() }).onConflict('hash').ignore();
  }
  if (!row) return null;
  const lut = decodeRow(row);
  cache.set(hash, lut);
  if (cache.size > CACHE_ENTRIES) cache.delete(cache.keys().next().value);
  return lut;
}

/** The LUT an edit's filter names, null for an edit without one; throws when it is missing (a render never leaves the look out). */
async function lutForParams(params) {
  if (!params?.filter) return null;
  const lut = await lutForHash(params.filter.lut);
  if (!lut) throw Object.assign(new Error(`The LUT ${params.filter.lut.slice(0, 12)} of the edit is missing`), { code: 'LUT_MISSING' });
  return lut;
}

/**
 * Why the edit's filter cannot be saved, or null: its LUT must be in the
 * database (a built-in's is written there now), whatever this process has
 * cached.
 */
async function filterRefusal(params) {
  if (!params?.filter) return null;
  const hash = params.filter.lut;
  const now = new Date().toISOString();
  if (BUILTIN_BY_HASH.has(hash)) {
    const builtin = BUILTIN_BY_HASH.get(hash);
    await db('photo_edit_luts').insert({ hash, size: builtin.size, data: builtin.data, created_at: now })
      .onConflict('hash').ignore();
    return null;
  }
  // Marked used before the save writes: a clean-up meanwhile keeps the row (collectLuts).
  return (await db('photo_edit_luts').where({ hash }).update({ used_at: now })) ? null : 'The edit names a filter this studio does not have';
}

// ------------------------------------------------------------------ .cube

/**
 * A .cube file (the Adobe / Resolve 3D LUT format) as { title, size, values }
 * on the domain 0..1, or { error }. Strict: a 3D LUT only (LUT_3D_SIZE 2 to
 * 65; a 1D LUT is refused), DOMAIN_MIN / DOMAIN_MAX or LUT_3D_INPUT_RANGE
 * taken, every number finite and in a sane range, exactly size^3 lines of
 * data. A LUT on another domain is resampled onto 0..1.
 */
function parseCube(text) {
  if (typeof text !== 'string' || !text.trim()) return { error: 'The .cube file is empty' };
  if (Buffer.byteLength(text, 'utf8') > MAX_CUBE_BYTES) return { error: `A .cube file may be at most ${MAX_CUBE_BYTES / 1024 / 1024} MB` };
  let title = null;
  let size = null;
  let min = [0, 0, 0];
  let max = [1, 1, 1];
  const rows = [];
  const numbers = (parts, count, what) => {
    if (parts.length !== count) throw new Error(`${what} needs ${count} numbers`);
    const out = parts.map(Number);
    if (out.some((v) => !Number.isFinite(v))) throw new Error(`${what} has a value that is not a number`);
    return out;
  };
  try {
    const lines = text.split(/\r\n|\r|\n/);
    for (let i = 0; i < lines.length; i++) {
      // A quoted TITLE is read whole before comments go: only a # outside quotes starts one.
      const quoted = lines[i].match(/^\s*TITLE\s+"([^"]*)"/i);
      if (quoted) {
        title = quoted[1];
        continue;
      }
      const line = lines[i].replace(/#.*$/, '').trim();
      if (!line) continue;
      const parts = line.split(/\s+/);
      const word = parts[0].toUpperCase();
      if (word === 'TITLE') {
        title = line.replace(/^TITLE\s+/i, '').replace(/^"/, '').trim() || null;
      } else if (word === 'LUT_1D_SIZE' || word === 'LUT_1D_INPUT_RANGE') {
        return { error: 'This is a 1D LUT; a filter needs a 3D LUT (LUT_3D_SIZE)' };
      } else if (word === 'LUT_3D_SIZE') {
        if (size !== null) throw new Error('LUT_3D_SIZE is given twice');
        const [n] = numbers(parts.slice(1), 1, 'LUT_3D_SIZE');
        if (!Number.isInteger(n) || n < MIN_SIZE || n > MAX_SIZE) throw new Error(`LUT_3D_SIZE must be ${MIN_SIZE} to ${MAX_SIZE}`);
        size = n;
      } else if (word === 'DOMAIN_MIN') {
        min = numbers(parts.slice(1), 3, 'DOMAIN_MIN');
      } else if (word === 'DOMAIN_MAX') {
        max = numbers(parts.slice(1), 3, 'DOMAIN_MAX');
      } else if (word === 'LUT_3D_INPUT_RANGE') {
        const [lo, hi] = numbers(parts.slice(1), 2, 'LUT_3D_INPUT_RANGE');
        min = [lo, lo, lo];
        max = [hi, hi, hi];
      } else if (/^[-+.\d]/.test(parts[0])) {
        if (size === null) throw new Error('The data starts before LUT_3D_SIZE');
        const value = numbers(parts, 3, `Line ${i + 1}`);
        if (value.some((v) => v < VALUE_RANGE[0] || v > VALUE_RANGE[1])) throw new Error(`Line ${i + 1} has a value out of range`);
        rows.push(value);
        if (rows.length > size ** 3) throw new Error(`The file has more than ${size ** 3} lines of data`);
      } else {
        throw new Error(`Unknown keyword ${parts[0].slice(0, 30)}`);
      }
    }
  } catch (error) {
    return { error: error.message };
  }
  if (size === null) return { error: 'The file has no LUT_3D_SIZE: it is not a 3D LUT' };
  if (rows.length !== size ** 3) return { error: `The file has ${rows.length} lines of data; LUT_3D_SIZE ${size} needs ${size ** 3}` };
  if (min.some((v, c) => !(max[c] > v))) return { error: 'DOMAIN_MAX must be above DOMAIN_MIN' };
  const values = new Float64Array(size ** 3 * 3);
  rows.forEach((row, i) => values.set(row, i * 3));
  const plain = min.every((v) => v === 0) && max.every((v) => v === 1);
  return { title: cleanName(title), ...(plain ? { size, values } : resample(values, size, min, max)) };
}

/**
 * The points per axis a LUT made for the domain [min, max] is resampled to
 * on 0..1. The table's own points (its knots) and the domain's edges are
 * where the transform bends: the smallest size from the table's own
 * resolution up that puts every one of them inside 0..1 on a grid point
 * keeps the transform exactly; else the largest size that puts the edges
 * on grid points; else the most points a LUT may have.
 */
function resampleSize(size, min, max) {
  const onGrid = (k, x) => Math.abs(x * (k - 1) - Math.round(x * (k - 1))) < 1e-9;
  const inside = (x) => x > 0 && x < 1;
  const edges = [...min, ...max].filter(inside);
  const knots = [0, 1, 2].flatMap((c) => Array.from({ length: size }, (_, j) => min[c] + (j * (max[c] - min[c])) / (size - 1))).filter(inside);
  const span = Math.min(...[0, 1, 2].map((c) => max[c] - min[c]));
  const needed = Math.min(MAX_SIZE, Math.max(size, Math.ceil((size - 1) / span) + 1));
  for (let k = needed; k <= MAX_SIZE; k++) if (knots.every((x) => onGrid(k, x))) return k;
  for (let k = MAX_SIZE; k >= needed; k--) if (edges.every((x) => onGrid(k, x))) return k;
  return MAX_SIZE;
}

/**
 * A LUT on the domain [min, max] as a LUT on 0..1: each input read on the
 * domain and clamped to its edges (outside it, the LUT's edge values),
 * sampled on a grid fine enough to keep the transform (resampleSize).
 */
function resample(values, size, min, max) {
  const lut = { size, data: values };
  const n = resampleSize(size, min, max);
  const out = new Float64Array(n ** 3 * 3);
  const point = [0, 0, 0];
  for (let b = 0; b < n; b++) {
    for (let g = 0; g < n; g++) {
      for (let r = 0; r < n; r++) {
        [r, g, b].forEach((v, c) => { point[c] = (v / (n - 1) - min[c]) / (max[c] - min[c]); });
        out.set(math.applyLut(lut, 1, point), ((b * n + g) * n + r) * 3);
      }
    }
  }
  return { size: n, values: out };
}

/** A LUT as .cube text, on 0..1. */
function cubeText(name, lut) {
  const lines = [
    `TITLE "${String(name).replace(/"/g, '\'')}"`,
    '# Exported from PicPeak',
    `LUT_3D_SIZE ${lut.size}`,
    'DOMAIN_MIN 0.0 0.0 0.0',
    'DOMAIN_MAX 1.0 1.0 1.0',
  ];
  for (let i = 0; i < lut.data.length; i += 3) {
    lines.push(`${lut.data[i].toFixed(6)} ${lut.data[i + 1].toFixed(6)} ${lut.data[i + 2].toFixed(6)}`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * The light and colour of an edit as a LUT: what the sliders (and a filter
 * they sit under) do to a display-referred picture, sampled on a 33-point
 * grid. Geometry and detail are not in it (a LUT moves no pixels and knows
 * no neighbours); a RAW's develop is not either: the look is taken as it
 * acts on a JPEG.
 */
async function bakeLook(params) {
  const tone = math.mergeParts(math.DEFAULT_PARAMS, params, ['tone']);
  Object.assign(tone, { clarity: 0, sharpen: 0, nr: 0, develop: false });
  const lut = await lutForParams(tone);
  const prep = math.prepare(tone);
  const size = BAKE_SIZE;
  const values = new Float64Array(size ** 3 * 3);
  for (let b = 0; b < size; b++) {
    for (let g = 0; g < size; g++) {
      for (let r = 0; r < size; r++) {
        values.set(math.referencePixel([r / (size - 1), g / (size - 1), b / (size - 1)], tone, { prep, lut }), ((b * size + g) * size + r) * 3);
      }
    }
  }
  return { size, values };
}

// --------------------------------------------------------------- filters

/** The built-ins the studio hid (editor settings). */
async function hiddenBuiltins() {
  return (await require('./photoEditorSettings').storedSettings()).hidden_filters;
}

const builtinPayload = (filter, hidden) => ({
  id: filter.id, name: BUILTIN_NAMES.get(filter.id) || filter.id, builtin: true, hidden: hidden.includes(filter.id),
  lut: filter.hash, size: filter.size, default_amount: filter.default_amount, source: 'builtin',
});
const customPayload = (row, size) => ({
  id: customId(row), name: row.name, builtin: false, hidden: false, lut: row.lut_hash, size, default_amount: Number(row.default_amount), source: row.source,
  created_by: row.created_by_admin_id == null ? null : Number(row.created_by_admin_id),
});

/** Every filter: the built-ins first, in their order (hidden ones marked), then the studio's by name. */
async function listFilters() {
  const hidden = await hiddenBuiltins();
  const rows = await db('photo_edit_filters as f').leftJoin('photo_edit_luts as l', 'l.hash', 'f.lut_hash')
    .select('f.*', 'l.size as lut_size').orderBy('f.name', 'asc').orderBy('f.id', 'asc');
  return [...BUILTINS.map((filter) => builtinPayload(filter, hidden)), ...rows.map((row) => customPayload(row, Number(row.lut_size) || null))];
}

/** One filter by its id ('u12' or a built-in's), with its LUT row's size, or null. */
async function findFilter(id) {
  if (BUILTIN_BY_ID.has(id)) return builtinPayload(BUILTIN_BY_ID.get(id), await hiddenBuiltins());
  const rowId = rowIdOf(id);
  const row = rowId ? await db('photo_edit_filters').where({ id: rowId }).first() : null;
  if (!row) return null;
  const lut = await db('photo_edit_luts').where({ hash: row.lut_hash }).first('size');
  return customPayload(row, lut ? Number(lut.size) : null);
}

async function createFilter({ name, size, values, source, adminId }) {
  const now = new Date().toISOString();
  const id = await db.transaction(async (trx) => {
    // Counted and inserted under one lock: requests at once cannot go past the cap.
    await lockTable(trx, 'photo_edit_filters');
    const count = Number((await trx('photo_edit_filters').count('id as count').first()).count);
    if (count >= MAX_FILTERS) throw Object.assign(new Error(`At most ${MAX_FILTERS} filters`), { status: 409 });
    const hash = await storeLut(size, values, trx);
    const inserted = await trx('photo_edit_filters').insert({
      name, lut_hash: hash, default_amount: 100, source, created_by_admin_id: adminId, created_at: now, updated_at: now,
    }).returning('id');
    return typeof inserted[0] === 'object' ? inserted[0].id : inserted[0];
  });
  return findFilter(`u${id}`);
}

async function updateFilter(id, { name, defaultAmount }) {
  const rowId = rowIdOf(id);
  const update = { updated_at: new Date().toISOString() };
  if (name !== undefined) update.name = name;
  if (defaultAmount !== undefined) update.default_amount = defaultAmount;
  await db('photo_edit_filters').where({ id: rowId }).update(update);
  return findFilter(id);
}

/** Give a filter another LUT. Photos saved with the old one keep it (their edits name its hash, which stays). */
async function replaceLut(id, { size, values }) {
  const hash = await storeLut(size, values);
  await db('photo_edit_filters').where({ id: rowIdOf(id) }).update({ lut_hash: hash, updated_at: new Date().toISOString() });
  // The LUT it had goes once nothing names it and its grace is over.
  await collectLuts();
  return findFilter(id);
}

/** Delete a filter; its LUT goes once nothing names it (collectLuts). */
async function deleteFilter(id) {
  await db('photo_edit_filters').where({ id: rowIdOf(id) }).del();
  await collectLuts();
}

/**
 * The LUT rows the stored edits `paramsList` name (a gallery archive carries
 * them, so a restore after they were collected still has its looks).
 * Built-ins are left out: their data is in the code.
 */
async function lutRowsNamedBy(paramsList) {
  const hashes = new Set();
  for (const raw of paramsList) {
    const params = math.parseStoredParams(raw);
    if (params?.filter && !BUILTIN_BY_HASH.has(params.filter.lut)) hashes.add(params.filter.lut);
  }
  if (!hashes.size) return [];
  return db('photo_edit_luts').whereIn('hash', [...hashes]).select('hash', 'size', 'data');
}

/**
 * LUT rows from an archive, put back where missing. Each is checked: a
 * hash of 64 hex that is the SHA-256 of its data, a size of 2..65 and data
 * of exactly size^3 RGB 16-bit values; anything else is skipped. A restore
 * never loses a look, so it may take the install past its LUT cap; then
 * `over_cap` says by how much ({ bytes, cap }), and new LUTs are refused
 * (after a clean-up) until it is under again. Returns { written, over_cap }.
 */
async function restoreLutRows(rows) {
  let written = 0;
  if (Array.isArray(rows)) {
    const crypto = require('crypto');
    for (const row of rows) {
      if (!row || typeof row.hash !== 'string' || !/^[0-9a-f]{64}$/.test(row.hash) || typeof row.data !== 'string') continue;
      const size = Number(row.size);
      if (!Number.isInteger(size) || size < MIN_SIZE || size > MAX_SIZE) continue;
      const bytes = Buffer.from(row.data, 'base64');
      if (bytes.length !== size ** 3 * 6 || crypto.createHash('sha256').update(bytes).digest('hex') !== row.hash) continue;
      const now = new Date().toISOString();
      // One there already is marked used: the restored edits name it now.
      if (await db('photo_edit_luts').where({ hash: row.hash }).update({ used_at: now })) continue;
      const inserted = await db('photo_edit_luts').insert({ hash: row.hash, size, data: bytes.toString('base64'), created_at: now })
        .onConflict('hash').ignore();
      if (inserted && (Array.isArray(inserted) ? inserted.length : inserted)) written++;
    }
  }
  const bytes = written ? await lutBytes() : 0;
  return { written, over_cap: bytes > lutMaxBytes() ? { bytes, cap: lutMaxBytes() } : null };
}

/**
 * Lock a table for a count-then-insert (a cap): on PostgreSQL in the
 * transaction; SQLite has one writer, and its transaction holds it.
 */
async function lockTable(trx, table) {
  if (trx.client.config.client === 'pg') await trx.raw('LOCK TABLE ?? IN SHARE ROW EXCLUSIVE MODE', [table]);
}

/**
 * Whether `admin` may change or delete a studio item (a preset, a filter)
 * created by `createdBy`: its creator, or an admin with settings.edit
 * (the studio's settings). Applying and creating take photos.edit only.
 */
async function mayManage(admin, createdBy) {
  if (createdBy != null && Number(createdBy) === Number(admin.id)) return true;
  return require('../middleware/permissions').userHasAnyPermission(admin.id, ['settings.edit']);
}

/**
 * How many photos and presets use a filter's LUT now, which the settings say
 * before deleting it. Photos are counted in the galleries `admin` may open
 * only (requireEventOwnership's rule): the count says nothing about other
 * owners' galleries. Presets are the studio's.
 */
async function usageOf(filter, admin) {
  const like = `%"lut":"${filter.lut}"%`;
  const { scopeEventsQuery } = require('../middleware/ownership');
  const visible = scopeEventsQuery(db('events').select('events.id'), admin, 'events.created_by');
  const photos = Number((await db('photos').whereNull('deleted_at').where('edit_params', 'like', like)
    .whereIn('event_id', visible).count('id as count').first()).count);
  const presets = Number((await db('photo_edit_presets').where('params', 'like', like).count('id as count').first()).count);
  return { photos, presets };
}

module.exports = {
  BUILTINS,
  BAKE_SIZE,
  cleanName,
  cleanAmount,
  rowIdOf,
  storeLut,
  lutForHash,
  lutForParams,
  filterRefusal,
  parseCube,
  cubeText,
  bakeLook,
  listFilters,
  findFilter,
  createFilter,
  updateFilter,
  replaceLut,
  deleteFilter,
  usageOf,
  collectLuts,
  lutRowsNamedBy,
  restoreLutRows,
  lockTable,
  mayManage,
};
