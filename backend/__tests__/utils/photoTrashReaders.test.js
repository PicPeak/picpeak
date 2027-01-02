/**
 * The photo trash (issue 1733, migration 294) is a flag on the photo row, so
 * every query that shows, counts or hands out photos has to leave flagged
 * rows out. Such code opens the table through utils/photoVisibility.js
 * (livePhotos, joinLivePhotos, leftJoinLivePhotos). What is left, a bare
 * reference to the `photos` table, sees trashed rows too, and is only right
 * where that is the point.
 *
 * This test counts those bare references per file and compares them with
 * the list below. A new one fails it: open the table with livePhotos(), or,
 * if the code really must see trashed photos, raise the file's number and
 * say why in its line.
 */
const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '../../src');

// file: [bare references, why they see trashed rows too]
const ALL_ROWS = {
  'routes/adminArchives.js': [9, 'restoring an archive matches files to rows and inserts them, and reads the source paths every row holds (unique per event, trashed rows included), then the ids of the rows it inserted by their path, to put a "Save as duplicate" copy back on its photo, by id, with that photo\'s camera name (issue 2619), and to give them back their extra categories, the first as the primary where a row has none (issue 2742); deleting one removes every thumbnail (the rows go through deleteEventRows in adminEvents/helpers.js)'],
  'routes/adminCategories.js': [4, 'folder/category restructuring keeps trashed photos consistent for a restore'],
  'routes/adminDashboard.js': [1, 'storage: trashed photos still take space'],
  'routes/adminEvents/crud.js': [1, 'storage: the gallery size counts trashed photos'],
  'routes/adminEvents/helpers.js': [5, 'gallery deletion locks, then removes, every row and file, trashed ones included'],
  'routes/adminFolders.js': [2, 'folder structure is applied to trashed photos too, so a restore lands in the right folder'],
  'routes/adminGuests.js': [1, 'per-guest download history is an audit trail and keeps the file names of trashed photos'],
  'routes/adminImageSecurity.js': [1, 'access log listing is an audit trail and keeps the entries of trashed photos'],
  'routes/adminPhotoDimensions.js': [27, 'repair backfills (dimensions, capture date and camera clock, a video\'s recording clock, EXIF, orientation including videos, credits, tile placeholders) and their progress counts run over every row'],
  'routes/adminPhotos.js': [3, 'filename counter for new uploads; filenames of the photos a restore request names; the automatic-category marker of the photos a bulk category change selected through livePhotos and changed (issue 2742)'],
  'routes/adminSettings.js': [2, 'storage statistics'],
  'routes/adminSystem.js': [1, 'storage statistics'],
  'routes/v1/events.js': [1, 'insert of a new photo'],
  'services/archiveService.js': [7, 'runs after purgeEventTrash; the rows must match the files that go into the zip, and every derived copy is reset, the edited render (and the applied revision\'s) included'],
  'services/downloadJobService.js': [3, 'the edit revisions of photos a live query resolved for a job, which of them a failed crop withholds, and whether a photo a ready job left out has an edit (issue 2619)'],
  'services/backgroundProcessor.js': [3, 'state of a processing run already in flight; the gallery of the photo it just processed (photo sales preview)'],
  'modules/photoSales/fulfilment.js': [1, 'the filename snapshot a sold line item keeps of the photos it grants, by id (migration 425)'],
  'modules/photoSales/salesRenditions.js': [3, 'bookkeeping of a photo\'s own persisted sales preview by id (read, replace, record)'],
  'services/backupManifest.js': [1, 'backup manifest counts every row it carries'],
  'services/databaseBackup.js': [1, 'restore-time reset of every row'],
  'services/eventRenameService.js': [2, 'renaming a gallery renames the files of trashed photos too'],
  'services/externalImportService.js': [21, 'which files already belong to a photo; the refreshed row of an edited photo, whose thumbnail is cut through its edit (issue 2619); state of the import in flight; queues the rows it just imported for tagging; refreshes a row whose file changed by id (and records the mtime of one imported before it was; a video\'s ladder state and web copy read before and under the row lock, its poster and note fenced on the new version, and its own poster dropped when another won), and keeps a derivative any other row (trashed included) still points at'],
  'services/externalPhotoDedupe.js': [8, 'dedupe decides which row owns a file and deletes the others outright, their streaming ladders included'],
  'services/externalSelection.js': [4, 'marks every photo of the source in or out of the selection, a trashed one too, so it is right when restored; a photo editor copy follows its original, trashed or not (issue 2619)'],
  'services/externalRelpathFold.js': [5, 'data backfill run by a migration'],
  'services/faceAutoCategories.js': [5, 'derived categorisation kept consistent for a restore; a person-categorised photo re-read under the guard before an automatic extra category is added to it (issue 2742); the scan result re-checked before stale automatic extras are dropped (issue 2742)'],
  'services/faceFocalPoint.js': [1, 'the size of a photo whose faces a scan or a rebuild in flight just read'],
  'services/faceProcessor.js': [4, 'guard of a scan claim in flight, queueing (the queue skips trashed rows), purge of face data'],
  'services/faceQueue.js': [2, 'state of a claimed scan and the stuck-scan janitor; the claim itself is live only'],
  'services/feedbackIntegrity.js': [2, 'migration 309 and the portable restore: the rating dedupe recomputes the average of a photo it removed a duplicate from, and the comment_count backfill recounts every row, trashed or not'],
  'services/feedbackService.js': [8, 'row locks (shared colour label, every recount) and per-photo counters by id, after the route checked the photo; recounts keep trashed rows consistent; the applied edit a drawing is recorded with and shown on (issue 2619), by id of a photo the route checked'],
  'services/fileWatcher.js': [10, 'which file already belongs to a photo; insert; unlink removes the row whatever its state; start-up repair gives every row on a shared thumbnail, preview or hero its own, trashed rows included, and only marks itself done once no row of any state shares one'],
  'services/focalPointBackfill.js': [2, 'marks a row it walked from a live-photo query by id; waits while the upload pipeline has rows in flight'],
  'services/folderRequestService.js': [4, 'settling a folder request moves trashed photos with the rest'],
  'services/folderTreeService.js': [1, 'deleting a folder moves every photo in it to the parent'],
  'services/imageProcessor.js': [13,'derivative of a photo in flight; the row behind a delivered copy of an edited photo (issue 2619); whether another row shares a hero file; the size of a row handed in without it; whether a fresh tier still matches the row; whether a photo is stored under its camera name; the picked poster frame of a video in flight; the poster a frame pick replaces, and whether another row (trashed included) still names it; the focal point of a row handed in without it; whether a row in flight still has the focal point its render read; the thumbnail a redetect that changes nothing keeps'],
  'services/mediaAttemptService.js': [11, 'attempts in flight and their recovery, restore-time reset of every row; the claim itself is live only'],
  'services/photoCap.js': [3, 'inserts of new photos'],
  'services/photoCredit.js': [8, 'guest erasure and merge treat trashed photos like any other'],
  'services/photoEditDelivery.js': [2, 'the current revision, size and watermark copy of a photo a route found live, for its delivered row, and whether its applied edit is what guests get, for the zoom check (issue 2619)'],
  'services/photoEditDuplicate.js': [3, 'the names shown in the gallery, trashed photos included, so a copy is not named like one that may come back; the original\'s credit read again by id after the copy\'s insert, and the copy updated by its id (issue 2619)'],
  'services/photoEditPass.js': [10, 'the edit pass, on rows its own live-photo query found, by id: whether another row names a staged rendition before it is dropped, a watermark copy another row (trashed or not) may still name, the row it applies and re-reads, a reset, the apply fenced on its revision, a failed apply recorded on its revision, and that failure cleared once a lost render is made again, by id and revision (issue 2619)'],
  'services/photoEditRender.js': [11, 'the render of a photo a route or the pass found live, by id: recorded and fenced on its revision, whether a superseded render is still the applied one (or becomes it), the row re-read when a guest request raced the apply, its failed revision, cleared once a render of that revision is made, an applied render found lost, cleared on its revision in both columns, and, when a request made a lost one again, its applied revision and gallery (issue 2619)'],
  'services/photoEditRows.js': [3, 'the edit of a photo a route or the pass found live, by id: its edit columns, the applied revision\'s columns for a rendition view, and whether a failing geometry edit withholds it from guests (issue 2619)'],
  'services/photoEditFilters.js': [1, 'the clean-up of unused filter LUTs: a LUT a trashed photo\'s edit names stays, since the photo can come back (issue 2619, review of PR 2697)'],
  'services/photoEdits.js': [3, 'the save of an edit to a photo a route found live, by id: the row re-read inside the save to merge a batch\'s parts onto it, the write, and its new revision read back (issue 2619)'],
  'services/photoExtraCategories.js': [4, 'writes the category of photos by id: the bulk routes select them through livePhotos; a category delete passes the trashed photos that still hold it, and re-enabling several categories repairs every photo, so a restored one comes back with a primary category (issue 2742)'],
  'services/photoProcessor.js': [6, 'filename counters, inserts (one in a transaction with its extra categories via photoRow.insertPhotoRow, issue 2742) and the run in flight; a failed upload keeps any file a row still names, trashed or not'],
  'services/photoReplacementService.js': [7, 'writes to the replacement target found live just before; a preview or hero a trashed photo shares is kept too; a lost commit acknowledgement is detected on the row itself; the edit files the live target names just before the swap (issue 2619)'],
  'services/photoRow.js': [1, 'shared insert helper used by photoProcessor and s3AutoImporter'],
  'services/picpeakImportService.js': [1, 'portable import: the flag travels with the row'],
  'services/portableImportMaintenance.js': [1, 'portable import: re-queues every imported row'],
  'services/publicUploadQuota.js': [2, 'guest upload quota is storage; the pending-hold reconcile names the flag on its next line'],
  'services/renditionRefresh.js': [5, 'marks a refreshed row by id; a superseded rendition another row (trashed or not) still uses is kept; waits while the upload pipeline has rows in flight; a restored rendition sets back every row naming it, trashed ones included'],
  'services/restoreService.js': [1, 'backup restore: re-queues every restored row'],
  'services/restoreRecovery.js': [2, 'after a restore, which file in the gallery folders already belongs to a photo, as the watcher asks it: a trashed photo\'s file stays'],
  'services/s3AutoImporter.js': [1, 'which object already belongs to a photo'],
  'services/tagProcessor.js': [3, 'guard of a tagging claim in flight; queues every photo of a gallery (the queue skips trashed rows); reset by id when the tags are dropped'],
  'services/tagQueue.js': [2, 'state of a claimed scan and the stuck-scan janitor; the claim itself is live only'],
  'services/tagSettings.js': [1, 'queues the rows an upload just finished (the queue skips trashed rows)'],
  'services/userManagementService.js': [2, 'deleting an admin clears their id on every photo'],
  'services/videoHlsQueue.js': [1, 'state of a ladder in flight'],
  'services/videoHlsService.js': [2, 'queues every video (the queue skips trashed rows); ladder in flight'],
  'services/videoRenditionQueue.js': [1, 'state of a rendition in flight'],
  'services/videoRenditionService.js': [2, 'queues every video (the queue skips trashed rows); rendition in flight'],
  'services/watermarkGeneratorService.js': [10, 'watermarks are made, renewed and cleared for trashed photos too: a restore must not serve one from old settings'],
  'routes/adminThumbnails.js': [4, 'thumbnail and preview regeneration covers trashed photos too: a restore must not bring back stale renditions; a superseded thumbnail or preview another row still uses (trashed or not) is kept'],
};

// Tables that name a photo by id keep their rows while the photo is in the
// trash, so a query on them alone still shows or counts a trashed photo's
// feedback, marks, faces, grants or transfer entries. References per file,
// reviewed as of this list: a reader either works on ids that came from a
// live-photo query, joins the live photos, or uses wherePhotoLive(). A new
// reference changes a number here; check it the same way before raising it.
const CHILD_TABLES = /\(\s*['"`](?:photo_feedback|photo_admin_marks|transfer_files|photo_faces|event_download_grants)(?: as \w+)?['"`]/g;
const CHILD_REFERENCES = {
  'routes/adminEvents/faces.js': 2, 'routes/adminEvents/helpers.js': 3,
  'routes/adminFeedback.js': 7, 'routes/adminGuests.js': 4, 'routes/adminPhotos.js': 1,
  'routes/galleryFeedback.js': 4, 'services/downloadQuota.js': 10, 'services/externalPhotoDedupe.js': 4,
  'services/faceAutoCategories.js': 1, 'services/faceClustering.js': 8, 'services/faceSearch.js': 1, 'services/faceFocalPoint.js': 1, 'services/facePeopleService.js': 3,
  'services/faceProcessor.js': 7, 'services/favoriteLists.js': 4, 'services/feedbackIntegrity.js': 8,
  'services/feedbackService.js': 34, 'services/fileWatcher.js': 1,
  'services/galleryPhotoQuery.js': 1, 'services/galleryQueryService.js': 6,
  'services/marksDigestService.js': 1,
  'services/photoAdminMarksService.js': 8, 'services/photoHighlights.js': 1, 'services/photoTrash.js': 1, 'services/picpeakImportService.js': 2,
  'services/selectionSubmissions.js': 2, 'services/transferCleanupService.js': 1, 'services/transferService.js': 12,
  'utils/anonymousFeedbackIdentity.js': 3, 'utils/photoFilterBuilder.js': 6,
};

const TABLE_CALL = /(?<![\w.])(\w+)\(\s*['"`]photos(?: as \w+)?['"`]\s*[,)]/g;
const JOIN = /\.(?:join|leftJoin|innerJoin|rightJoin|from|fromRaw|table)\(\s*['"`]photos(?: as \w+)?['"`]/g;
const RAW_SQL = /\b(?:from|join|into)\s+"?photos\b|\bupdate\s+"?photos"?\s+set\b/gi;
// Schema and upload-field helpers that take the table or field name.
const NOT_A_QUERY = new Set(['hasTable', 'hasColumn', 'hasColumnCached', 'createTable', 'alterTable', 'inTable',
  'array', 'columnInfo', 'dropTableIfExists']);

function bareReferences(source) {
  let count = 0;
  for (const line of source.split('\n')) {
    if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue;
    // A raw statement that names the flag itself is filtered by hand.
    if (line.includes('deleted_at')) continue;
    for (const match of line.matchAll(TABLE_CALL)) if (!NOT_A_QUERY.has(match[1])) count += 1;
    count += [...line.matchAll(JOIN)].length;
    count += [...line.matchAll(RAW_SQL)].length;
  }
  return count;
}

function sourceFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sourceFiles(full);
    return entry.name.endsWith('.js') ? [full] : [];
  });
}

describe('readers of the photos table and the photo trash', () => {
  const found = {};
  for (const file of sourceFiles(SRC)) {
    const rel = path.relative(SRC, file).split(path.sep).join('/');
    // The helpers themselves, and the trash, which is the code that works on flagged rows.
    if (rel === 'utils/photoVisibility.js' || rel === 'services/photoTrash.js') continue;
    const count = bareReferences(fs.readFileSync(file, 'utf8'));
    if (count > 0) found[rel] = count;
  }

  it('finds the references at all', () => {
    expect(Object.keys(found).length).toBeGreaterThan(20);
    expect(bareReferences('await db(\'photos\').where({ id })')).toBe(1);
    expect(bareReferences('  .leftJoin(\'photos as p\', \'p.id\', \'x.photo_id\')')).toBe(1);
    expect(bareReferences('db.raw(`select count(*) from photos where x`)')).toBe(1);
    expect(bareReferences('await livePhotos(db).where({ id })')).toBe(0);
    expect(bareReferences('await knex.schema.hasColumn(\'photos\', \'width\')')).toBe(0);
  });

  it('every bare reference to the photos table is on the reviewed list', () => {
    const listed = Object.fromEntries(Object.entries(ALL_ROWS).filter(([, [count]]) => count > 0).map(([file, [count]]) => [file, count]));
    expect(found).toEqual(listed);
  });

  it('every reference to a table that names photos by id was reviewed', () => {
    const children = {};
    for (const file of sourceFiles(SRC)) {
      const count = [...fs.readFileSync(file, 'utf8').matchAll(CHILD_TABLES)].length;
      if (count > 0) children[path.relative(SRC, file).split(path.sep).join('/')] = count;
    }
    expect(children).toEqual(CHILD_REFERENCES);
  });

  it('every entry says why', () => {
    for (const [file, [, reason]] of Object.entries(ALL_ROWS)) {
      expect(`${file}: ${reason || ''}`).toMatch(/: .{10,}/);
    }
  });
});
