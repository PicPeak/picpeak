const express = require('express');
const path = require('path');
const fs = require('fs').promises;
const os = require('os');
const { db } = require('../database/db');
const { leftJoinLivePhotos, livePhotos } = require('../utils/photoVisibility');
const { formatBoolean } = require('../utils/dbCompat');
const { slugify } = require('../utils/slug');
const { adminAuth } = require('../middleware/auth');
const { requirePermission } = require('../middleware/permissions');
const StreamZip = require('node-stream-zip');
const { requireEventOwnership, requireEventOwner, scopeEventsListQuery } = require('../middleware/ownership');
const { assertZipEntriesWithin } = require('../utils/safePath');
const { escapeLikePattern, likeWithEscape, unicodeSearchForms } = require('../utils/sqlSecurity');
const logger = require('../utils/logger');
const { sanitizeForZipEntry } = require('../utils/filenameSanitizer');
const { getPagination } = require('../utils/routeHelpers');
const { ALLOWED_MEDIA_TYPES, ALLOWED_VIDEO_TYPES } = require('../utils/fileSecurityUtils');
const { toIso } = require('../utils/dateNormalize');
const { clearGuestCredits } = require('../services/photoCredit');
const folderTree = require('../services/folderTreeService');
const { parseBooleanInput } = require('../utils/parsers');
const { getStorage } = require('../services/storage');
const {
  claimArchive, isArchiveRunning, recordSupersededArchive, supersededArchives, legacyArchiveKeys,
} = require('../services/archiveService');
const { pipeStreamToResponse, answerVanished } = require('../utils/streamResponse');
const { deleteEventRows } = require('./adminEvents/helpers');
const { getStoragePath } = require('../config/storage');
const { MAX_BATCH_ROWS, MAX_BATCH_BINDINGS } = require('../services/portableImportRows');
const router = express.Router();

/**
 * The rebuilt photo rows, in chunks and in one transaction (issue 2748).
 *
 * A single multi-row insert compiles on SQLite to INSERT ... SELECT ...
 * UNION ALL, capped at 500 terms, so a gallery of more than 500 photos never
 * came back. Chunks are sized as the portable import sizes them: at most 100
 * rows and 900 bound values, which also clears older SQLite builds' 999 and
 * PostgreSQL's 65,535. The transaction keeps it all-or-nothing, as the single
 * insert was: a failed chunk leaves no rows, the event stays archived, and a
 * retry inserts everything again. Nothing but the inserts runs inside it.
 *
 * Every row carries every key, so each chunk writes a key a row lacks the
 * way the single insert did (NULL on SQLite, the column default on
 * PostgreSQL) whichever other rows share its chunk.
 */
async function insertRestoredPhotos(rows) {
  const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))];
  const uniform = rows.map((row) => Object.fromEntries(columns.map((column) => [column, row[column]])));
  const perChunk = Math.max(1, Math.min(MAX_BATCH_ROWS, Math.floor(MAX_BATCH_BINDINGS / columns.length)));
  await db.transaction(async (trx) => {
    for (let i = 0; i < uniform.length; i += perChunk) {
      await trx('photos').insert(uniform.slice(i, i + perChunk));
    }
  });
}

// external_relpath and selection_hidden of a rebuilt photo row, from its
// manifest entry (issue 2356). A path another row of the event holds already
// is left off (the column is unique per event) and logged.
function restoredSourceFields(manifestEntry, takenRelpaths) {
  const relpath = typeof manifestEntry?.external_relpath === 'string' && manifestEntry.external_relpath
    ? manifestEntry.external_relpath : null;
  const hidden = manifestEntry?.selection_hidden === true || manifestEntry?.selection_hidden === 1;
  if (relpath && takenRelpaths.has(relpath)) {
    logger.warn(`Archive restore: ${relpath} is already held by another photo of the event; restoring ${manifestEntry.filename} without its source path`);
    return { external_relpath: null, selection_hidden: formatBoolean(hidden) };
  }
  if (relpath) takenRelpaths.add(relpath);
  return { external_relpath: relpath, selection_hidden: formatBoolean(hidden) };
}

/**
 * Which extracted files are media, for archives too old to carry a manifest.
 *
 * Derived from the upload map rather than listed here, so a format the
 * uploader starts accepting is restorable the same day. The hardcoded
 * jpg/jpeg/png/gif/webp list this replaced dropped every video and every DNG
 * the event held. The bytes came back, the rows did not, and a photo with no
 * row is gone as far as the gallery, the admin grid and every download are
 * concerned.
 */
const flattenExtensions = (map) => new Set(
  Object.values(map).flatMap((entry) => entry.extensions),
);
const RESTORABLE_EXTENSIONS = flattenExtensions(ALLOWED_MEDIA_TYPES);
const VIDEO_EXTENSIONS = flattenExtensions(ALLOWED_VIDEO_TYPES);

/** A single path segment: no separator of either kind, not `.` or `..`. */
const isBareFilename = (name) => typeof name === 'string'
  && name.length > 0
  && name !== '.'
  && name !== '..'
  && !/[\\/]/.test(name);

/**
 * The edit columns of a restored photo: its validated edit as a revision
 * still to render, held from guests until it is applied (edit_reveal, as an
 * editor duplicate is): unedited it would show what the edit changes, or a
 * second copy of an original. Or no edit.
 */
function restoredEditFields(entry, isVideo) {
  const math = require('../utils/photoEditMath');
  // Stored as every writer stores an edit: a RAW's change is a develop.
  const params = isVideo ? null : require('../services/photoEditRows').storedEditParams(entry, math.parseStoredParams(entry?.edit_params));
  return params
    ? { edit_params: math.canonicalJson(params), edit_rev: 1, edit_applied_rev: 0, edit_reveal: true }
    : { edit_params: null, edit_rev: 0, edit_applied_rev: 0, edit_reveal: false };
}

// Get all archived events
router.get('/', adminAuth, requirePermission('archives.view'), async (req, res) => {
  try {
    const { page, limit, offset } = getPagination(req);
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    const type = typeof req.query.type === 'string' ? req.query.type.trim() : '';
    const sortBy = ['date', 'name', 'size'].includes(req.query.sortBy) ? req.query.sortBy : 'date';

    // Search and type filtering run in SQL so both the returned rows and
    // the total count cover the whole archive table, not just the page the
    // client happens to be on. Values are bound, never interpolated. A
    // literal % or _ typed into the search box has to match itself rather
    // than act as a wildcard: escapeLikePattern() backslash-escapes them and
    // likeWithEscape() names that backslash in an explicit ESCAPE clause,
    // which matters because SQLite has no default escape character. Case
    // folding is likeWithEscape()'s job too (ILIKE on Postgres); LOWER() on
    // both sides is not an option because SQLite's LOWER() is ASCII-only.
    const applyFilters = (query) => {
      // Same visibility as the events list, so the rows, the total and the
      // stat cards never describe another owner's archives to a role limited
      // to its own events.
      scopeEventsListQuery(query, req.admin, 'events.created_by');
      if (search) {
        // Every stored spelling of the name (unicodeSearchForms).
        query.where((builder) => {
          for (const form of unicodeSearchForms(search)) {
            builder.orWhereRaw(likeWithEscape('events.event_name'), [`%${escapeLikePattern(form)}%`]);
          }
        });
      }
      if (type && type !== 'all') {
        query.where('events.event_type', type);
      }
      return query;
    };

    // Totals for the filtered set, so pagination AND the stat cards describe
    // the whole result rather than the page. Unjoined: joining photos here
    // would multiply archive_size by the event's photo count.
    const totalCount = await applyFilters(
      db('events').where('events.is_archived', formatBoolean(true))
    )
      .count('events.id as count')
      .sum({ archive_size: 'events.archive_size' })
      .first();

    // Photo total needs the join, so it is its own query for the same reason.
    // count(photos.id) rather than count(*): a left-joined event with no
    // photos must contribute 0, not 1.
    const photoTotal = await applyFilters(
      db('events').where('events.is_archived', formatBoolean(true))
    )
      .modify(leftJoinLivePhotos, 'events.id', 'photos.event_id')
      .count('photos.id as count')
      .first();

    // Get archived events
    const archivesQuery = applyFilters(
      db('events')
        .select(
          'events.*',
          db.raw('COUNT(DISTINCT photos.id) as photo_count'),
          db.raw('SUM(photos.size_bytes) as total_size')
        )
        .modify(leftJoinLivePhotos, 'events.id', 'photos.event_id')
        .where('events.is_archived', formatBoolean(true))
    ).groupBy('events.id');

    if (sortBy === 'name') {
      archivesQuery.orderBy('events.event_name', 'asc');
    } else if (sortBy === 'size') {
      // events.archive_size — the same number the Size column renders. It was
      // the archived *content* size (SUM(photos.size_bytes)) until the column
      // existed, which meant the list could be ordered by a value that is not
      // on screen. NULL is an archive whose zip could not be measured (missing
      // file, or a storage backend the backfill could not stat); it sorts as 0,
      // i.e. last, which is also what it displays as.
      archivesQuery.orderByRaw('COALESCE(events.archive_size, 0) desc');
    } else {
      archivesQuery.orderBy('events.archived_at', 'desc');
    }

    const archives = await archivesQuery.limit(limit).offset(offset);

    const archivesWithFileInfo = archives.map((archive) => {
      return {
        id: archive.id,
        slug: archive.slug,
        eventName: archive.event_name,
        eventDate: archive.event_date,
        eventType: archive.event_type,
        hostEmail: archive.host_email,
        archivedAt: archive.archived_at ? new Date(archive.archived_at).toISOString() : null,
        expiresAt: archive.expires_at ? new Date(archive.expires_at).toISOString() : null,
        photoCount: archive.photo_count || 0,
        originalSize: archive.total_size || 0,
        // Number(): bigInteger comes back from the pg driver as a string.
        archiveSize: Number(archive.archive_size) || 0,
        archivePath: archive.archive_path
      };
    });

    res.json({
      archives: archivesWithFileInfo,
      pagination: {
        page,
        limit,
        total: totalCount.count,
        totalPages: Math.ceil(totalCount.count / limit)
      },
      // Aggregates over the FILTERED set — the stat cards used to sum the rows
      // the client could see, so every figure was page-scoped while the footer
      // beside them reported the real total.
      totals: {
        archives: Number(totalCount.count) || 0,
        photos: Number(photoTotal.count) || 0,
        archiveSize: Number(totalCount.archive_size) || 0
      }
    });
  } catch (error) {
    logger.error('Archives list error:', error);
    res.status(500).json({ error: 'Failed to fetch archives' });
  }
});

// Get single archive details
router.get('/:id', adminAuth, requirePermission('archives.view'), requireEventOwnership, async (req, res) => {
  try {
    const archive = await db('events')
      .where('id', req.params.id)
      .where('is_archived', formatBoolean(true))
      .first();

    if (!archive) {
      return res.status(404).json({ error: 'Archive not found' });
    }

    // Get photo details
    const photos = await livePhotos(db)
      .where('event_id', archive.id)
      .select('filename', 'type', 'size_bytes', 'uploaded_at');

    // The zip lives wherever archiveService put it, which is the storage
    // backend, not necessarily the local STORAGE_PATH.
    let archiveFileInfo = null;
    if (archive.archive_path) {
      try {
        const stats = await getStorage().stat(archive.archive_path);
        if (stats) {
          archiveFileInfo = {
            size: stats.size,
            createdAt: stats.mtime,
            path: archive.archive_path
          };
        } else {
          logger.error(`Archive file not found in storage: ${archive.archive_path}`);
        }
      } catch (error) {
        logger.error('Archive file stat failed:', error);
      }
    }

    res.json({
      id: archive.id,
      slug: archive.slug,
      eventName: archive.event_name,
      eventDate: archive.event_date,
      eventType: archive.event_type,
      hostEmail: archive.host_email,
      adminEmail: archive.admin_email,
      welcomeMessage: archive.welcome_message,
      colorTheme: archive.color_theme,
      createdAt: archive.created_at,
      expiresAt: archive.expires_at,
      archivedAt: archive.archived_at,
      photos: photos.map((p) => ({ ...p, size_bytes: p.size_bytes == null ? null : Number(p.size_bytes) })),
      archiveFile: archiveFileInfo
    });
  } catch (error) {
    logger.error('Archive details error:', error);
    res.status(500).json({ error: 'Failed to fetch archive details' });
  }
});

// Restore archive
router.post('/:id/restore', adminAuth, requirePermission('archives.restore'), requireEventOwnership, async (req, res) => {
  let lease = null;
  // Set when the archive's filter LUTs took the studio past its LUT cap (restoreLutRows).
  let lutCapExceeded = null;
  try {
    let archive = await db('events')
      .where('id', req.params.id)
      .where('is_archived', formatBoolean(true))
      .first();

    if (!archive) {
      return res.status(404).json({ error: 'Archive not found' });
    }

    // The archive job sets is_archived before it deletes the originals and
    // derived files (issue 2012): restoring in that window would bring photos
    // back for the job to delete. The restore holds the gallery's archive
    // claim, so it waits for no job and none starts under it, and a job that
    // stalled past its lease sees the claim gone and stops deleting.
    lease = await claimArchive(archive.id);
    if (!lease) {
      return res.status(409).json({ error: 'This gallery is being archived right now', code: 'ARCHIVE_IN_PROGRESS' });
    }
    // Again under the claim: a restore that finished in the meantime.
    archive = await db('events')
      .where('id', archive.id)
      .where('is_archived', formatBoolean(true))
      .first();
    if (!archive) {
      return res.status(404).json({ error: 'Archive not found' });
    }

    // Check if archive file exists
    if (!archive.archive_path) {
      return res.status(400).json({ error: 'No archive file found' });
    }

    // archiveService wrote the zip with storage.putFromFile() and deleted the
    // originals with storage.delete(), so the zip is wherever the storage
    // backend keeps things. Looking for it under the local STORAGE_PATH
    // answered 404 for every archive on an S3 deployment, and the extracted
    // files landed on local disk where the gallery never looked for them.
    const storage = getStorage();
    if (!(await storage.exists(archive.archive_path))) {
      return res.status(404).json({ error: 'Archive file not found in storage' });
    }

    const eventPrefix = path.posix.join('events/active', archive.slug);
    // Holds the zip when the backend is remote, plus one entry at a time on
    // its way back into storage. Never the whole extracted event.
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'picpeak-restore-'));
    let zip = null;
    // Restored photo edits to render: the pass is woken below.
    let restoredEdits = false;
    try {
      // node-stream-zip reads by path. Local storage hands over its own file;
      // anything else is fetched to tmp first.
      let zipPath = storage.kind() === 'local' ? storage.resolveLocalPath(archive.archive_path) : null;
      if (!zipPath) {
        zipPath = path.join(tmpDir, 'archive.zip');
        await storage.getToFile(archive.archive_path, zipPath);
      }

      // node-stream-zip streams each entry on extract. adm-zip used to load
      // the whole archive into a Node Buffer up front, which capped restore
      // at 2 GiB (ERR_FS_FILE_TOO_LARGE). Real-world wedding archives
      // routinely cross that line. Credit: 8digit/picpeak@69033c6.
      zip = new StreamZip.async({ file: zipPath });

      logger.info(`Restoring archive into: ${eventPrefix}`);
      const entries = Object.values(await zip.entries());
      logger.info(`Archive contains ${entries.length} entries`);

      // Reject ZIP-slip entries before writing anything. Every entry becomes
      // a storage key under the event prefix, and both backends refuse a key
      // that climbs out, but refusing the whole archive up front beats
      // stopping halfway through (GHSA-jfhw-fj23-fx6x).
      try {
        assertZipEntriesWithin(entries, eventPrefix);
      } catch (slipErr) {
        logger.warn(`Refusing archive restore — unsafe entry path: ${slipErr.message}`);
        return res.status(400).json({ error: 'Archive contains invalid entry paths' });
      }

      // Load photos manifest if present. The gallery filenames are renamed on
      // upload, so `original_filename` (and category linkage) can't be derived
      // from the extracted files alone — they're only recoverable from the
      // manifest the archive process writes. Older archives have no manifest;
      // we fall back to filename for those.
      const manifestByFilename = new Map();
      // Exact match on the entry name the writer emitted, for archives that
      // record it. Unambiguous where the basename is not: two photos sharing
      // an original are emitted as `X.jpg` and `X_1.jpg`, and an original can
      // equal another row's internal name.
      const manifestByZipPath = new Map();
      // Aliases that more than one manifest row claims — see the loop below.
      const ambiguousAliases = new Set();
      try {
        const manifestEntry = await zip.entry('photos_manifest.json');
        // Same ENOENT the file read used to throw, so the catch below keeps
        // telling an absent manifest from an unreadable one.
        if (!manifestEntry) throw Object.assign(new Error('No photos manifest in archive'), { code: 'ENOENT' });
        const manifestRaw = (await zip.entryData(manifestEntry)).toString('utf8');
        const parsed = JSON.parse(manifestRaw);
        if (Array.isArray(parsed)) {
          // Two passes, and the order is the point. Canonical photos.filename
          // keys are claimed first and never yielded afterwards; aliases only
          // fill names no canonical row wanted. Interleaving them made the
          // result depend on manifest iteration order — the query has no
          // ORDER BY — and could delete a canonical key because some OTHER
          // row's original_filename happened to collide with it.
          // The internal filename becomes part of the storage key the file
          // goes back under, and posix.join folds a `..` away before either
          // backend could refuse it. Uploads only ever write a bare leaf
          // there, so anything else is a tampered manifest: the row is
          // dropped and its entry restores under the name the zip gave it.
          const rows = parsed.filter((m) => m && isBareFilename(m.filename));
          if (rows.length !== parsed.length) {
            logger.warn(`Photos manifest: ${parsed.length - rows.length} row(s) without a plain filename ignored`);
          }

          const zipPathCounts = new Map();
          for (const m of rows) {
            if (typeof m.zip_path !== 'string' || !m.zip_path) continue;
            zipPathCounts.set(m.zip_path, (zipPathCounts.get(m.zip_path) || 0) + 1);
          }
          for (const m of rows) {
            if (zipPathCounts.get(m.zip_path) === 1) manifestByZipPath.set(m.zip_path, m);
          }

          // photos.filename is not unique within an event: s3AutoImporter
          // takes path.basename(entry.key) and dedupes by path, so two
          // imported files in different subfolders both land as `IMG_1234.jpg`
          // with different `path` values. At restore both ZIP entries reduce
          // to the same basename, so whichever row won the key would hand the
          // other photo someone else's category. Contested names are dropped
          // rather than guessed.
          const contestedFilenames = new Set();
          for (const m of rows) {
            const held = manifestByFilename.get(m.filename);
            if (held && held !== m) {
              contestedFilenames.add(m.filename);
              continue;
            }
            manifestByFilename.set(m.filename, m);
          }
          for (const name of contestedFilenames) manifestByFilename.delete(name);
          if (contestedFilenames.size) {
            logger.warn(
              `Photos manifest: ${contestedFilenames.size} filename(s) claimed by more than one photo; `
              + 'those fall back to the directory for their category.'
            );
          }

          // Every canonical name, contested ones included — an alias must not
          // claim a name that a canonical row wanted and lost, either.
          const canonicalNames = new Set(rows.map((m) => m.filename));

          for (const m of rows) {
            // Also index by original_filename. When
            // general_use_original_filenames_for_downloads was on at archive
            // time, archiveService names each ZIP entry after the ORIGINAL
            // filename, while the manifest stays keyed by the internal
            // photos.filename — so a lookup by the extracted basename misses
            // every entry and the restore silently loses categories on exactly
            // those archives. Never overwrite a real filename key: that one is
            // authoritative if both happen to collide.
            // Index the name as the ZIP would have EMITTED it, not the raw
            // column: archiveService runs original names through
            // sanitizeForZipEntry() before writing the entry, so an original
            // with a slash or a control byte lands under a different name than
            // the manifest records. Index both, so either spelling resolves.
            //
            // Still not total for archives written before zip_path was
            // recorded: uniquifyZipNames() appends `_1` when two photos in
            // one event share an original name, and that suffix cannot be
            // reconstructed from the name columns. Those few fall through to
            // the directory. Newer archives match on zip_path first and never
            // reach this lookup for them.
            for (const alias of [m.original_filename, sanitizeForZipEntry(m.original_filename)]) {
              if (!alias) continue;
              // An alias colliding with someone else's canonical name is
              // genuinely undecidable, so it is dropped rather than resolved
              // either way. Which photo the ZIP emitted under that name
              // depends on whether original-filename archiving was on at
              // archive time, and the manifest does not record that: with it
              // ON the entry is the ALIAS owner's file, with it OFF it is the
              // canonical owner's. Preferring either one silently mislabels
              // the other half of the time.
              //
              // What the two-pass split buys is that this is now decided the
              // same way every run — the archive query has no ORDER BY, so
              // interleaving the passes previously made it a coin flip
              // between dropping the name and overwriting it.
              if (canonicalNames.has(alias)) {
                if (manifestByFilename.get(alias) !== m) ambiguousAliases.add(alias);
                continue;
              }
              if (manifestByFilename.has(alias)) {
                // Two rows want the same alias — e.g. `individual/IMG.jpg` and
                // `collages/IMG.jpg`, which archiveService treats as distinct
                // paths and does not suffix, but which collapse to one basename
                // here. Whichever won would give the other photo someone else's
                // category. Drop the alias so both fall through to the
                // directory instead: an unresolved category is recoverable, a
                // confidently wrong one is not.
                if (manifestByFilename.get(alias) !== m) ambiguousAliases.add(alias);
                continue;
              }
              manifestByFilename.set(alias, m);
            }
          }
        }
        for (const alias of ambiguousAliases) manifestByFilename.delete(alias);
        if (ambiguousAliases.size) {
          logger.warn(
            `Photos manifest: ${ambiguousAliases.size} original-filename alias(es) claimed by more than one `
            + 'photo; those fall back to the directory for their category.'
          );
        }
        logger.info(
          `Loaded photos manifest: ${manifestByFilename.size} name entries, ${manifestByZipPath.size} zip paths`
        );
      } catch (e) {
        if (e.code !== 'ENOENT') {
          logger.warn('Photos manifest present but unreadable; falling back to filenames', e.message);
        } else {
          logger.info('No photos manifest in archive (older archive); original_filename falls back to filename');
        }
      }
      // The filters' LUTs the archived edits name, put back where they were
      // collected meanwhile (checked by their hash; issue 2619).
      try {
        const lutsEntry = await zip.entry('photo_edit_luts.json');
        if (lutsEntry) {
          const luts = await require('../services/photoEditFilters').restoreLutRows(JSON.parse((await zip.entryData(lutsEntry)).toString('utf8')));
          if (luts.written) logger.info(`Restored ${luts.written} filter LUT(s) from the archive`);
          // Every look comes back, past the studio's LUT cap if need be: said
          // in the result and the log; new LUTs wait until it is under again.
          if (luts.over_cap) {
            lutCapExceeded = luts.over_cap;
            logger.warn('Archive restore took the filter LUTs past their cap; new LUTs are refused until some are deleted', luts.over_cap);
          }
        }
      } catch (e) {
        logger.warn('Filter LUTs in the archive unreadable; edits naming them fail to render until they are back', e.message);
      }

      // Get list of extracted files to update database
      const extractedPhotos = [];
      // A "Save as duplicate" copy's link (issue 2619), by the archive's ids:
      // the row each archived id became, and the copies to point at theirs.
      const idByArchivedId = new Map();
      // Extra categories per restored photo (issue 2742), by storage key,
      // written once the rows exist: [{ name, slug, global }].
      const extraCategoriesByPath = new Map();
      // A manifest entry's extra categories. Newer manifests name each by
      // slug and scope too (extra_categories), older ones by name only.
      const extraCategoriesOf = (entry) => {
        if (Array.isArray(entry?.extra_categories) && entry.extra_categories.length) {
          return entry.extra_categories
            .filter((c) => c && typeof c.name === 'string' && c.name)
            .map((c) => ({ name: c.name, slug: typeof c.slug === 'string' && c.slug ? c.slug : null, global: c.global === true, auto: c.auto === true }));
        }
        if (Array.isArray(entry?.extra_category_names)) {
          return entry.extra_category_names.filter((n) => typeof n === 'string' && n).map((name) => ({ name, slug: null, global: false, auto: false }));
        }
        return [];
      };
      // An existing category by the manifest's slug, in the scope it was
      // archived in: this event's own, or a global one. Two categories can
      // share a name; the slug tells them apart. Null without a match, and
      // the name path takes over.
      const categoryIdBySlug = async ({ slug, global }) => {
        if (!slug) return null;
        const query = db('photo_categories').where('slug', slug);
        // Global means both, as the primary's resolver reads it (codex
        // review): a non-global row without an event is no global category.
        if (global) query.whereNull('event_id').where('is_global', true);
        else query.where('event_id', archive.id);
        const row = await query.orderBy('id').first('id');
        return row ? row.id : null;
      };
      // Of those, the photos whose rows were already there.
      const existingPhotoPaths = new Set();
      const duplicateLinks = [];

      // Source paths already held by a row of the event: the column is unique
      // per event, and a re-scan may have brought the external original back
      // while the event was archived. Such a rebuilt row restores without it.
      const takenRelpaths = new Set(await db('photos').where('event_id', archive.id)
        .whereNotNull('external_relpath').pluck('external_relpath'));

      // Photo credits (#1561). A guest erased while the event was archived
      // had their name cleared from rows that no longer existed, so the
      // manifest still holds it; only a guest still on the event keeps theirs.
      // The uploading account (issue 743) comes back only while it exists:
      // the column is a foreign key on PostgreSQL.
      const liveAdminIds = new Set((await db('admin_users').pluck('id')).map(Number));
      const activeGuestIds = new Set((await db('gallery_guests')
        .where({ event_id: archive.id, is_deleted: formatBoolean(false) })
        .pluck('id')).map(Number));
      const creditFieldsOf = (entry) => {
        if (!entry) return {};
        const fields = {};
        if (entry.uploaded_by === 'admin' || entry.uploaded_by === 'guest') fields.uploaded_by = entry.uploaded_by;
        const source = ['guest', 'exif', 'manual', 'account'].includes(entry.credit_source) ? entry.credit_source : null;
        const guestId = Number(entry.uploader_guest_id);
        const guestKept = Number.isInteger(guestId) && activeGuestIds.has(guestId);
        if (source === 'guest' && !guestKept) return fields;
        // An admin's name on an erased guest's upload is about that guest,
        // and goes with them (photoCredit.clearGuestCredits). Kept `manual`.
        if (source === 'manual' && guestId > 0 && !guestKept) {
          return { ...fields, credit_source: 'manual', credit_name: null };
        }
        if (source) {
          fields.credit_source = source;
          fields.credit_name = typeof entry.credit_name === 'string' && entry.credit_name ? entry.credit_name : null;
        }
        // The guest's visibility snapshot; a manifest without one (or with
        // anything but true) restores as not shown to other guests.
        if (source === 'guest') {
          fields.credit_visible_to_guests = entry.credit_visible_to_guests === true
            || entry.credit_visible_to_guests === 1;
        }
        if (guestKept) fields.uploader_guest_id = guestId;
        return fields;
      };

      // Category name -> id, resolved once per name for the whole restore.
      const categoriesMap = new Map();

      // Find-or-create the category by name, among the ones this event can see.
      const resolveCategoryId = async (categoryName) => {
        if (!categoryName) return null;
        if (categoriesMap.has(categoryName)) return categoriesMap.get(categoryName);

        // Globals count as existing. A photo filed under the seeded "Ceremony"
        // has event_id NULL on its category row, so an event-only lookup misses
        // it and creates a second "Ceremony" — and since is_global defaults to
        // TRUE, that duplicate then shows up in every other event's category
        // list. Same visibility rule the photo routes use: own rows or global.
        // Two queries, not one with an OR: an event-scoped category and a
        // global one may share a name, and a single .first() would return
        // whichever the engine felt like — silently reassigning a photo to the
        // global row and losing event-local settings like allow_downloads.
        // The event's own row is the more specific answer, so it wins.
        //
        // The global arm requires event_id IS NULL, not just is_global. The
        // bug fixed here left legacy rows behind on upgraded instances —
        // event-owned AND is_global true, because the column defaults true —
        // and matching on the flag alone would let one event's leftover row be
        // adopted by another event's restore, tying photos to a category that
        // vanishes with someone else's gallery.
        // Two event-scoped categories CAN share a display name when their
        // slugs differ, and .first() would then pick one arbitrarily — both
        // manifest names collapse onto a single id and half the photos
        // inherit the wrong per-category settings (allow_downloads above all).
        // Resolving that properly needs a stable category identifier in the
        // manifest, which is a writer change and an archive-format bump, and
        // could not help any archive already written. So: surface it instead
        // of fixing it blind. If this never fires in real logs, the format
        // change is not worth making; if it does, this is the evidence for it.
        const ownRows = await db('photo_categories')
          .where({ event_id: archive.id, name: categoryName })
          .select('id');
        if (ownRows.length > 1) {
          logger.warn(
            `Photos manifest: category name "${categoryName}" matches ${ownRows.length} rows in event `
            + `${archive.id}; picking the lowest id. Photos from the other row(s) will inherit its settings.`
          );
        }

        const existingCategory =
          // Lowest id, not engine order — an arbitrary-but-stable choice beats
          // a nondeterministic one, so a re-run lands the same way.
          (ownRows.length
            ? await db('photo_categories')
              .where('id', Math.min(...ownRows.map((r) => r.id)))
              .first()
            : null)
          || await db('photo_categories')
            .where('name', categoryName)
            .whereNull('event_id')
            .where('is_global', formatBoolean(true))
            .first();

        if (existingCategory) {
          categoriesMap.set(categoryName, existingCategory.id);
        } else {
          const insertResult = await db('photo_categories').insert({
            event_id: archive.id,
            name: categoryName,
            slug: slugify(categoryName),
            // Explicit: the column defaults to true, and a restore inventing a
            // GLOBAL category would leak this event's naming into every other
            // gallery. Anything created here belongs to this event alone.
            is_global: formatBoolean(false),
            created_at: new Date()
          }).returning('id');

          categoriesMap.set(categoryName, insertResult[0]?.id || insertResult[0]);
        }

        return categoriesMap.get(categoryName);
      };

      // One entry at a time through tmp and back into storage. The archive
      // is the storage tree minus the event prefix, so the entry name is the
      // rest of the key and the file lands exactly where it was. Every
      // entry goes back, metadata files included, as the whole-tree extract
      // did. A failed put fails the restore: the event stays archived with
      // its zip intact, and a retry puts the same keys again.
      const stagingFile = path.join(tmpDir, 'entry');
      // Resolve every entry's destination BEFORE writing any of them. For an
      // archive without recorded zip paths the name lookup can send two
      // entries to one key: with original-name downloads on, one row's
      // original can equal another row's internal name, so `b.jpg` (really
      // row A's bytes) keeps its name while `c.jpg` resolves to row B's
      // internal `b.jpg`, and the second put would overwrite the first.
      // Such a group goes back under the names the zip gave it, which is
      // what every restore did before the rename, and the collision is
      // logged; nothing is lost, the rows just resolve as they used to.
      const planned = [];
      const keyCounts = new Map();
      for (const entry of entries) {
        if (entry.isDirectory) continue;
        const entryName = path.basename(entry.name);
        const dirPath = path.dirname(entry.name);
        // The manifest names every photo the event held, so an entry it claims
        // is a photo whatever its extension. The extension set only has to
        // carry pre-manifest archives, and it keeps the metadata files the
        // archive writer adds alongside the photos out of the photos table.
        // The recorded zip path is exact; the name lookup carries archives
        // written before it was recorded.
        const manifestEntry = manifestByZipPath.get(entry.name) || manifestByFilename.get(entryName);
        // With general_use_original_filenames_for_downloads on at archive
        // time the entry is named after the ORIGINAL filename, while the
        // photo row archiveEvent kept still names the internal file in its
        // path. The manifest row is the bridge: its filename is the internal
        // one, so the file goes back under that name and the retained row
        // resolves again. Restoring under the zip's name left that row
        // pointing at a deleted object and inserted a second row beside it.
        const filename = manifestEntry?.filename || entryName;
        const storageKey = path.posix.join(eventPrefix, dirPath, filename);
        keyCounts.set(storageKey, (keyCounts.get(storageKey) || 0) + 1);
        planned.push({ entry, entryName, dirPath, manifestEntry, filename, storageKey });
      }
      // A fallback name can itself be another entry's resolved key (an
      // untracked b.jpg beside a row whose original is b.jpg), so repeat
      // until every key is unique. Each pass moves at least one more entry
      // onto its zip name, and zip names are unique, so this terminates.
      for (;;) {
        let moved = 0;
        for (const item of planned) {
          if (keyCounts.get(item.storageKey) > 1 && item.filename !== item.entryName) {
            logger.warn(`Archive restore: ${item.storageKey} is the destination of more than one entry; restoring ${item.entry.name} under its own name`, { eventId: archive.id });
            item.filename = item.entryName;
            item.storageKey = path.posix.join(eventPrefix, item.dirPath, item.entryName);
            moved += 1;
          }
        }
        if (!moved) break;
        keyCounts.clear();
        for (const item of planned) keyCounts.set(item.storageKey, (keyCounts.get(item.storageKey) || 0) + 1);
      }

      for (const { entry, dirPath, manifestEntry, filename, storageKey } of planned) {
        await zip.extract(entry, stagingFile);
        await storage.putFromFile(storageKey, stagingFile);
        await fs.rm(stagingFile, { force: true });

        const extension = path.extname(filename).toLowerCase();
        if (!manifestEntry && !RESTORABLE_EXTENSIONS.has(extension)) continue;

        // The manifest is the only faithful source for the category, and
        // it is authoritative INCLUDING when it says "none". A manifest
        // entry with a null category_name means the photo was genuinely
        // uncategorized, so falling through to the directory would
        // contradict the very record being restored from.
        //
        // That matters because the directory is not a category. Archive
        // entry names are the storage key minus `events/active/{slug}`,
        // and that layout is `individual/{filename}` / `collages/...`, so
        // categories have never been directories there. Reading the first
        // path segment on a real archive therefore invents categories
        // literally named "individual" and "collages".
        //
        // So the fallback is confined to photos with NO manifest entry at
        // all: archives written before the manifest existed, where the
        // directory is the only signal left and inventing those two names
        // is still better than losing every category.
        // Check if photo already exists in database
        const existingPhoto = await db('photos')
          .where('event_id', archive.id)
          .where('filename', filename)
          .first();
        if (existingPhoto) {
          if (manifestEntry?.id != null) idByArchivedId.set(Number(manifestEntry.id), existingPhoto.id);
          // A restore that stopped after inserting the photos gets their
          // extra categories on the retry (issue 2742) — from categories that
          // exist only, never invented from a stale name (see below).
          const keptExtras = extraCategoriesOf(manifestEntry);
          if (existingPhoto.path && keptExtras.length) {
            extraCategoriesByPath.set(existingPhoto.path, keptExtras);
            existingPhotoPaths.add(existingPhoto.path);
          }
          continue;
        }

        // Resolved HERE, not above: resolveCategoryId find-or-CREATES,
        // and archiveEvent retains photo rows. Resolving before this
        // check meant restoring an archive whose rows still exist
        // created a category from the stale manifest name that nothing
        // then used, so renaming a category while its event was
        // archived left the old name behind as an empty duplicate.
        let categoryId = null;
        if (manifestEntry) {
          categoryId = await resolveCategoryId(manifestEntry.category_name);
        } else if (dirPath && dirPath !== '.') {
          categoryId = await resolveCategoryId(dirPath.split('/')[0]);
        }

        // Folder (issue 1786): rebuilt from the recorded path. A category name
        // that resolves to a folder (an archive written before folder_id
        // existed) lands in folder_id too, where that photo used to render.
        let folderId = null;
        if (manifestEntry?.folder_path) {
          const segments = String(manifestEntry.folder_path).split('/').filter(Boolean);
          // foldAtLimit: a restore never drops a photo over the folder cap.
          ({ folderId } = await folderTree.ensurePath(archive.id, segments, { canCreate: true, foldAtLimit: true }));
        }
        if (categoryId) {
          const resolved = await db('photo_categories').where('id', categoryId).first('is_folder');
          if (resolved && parseBooleanInput(resolved.is_folder, false)) {
            folderId = folderId || categoryId;
            categoryId = null;
          }
        }

        const isVideoEntry = manifestEntry?.media_type === 'video'
          || String(manifestEntry?.mime_type || '').startsWith('video/')
          || VIDEO_EXTENSIONS.has(extension);
        const newExtras = extraCategoriesOf(manifestEntry);
        if (newExtras.length) extraCategoriesByPath.set(storageKey, newExtras);
        extractedPhotos.push({
          event_id: archive.id,
          filename: filename,
          // Recover original_filename from the manifest if present;
          // legacy archives without a manifest lose nothing (filename
          // is what they had before).
          original_filename: manifestEntry?.original_filename || filename,
          // As migration 193 backfills it: COALESCE(original_filename,
          // filename). Left null, a restored watch-folder photo no
          // longer reads as camera-named, so two restored galleries
          // with an IMG_0001.JPG regenerated one shared thumbnail,
          // preview and hero (imageProcessor ownDerivativeName).
          source_filename: manifestEntry?.original_filename || filename,
          path: storageKey,
          thumbnail_path: null, // Will be regenerated by thumbnail service
          // Two values, 'individual' or 'collage', and the download zip
          // groups its folders by them. Restore used to write the file
          // extension here, which is neither, so every restored photo
          // filed itself under "Collages". An event restored by that
          // code and archived again carries the extension in its
          // manifest, so only the two real values are trusted. The
          // archive layout is `individual/` / `collages/`, so the
          // directory is a faithful fallback for the rest, manifest
          // or not. Zip entry names always use '/'.
          type: (manifestEntry?.type === 'individual' || manifestEntry?.type === 'collage')
            ? manifestEntry.type
            : (dirPath.split('/')[0] === 'collages' ? 'collage' : 'individual'),
          // Omitted entirely before, and the column defaults to 'image',
          // so restoring an event turned its videos into photos the
          // player would not play. Any video signal wins over a manifest
          // 'image': fileWatcher never sets media_type, so its videos sit
          // at the 'image' default with a video/* mime_type, and every
          // reader recognises them through the mime alone.
          media_type: isVideoEntry ? 'video' : 'image',
          // The readers' second signal, and the only one a watcher video
          // has. Legacy archives never carried it and still resolve
          // through the extension.
          mime_type: manifestEntry?.mime_type || null,
          // Uncompressed size from the central directory, which is what
          // was just written.
          size_bytes: entry.size,
          category_id: categoryId,
          folder_id: folderId,
          first_look: formatBoolean(parseBooleanInput(manifestEntry?.first_look, false)),
          // Restore order is not upload order; stamping the clock here
          // reshuffled the whole gallery. The manifest holds whatever
          // shape the row had, and on SQLite a `new Date()` written
          // through knex is epoch milliseconds, so normalise to ISO
          // rather than write the number back.
          uploaded_at: toIso(manifestEntry?.uploaded_at) || new Date().toISOString(),
          // Always written: the rows go in as multi-row inserts, which
          // on SQLite write a key another row lacks as NULL,
          // not the column default — and this column is NOT NULL.
          credit_visible_to_guests: false,
          ...creditFieldsOf(manifestEntry),
          // Always written for the same multi-row reason. A team upload that
          // was archived under review (issue 743) comes back hidden and under
          // review; the restore must not publish it.
          ...(['pending', 'rejected'].includes(manifestEntry?.moderation_status)
            ? { moderation_status: manifestEntry.moderation_status, visibility: 'hidden' }
            : { moderation_status: null, visibility: 'visible' }),
          uploaded_by_admin_id: liveAdminIds.has(Number(manifestEntry?.uploaded_by_admin_id))
            ? Number(manifestEntry.uploaded_by_admin_id) : null,
          // A video's frame pick (issue 2263); always written, as above.
          poster_offset_seconds: isVideoEntry && manifestEntry?.poster_offset_seconds != null
            && Number.isFinite(Number(manifestEntry.poster_offset_seconds)) && Number(manifestEntry.poster_offset_seconds) >= 0
            ? Number(manifestEntry.poster_offset_seconds) : null,
          // A managed replacement of an external photo (issue 2356): its source
          // path and the selection flag it was archived with, always written
          // as above. recomputeSelection() below settles the flag against the
          // event's current selection.
          ...restoredSourceFields(manifestEntry, takenRelpaths),
          // A photo edit, validated like a saved one: a new
          // revision nothing is applied for yet, so the background pass
          // renders it. Always written, as above.
          ...restoredEditFields(manifestEntry, isVideoEntry),
        });
        duplicateLinks.push({ path: storageKey, archivedId: manifestEntry?.id ?? null, of: manifestEntry?.duplicate_of_photo_id ?? null });
      }

      // The extra categories of the photos about to be inserted, created
      // BEFORE the rows go in (codex review): a restore that stops after the
      // insert finds them on its retry, where those rows count as kept and
      // only existing categories are linked.
      // One the manifest names by slug and still exists needs nothing.
      for (const [extraPath, extras] of extraCategoriesByPath) {
        if (existingPhotoPaths.has(extraPath)) continue;
        for (const extra of extras) if (!(await categoryIdBySlug(extra))) await resolveCategoryId(extra.name);
      }

      // Insert new photos if any
      if (extractedPhotos.length > 0) {
        await insertRestoredPhotos(extractedPhotos);
        // Each copy back on the photo it was made from, by its new id; a
        // copy whose photo did not come back stands alone.
        if (duplicateLinks.some((link) => link.of != null)) {
          const idByPath = new Map((await db('photos').where('event_id', archive.id).select('id', 'path'))
            .map((photo) => [photo.path, photo.id]));
          for (const link of duplicateLinks) {
            if (link.archivedId != null && idByPath.has(link.path)) idByArchivedId.set(Number(link.archivedId), idByPath.get(link.path));
          }
          // Oldest first, so a copy of a copy reads its original's name
          // after that one was given its own.
          const ordered = [...duplicateLinks].sort((a, b) => Number(a.archivedId ?? 0) - Number(b.archivedId ?? 0));
          for (const link of ordered) {
            const target = link.of != null ? idByArchivedId.get(Number(link.of)) : undefined;
            const id = idByPath.get(link.path);
            // With its original's camera name, as photoEditDuplicate gives
            // it: a capture-time sort breaks a tie on it (the archive does
            // not carry source_filename, and the restore sets it from the
            // copy's own name above).
            if (target && id && target !== id) {
              await db('photos').where({ id }).update({
                duplicate_of_photo_id: target,
                source_filename: db('photos as original').select('original.source_filename').where('original.id', target),
              });
            }
          }
        }
        // Restored edits are rendered by the background pass,
        // woken once the gallery is active again (it skips archived ones).
        restoredEdits = extractedPhotos.some((p) => p.edit_params);
        // A guest erased while this restore ran was not in the rows the
        // erasure cleared; now that they are in, clear them (#1561).
        const restoredGuestIds = [...new Set(extractedPhotos
          .map((p) => p.uploader_guest_id).filter((id) => id != null))];
        if (restoredGuestIds.length > 0) {
          const erased = await db('gallery_guests')
            .whereIn('id', restoredGuestIds)
            .where('is_deleted', formatBoolean(true))
            .pluck('id');
          if (erased.length > 0) await clearGuestCredits(erased);
        }
      }

      // Extra categories (issue 2742), resolved by slug where the manifest
      // has one, else by name like the primary one; one that now is a
      // folder, or repeats the primary, is skipped, and so is a link a
      // previous run of this restore already wrote. Outside the insert
      // above, so a retry after a failure here still adds them to the photos
      // that run inserted.
      if (extraCategoriesByPath.size) {
        const paths = [...extraCategoriesByPath.keys()];
        const restored = [];
        for (let i = 0; i < paths.length; i += 500) {
          restored.push(...await db('photos').where('event_id', archive.id)
            .whereIn('path', paths.slice(i, i + 500)).select('id', 'path', 'category_id'));
        }
        const linked = new Set();
        const hasExtras = new Set();
        for (let i = 0; i < restored.length; i += 500) {
          (await db('photo_extra_categories').whereIn('photo_id', restored.slice(i, i + 500).map((p) => p.id))
            .select('photo_id', 'category_id')).forEach((r) => {
            linked.add(`${r.photo_id}:${r.category_id}`);
            hasExtras.add(Number(r.photo_id));
          });
        }
        // An existing row's category by name, without creating one: archiving
        // keeps a photo's rows (and its extras), so a name that no longer
        // exists is stale, as for the primary category above.
        const existingCategoryId = async (name) => {
          const own = await db('photo_categories').where({ event_id: archive.id, name }).orderBy('id').first('id');
          if (own) return own.id;
          const shared = await db('photo_categories').whereNull('event_id').where({ name }).orderBy('id').first('id');
          return shared ? shared.id : null;
        };
        const links = [];
        // A photo with extras but no primary takes the first as its primary
        // (codex review): every photo with a category has one, as the admin
        // routes keep it.
        const primaries = [];
        for (const photo of restored) {
          const kept = existingPhotoPaths.has(photo.path);
          // A kept row that still has its extras needs nothing.
          if (kept && hasExtras.has(Number(photo.id))) continue;
          let primary = photo.category_id == null ? null : Number(photo.category_id);
          const seen = new Set(primary == null ? [] : [primary]);
          for (const extra of extraCategoriesByPath.get(photo.path) || []) {
            // By slug in its scope first, then by name (older manifests).
            const categoryId = (await categoryIdBySlug(extra))
              || (kept ? await existingCategoryId(extra.name) : await resolveCategoryId(extra.name));
            if (!categoryId || seen.has(Number(categoryId)) || linked.has(`${photo.id}:${categoryId}`)) continue;
            const row = await db('photo_categories').where('id', categoryId).first('is_folder');
            if (!row || parseBooleanInput(row.is_folder, false)) continue;
            seen.add(Number(categoryId));
            if (primary == null) {
              primary = Number(categoryId);
              primaries.push({ id: photo.id, categoryId: primary, auto: extra.auto });
              continue;
            }
            // Automatic ones stay automatic (codex review), so the face
            // categories' undo still finds them.
            links.push({ photo_id: photo.id, category_id: categoryId, event_id: archive.id, auto_assigned: extra.auto === true });
          }
        }
        // Small batches: SQLite caps a multi-row insert's compound SELECT
        // at 500 terms.
        await db.transaction(async (trx) => {
          for (const { id, categoryId, auto } of primaries) {
            await trx('photos').where({ id }).whereNull('category_id')
              .update({ category_id: categoryId, ...(auto ? { auto_categorized: true } : {}) });
          }
          for (let i = 0; i < links.length; i += 100) await trx('photo_extra_categories').insert(links.slice(i, i + 100));
        });
      }
    } catch (extractError) {
      logger.error('Archive extraction error:', extractError);
      // The full error is in the log line above; the message can carry a
      // storage key or a backend's own text, neither of which belongs in the
      // response.
      return res.status(500).json({ error: 'Failed to extract archive' });
    } finally {
      if (zip) await zip.close().catch(() => {});
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
    
    // Update event status
    const thirtyDaysFromNow = new Date();
    thirtyDaysFromNow.setDate(thirtyDaysFromNow.getDate() + 30);
    
    // The zip stays (issue 2012): the gallery's fallback until it has a newer
    // archive. Each archive run writes a key of its own, so archiving again no
    // longer overwrites it; recorded with the update that drops its path, it
    // goes once the next archive is published, or with the gallery.
    await db.transaction(async (trx) => {
      await trx('events')
        .where('id', req.params.id)
        .update({
          is_archived: formatBoolean(false),
          is_active: formatBoolean(true),
          archive_path: null,
          // Cleared with the path it measures — a restored event has no zip, and
          // a stale size would be re-shown verbatim if it is archived again
          // before the new archive finishes writing.
          archive_size: null,
          archived_at: null,
          expires_at: thirtyDaysFromNow.toISOString() // Reset expiration - works on both DBs
        });
      await recordSupersededArchive(lease, archive.archive_path, trx);
    });
    if (restoredEdits) require('../services/photoEdits').requestPass();

    // Rebuilt rows carry the source path they were archived with, and the
    // selection may have changed since (issue 2356). The gallery is restored
    // by now; a failure leaves the archived flags, which is logged.
    try {
      await require('../services/externalSelection').recomputeSelection(archive.id);
    } catch (err) {
      logger.warn('Archive restore: recomputing the curated selection failed', { eventId: archive.id, error: err.message });
    }

    // Browser-playable copies (issue 1430): archiving dropped them and reset
    // the rows (archiveService). With the setting on, the restored videos are
    // queued again here; off, they wait for the next switch-on backfill.
    // Metadata stripping (issue 2102) queues them on its own while it is on.
    const videoRendition = require('../services/videoRenditionService');
    if (await videoRendition.isEnabled()) {
      await videoRendition.backfillPending({ eventId: archive.id });
    } else {
      await videoRendition.queueForMetadataStrip({ eventId: archive.id });
    }

    // Log activity
    await db('activity_logs').insert({
      activity_type: 'archive_restored',
      actor_type: 'admin',
      actor_id: req.admin.id,
      actor_name: req.admin.username,
      event_id: archive.id,
      metadata: JSON.stringify({ event_name: archive.event_name, ...(lutCapExceeded ? { lut_cap_exceeded: lutCapExceeded } : {}) })
    });

    res.json({ message: 'Archive restored successfully', ...(lutCapExceeded ? { lut_cap_exceeded: lutCapExceeded } : {}) });
  } catch (error) {
    logger.error('Archive restore error:', error);
    res.status(500).json({ error: 'Failed to restore archive' });
  } finally {
    if (lease) await lease.release();
  }
});

// Download archive
router.get('/:id/download', adminAuth, requirePermission('archives.download'), requireEventOwnership, async (req, res) => {
  try {
    const archive = await db('events')
      .where('id', req.params.id)
      .where('is_archived', formatBoolean(true))
      .first();

    if (!archive) {
      return res.status(404).json({ error: 'Archive not found' });
    }

    if (!archive.archive_path) {
      return res.status(404).json({ error: 'Archive file not found' });
    }

    // The zip is in the storage backend, not necessarily on local disk.
    const storage = getStorage();
    const stats = await storage.stat(archive.archive_path);
    if (!stats) {
      return res.status(404).json({ error: 'Archive file not found in storage' });
    }

    // Open the body BEFORE the zip headers go on: on S3 `get` awaits the
    // GetObject call and can reject after `stat` succeeded (the object was
    // deleted in between, or a transient). With the headers already set, the
    // route's catch would answer a JSON error under application/zip and a
    // stale Content-Length, so the browser saves a broken "slug.zip".
    const body = await storage.get(archive.archive_path);

    // Set headers for download
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Length', stats.size);
    res.setHeader('Content-Disposition', `attachment; filename="${archive.slug}.zip"`);

    // Stream the file. The helper owns the error path: a local read stream
    // opens lazily and an S3 body can drop mid-transfer, and either error
    // with no listener would take the process down.
    pipeStreamToResponse(body, res, { context: 'archive' });

    // Log download
    await db('activity_logs').insert({
      activity_type: 'archive_downloaded',
      actor_type: 'admin',
      actor_id: req.admin.id,
      actor_name: req.admin.username,
      event_id: archive.id,
      metadata: JSON.stringify({ event_name: archive.event_name })
    });
  } catch (error) {
    // Removed since the stat (issue 2129): the failed stat's 404.
    if (answerVanished(res, error, 'Archive file not found in storage')) return;
    logger.error('Archive download error:', error);
    res.status(500).json({ error: 'Failed to download archive' });
  }
});

// Delete archive permanently
router.delete('/:id', adminAuth, requirePermission('archives.delete'), requireEventOwner, async (req, res) => {
  try {
    const archive = await db('events')
      .where('id', req.params.id)
      .where('is_archived', formatBoolean(true))
      .first();

    if (!archive) {
      return res.status(404).json({ error: 'Archive not found' });
    }
    if (await isArchiveRunning(archive.id)) {
      return res.status(409).json({ error: 'This gallery is being archived right now', code: 'ARCHIVE_IN_PROGRESS' });
    }
    // Open bank-transfer orders still need this gallery (invoiceCheckout).
    try { await require('../modules/photoSales/invoiceCheckout').assertNoOpenOrders(archive.id); }
    catch (error) { if (error.code === 'PHOTO_ORDERS_OPEN') return res.status(409).json({ error: error.message, code: error.code }); throw error; }

    // Delete archive file if exists. Through the storage backend: on an S3
    // deployment the local path never had it, so the zip outlived the event.
    // Not caught: delete() already treats a missing object as done, so an
    // error here is the backend refusing, and dropping the event row anyway
    // would leave the zip in the bucket with nothing left to retry from.
    if (archive.archive_path) {
      await getStorage().delete(archive.archive_path);
    }
    // Zips earlier restores brought back (issue 2012), best effort, the one
    // a restore before per-run keys left at the shared key too.
    const restoredFrom = [...await supersededArchives(archive.id).catch(() => []),
      ...await legacyArchiveKeys(archive).catch(() => [])];
    for (const key of restoredFrom) {
      if (key !== archive.archive_path) await getStorage().delete(key).catch(() => {});
    }

    // Delete thumbnails for this event
    const photos = await db('photos').where('event_id', req.params.id).select('thumbnail_path');
    const storagePath = getStoragePath();
    
    for (const photo of photos) {
      if (photo.thumbnail_path) {
        try {
          const thumbPath = path.join(storagePath, photo.thumbnail_path.replace(/^\//, ''));
          await fs.unlink(thumbPath);
        } catch (error) {
          // Ignore errors - thumbnail might already be deleted
        }
      }
    }

    // The child rows, explicitly, then the event. This used to delete the
    // event row alone and rely on the FK cascade, which failed on PostgreSQL
    // (see deleteEventRows). The same rows as deleteEventCascade; not that
    // function, because it sweeps and audits as an event delete, and this is
    // an archive delete. Removes bell dismissals and only an archive claim
    // nobody holds.
    await db.transaction(async (trx) => {
      await deleteEventRows(trx, archive.id, {
        notificationDismissals: true,
        staleArchiveClaimOnly: true,
        history: { actor: req.admin.id, source: 'archive.delete' },
      });
    });

    // Log activity
    await db('activity_logs').insert({
      activity_type: 'archive_deleted',
      actor_type: 'admin',
      actor_id: req.admin.id,
      actor_name: req.admin.username,
      metadata: JSON.stringify({ 
        event_name: archive.event_name,
        archived_date: archive.archived_at 
      })
    });

    res.json({ message: 'Archive deleted permanently' });
  } catch (error) {
    logger.error('Archive delete error:', error);
    res.status(500).json({ error: 'Failed to delete archive' });
  }
});

module.exports = router;
