/**
 * The full-size render of a photo's edit (issue 2619): drawing it from the
 * original and the parameters, recording it on the row, and handing it out
 * (ensureEditedSource), rendered again whenever it is missing. Also the
 * unedited preview the editor works on. Part of photoEdits.js, which says
 * how the pieces fit and re-exports what other modules call.
 */

const crypto = require('crypto');
const pLimit = require('p-limit');
const { db } = require('../database/db');
const { getStorage } = require('./storage');
const editState = require('./photoEditState');
const { DELIVERY_KEY } = require('./photoResolver');
const {
  EDIT_COLUMNS, APPLIED_COLUMNS, maxPixels, retouchBudgetBytes, jpegQuality, concurrency, appliedView, withEditColumns, sourceTag, paramsOf, isRenderKeyOf, dropRender,
} = require('./photoEditRows');

// The unedited preview a face scan of an edited photo reads; the editor asks
// for its own sizes (photoEditMath LIMITS.baseSizes).
const BASE_LONG_EDGE = 1920;

// Times a render is tried for one request while the row changes under it
// (a save, a replaced source).
const RENDER_ATTEMPTS = 3;

// A sensor with more than this many times the pixel limit is developed at half size.
const HALF_SIZE_OVER = 1.5;

// JPEG quality of the unedited preview the editor works on.
const BASE_JPEG_QUALITY = 90;

/**
 * Open the photo's original as something sharp can read (a RAW's embedded
 * preview, a decoded HEIC) and hand its local path to `fn`; with `raw`, the
 * file itself (for the RAW develop).
 */
async function withOriginal(photo, fn, { raw = false } = {}) {
  const { resolvePhotoStorageKey, resolvePhotoFilePath } = require('./photoResolver');
  const { withLocalCopy, withProcessableImage } = require('./imageProcessor');
  const event = await db('events').where({ id: photo.event_id }).first();
  if (!event) throw new Error(`Event ${photo.event_id} of photo ${photo.id} not found`);
  const original = { ...photo };
  delete original[DELIVERY_KEY];
  const key = resolvePhotoStorageKey(event, original);
  const open = async (localPath, sourceName) => {
    if (raw) return fn(localPath, sourceName);
    const proc = await withProcessableImage(localPath, sourceName);
    try {
      return await fn(proc.path);
    } finally {
      await proc.cleanup();
    }
  };
  if (key) return withLocalCopy(key, (localPath) => open(localPath, key));
  return open(resolvePhotoFilePath(event, original), original.external_relpath || original.filename);
}

/** Interleaved 8-bit RGB from a raw decode of 1-4 channels. */
function toRgb(data, info) {
  if (info.channels === 3) return data;
  const pixels = info.width * info.height;
  const rgb = Buffer.alloc(pixels * 3);
  for (let i = 0; i < pixels; i++) {
    const s = i * info.channels;
    const grey = info.channels < 3;
    rgb[i * 3] = data[s];
    rgb[i * 3 + 1] = grey ? data[s] : data[s + 1];
    rgb[i * 3 + 2] = grey ? data[s] : data[s + 2];
  }
  return rgb;
}

/** photoEditMath.renderEdit on a worker thread; `src` is handed over, not copied. */
function renderInWorker(src, width, height, channels, params, options) {
  const { Worker } = require('worker_threads');
  return new Promise((resolve, reject) => {
    const worker = new Worker(require('path').join(__dirname, 'photoEditWorker.js'), {
      workerData: {
        buffer: src.buffer, byteOffset: src.byteOffset, length: src.length, bits: src.BYTES_PER_ELEMENT * 8,
        width, height, channels, params, options,
      },
      transferList: [src.buffer],
    });
    worker.once('message', (out) => resolve({
      width: out.width, height: out.height, data: Buffer.from(out.buffer, out.byteOffset, out.length),
    }));
    worker.once('error', reject);
    worker.once('exit', (code) => { if (code !== 0) reject(new Error(`The edit render stopped (${code})`)); });
  });
}

/**
 * The full-size edited JPEG of a photo.
 *
 * A camera RAW, where LibRaw's dcraw_emu is installed, is developed from its
 * sensor data (rawDevelop: 16-bit linear, as-shot white balance, highlights
 * rebuilt), half-size when the sensor is far larger than the render may be;
 * the edit then runs on the linear data with the RAW look. Anything else, and
 * a RAW without dcraw_emu, is decoded upright by sharp (a RAW through its
 * embedded preview), scaled down on decode when it is larger than
 * PHOTO_EDIT_MAX_PIXELS.
 *
 * The pixel pass runs on a worker thread and streams over the output twice
 * instead of keeping a full-size intermediate. Memory: the decoded source (3
 * bytes a pixel, 6 for a RAW develop) and the 3-byte output, plus four Int16
 * planes of the output (8 bytes a pixel) while detail, shadows/highlights or
 * whites/blacks are in the edit: about 11 bytes an output pixel beyond the
 * source. A spot's retouch takes its own workspace first, at most
 * PHOTO_EDIT_RETOUCH_MAX_MB (refused with RETOUCH_TOO_LARGE past it). Metadata: an allowlist of the source's (camera, exposure, date,
 * author, copyright, caption; imageProcessor.withAllowedMetadata), for a RAW
 * from its container. A filter's LUT is read by the hash the edit names.
 */
async function renderEditedJpeg(photo, params, { interactive = false } = {}) {
  const sharp = require('./isolatedSharp');
  const rawDevelop = require('./rawDevelop');
  const imageProcessor = require('./imageProcessor');
  const limit = maxPixels();
  // The filter's LUT, by the hash the edit names (throws when it is missing).
  const lut = await require('./photoEditFilters').lutForParams(params);
  const encode = async (out) => sharp(out.data, { raw: { width: out.width, height: out.height, channels: 3 }, interactive })
    .jpeg({ quality: jpegQuality(), chromaSubsampling: '4:4:4' }).toBuffer();
  const decoded = async (sourcePath, metadataSource) => {
    const metadata = await sharp(sourcePath, { failOn: 'none', interactive }).metadata();
    const turned = (metadata.orientation || 1) >= 5;
    const width = turned ? metadata.height : metadata.width;
    const height = turned ? metadata.width : metadata.height;
    let chain = srgb(sharp(sourcePath, { failOn: 'none', interactive }).rotate(), metadata);
    if (width * height > limit) {
      const scale = Math.sqrt(limit / (width * height));
      chain = chain.resize(Math.max(1, Math.floor(width * scale)), Math.max(1, Math.floor(height * scale)), { fit: 'inside' });
    }
    const { data, info } = await chain.flatten({ background: '#ffffff' }).raw({ depth: 'uchar' }).toBuffer({ resolveWithObject: true });
    const out = await renderInWorker(toRgb(data, info), info.width, info.height, 3, params, { maxPixels: limit, lut, retouchBudgetBytes: retouchBudgetBytes() });
    return {
      buffer: await imageProcessor.withAllowedMetadata(metadataSource, await encode(out)),
      width: out.width,
      height: out.height,
    };
  };
  const raw = rawDevelop.isRawPhoto(photo);
  const developable = raw && await rawDevelop.isAvailable();
  return withOriginal(photo, async (localPath, sourceName) => {
    // The name only proposes a RAW; the bytes decide (a renamed JPEG is decoded as one).
    const sensorData = raw && !(await rawDevelop.isOrdinaryImageFile(localPath));
    // A develop saved where LibRaw ran, rendered where it does not: the
    // embedded preview is another picture, so the render fails instead.
    if (sensorData && !developable && params.develop) {
      throw Object.assign(new Error(`Photo ${photo.id} is to be developed from its RAW data, and dcraw_emu (LibRaw) is not installed here`), { code: 'RAW_DEVELOP_UNAVAILABLE' });
    }
    if (developable && sensorData) {
      const info = await rawDevelop.identify(localPath);
      const half = Boolean(info.width && info.height && info.width * info.height > HALF_SIZE_OVER * limit);
      const image = await rawDevelop.developLinear(localPath, { half, nr: params.nr, size: info });
      const out = await renderInWorker(image.data, image.width, image.height, 3, params,
        { maxPixels: limit, linear: true, exposureBias: info.exposureBias, lut, retouchBudgetBytes: retouchBudgetBytes() });
      // The allowlisted tags of the container, none of its preview images.
      return { buffer: await imageProcessor.withAllowedMetadata(localPath, await encode(out)), width: out.width, height: out.height };
    }
    const proc = await imageProcessor.withProcessableImage(localPath, sourceName);
    try {
      return await decoded(proc.path, localPath);
    } finally {
      await proc.cleanup();
    }
  }, { raw: true });
}

/**
 * A decode of a source with an embedded profile converted to sRGB, as the
 * rendition generators do (imageProcessor): sharp's implicit conversion
 * relabels a 16-bit tagged source's numbers as sRGB, so even a crop changed
 * its colours. An untagged source is left alone.
 */
function srgb(chain, metadata) {
  return metadata.hasProfile ? chain.withIccProfile('srgb', { attach: false }) : chain;
}

/** The unedited photo, upright, at most `longEdge` long: the editor's base and the face scan's input for an edited photo. */
async function originalPreviewJpeg(photo, { longEdge = BASE_LONG_EDGE, interactive = false } = {}) {
  const sharp = require('./isolatedSharp');
  return withOriginal(photo, async (sourcePath) => srgb(sharp(sourcePath, { failOn: 'none', interactive }).rotate(),
    await sharp(sourcePath, { failOn: 'none', interactive }).metadata())
    .resize(longEdge, longEdge, { fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#ffffff' })
    .jpeg({ quality: BASE_JPEG_QUALITY })
    .toBuffer());
}

const renderFlights = new Map();

// Full-size renders at once in this process, whoever asks (the background
// pass, a guest download of a photo whose render was lost): each holds a
// decoded photo, so they queue like the preview regeneration.
const renderLimit = pLimit(concurrency());

/**
 * Render the photo's edit of its current revision and record it. Null when
 * a newer save superseded that revision meanwhile (the file is dropped).
 *
 * Published compare-and-set against `photo` as read before the render: only
 * while the row still names the render path that snapshot had. Another
 * replica may have rendered the same revision meanwhile, and a download or
 * an archive may already hold its key; then its render is adopted (when it
 * is of this revision and source) and only this render's own file goes.
 */
async function renderAndRecord(photo, params, options) {
  const { buffer, width, height } = await renderEditedJpeg(photo, params, options);
  const key = `edits/edit_p${photo.id}_r${photo.edit_rev}_s${sourceTag(photo)}_${crypto.randomBytes(6).toString('hex')}.jpg`;
  const storage = getStorage();
  await storage.put(key, buffer);
  // The applied revision's render (an applied view, renditionView) is
  // recorded in its own column; the current one with its size.
  const applied = editState.isAppliedView(photo);
  const [revColumn, pathColumn] = applied ? ['edit_applied_rev', 'edit_applied_render_path'] : ['edit_rev', 'edit_render_path'];
  const before = photo.edit_render_path || null;
  const recorded = await db('photos').where({ id: photo.id, [revColumn]: photo.edit_rev })
    .where((q) => (before ? q.where(pathColumn, before) : q.whereNull(pathColumn)))
    .update(applied ? { [pathColumn]: key } : { [pathColumn]: key, edit_width: width, edit_height: height });
  if (recorded !== 1) {
    await dropRender(photo, key);
    const current = await db('photos').where({ id: photo.id }).first([revColumn, pathColumn]);
    const winner = current && Number(current[revColumn]) === Number(photo.edit_rev) ? current[pathColumn] : null;
    return winner && isRenderKeyOf(photo, winner, photo.edit_rev) ? winner : null;
  }
  // The render this one replaced: of an older revision or source, or lost
  // (dropRender). Never the applied revision's render while it is still
  // applied: renditions are cut from it until the pass applies the new one
  // (and then drops it).
  // Of the revision both columns name (nothing pending: the source was
  // rewritten, or the render lost or never made): the other column takes it
  // too, when it named the same render (or none).
  const [otherRev, otherPath] = applied ? ['edit_rev', 'edit_render_path'] : ['edit_applied_rev', 'edit_applied_render_path'];
  await db('photos').where({ id: photo.id, [otherRev]: photo.edit_rev })
    .where((q) => (before ? q.where(otherPath, before) : q.whereNull(otherPath)))
    .update({ [otherPath]: key });
  // Still named by the other column (a newer save, or a pending one, keeps
  // it there): not deleted.
  const named = before
    && await db('photos').where({ id: photo.id }).where((q) => q.where('edit_render_path', before).orWhere('edit_applied_render_path', before)).first('id');
  if (before !== key && !named) await dropRender(photo, before);
  return key;
}

/**
 * The storage key of the photo's edited render for its current revision,
 * rendered now when there is none (one flight per photo and revision in this
 * process); null for a photo without an edit. Throws when the render fails:
 * a caller must never fall back to the original, which the edit may crop.
 */
async function ensureEditedSource(photo, { interactive = false, retryFailed = false, headOnly: headAsked = false } = {}) {
  photo = await withEditColumns(photo);
  // A HEAD asks through the option (the photo routes) or the row's context
  // (the rendition routes, photoEditRows.renditionRequestRow).
  const headOnly = headAsked || editState.isHeadOnly(photo);
  let params = paramsOf(photo);
  if (!params) return null;
  // Who asks, and what each gets. "Lost": the row names a render of this
  // revision that is not in storage (or names none for an applied edit).
  // A recorded failure (edit_failed_rev = this revision) is respected by
  // every caller but the pass.
  //
  //   caller                      render there   lost, rebuild works          lost, rebuild fails
  //   HEAD (any client; photo,    the key        loss registered (once),      same: 503, the pass's
  //   download and rendition                     pass woken; 503 EDIT_PENDING  failure then recorded
  //   routes: a rendition is cut
  //   from a render that is there)
  //   GET: guest, admin, and      the key        rendered now and recorded;   loss registered (once,
  //   other work for one (ZIPs,                  the key. A registered loss   while the row names
  //   print orders, renditions,                  made again here drops the    the file), pass woken;
  //   tiers), applied or current                 gallery's ZIP (built         the error. Until the pass
  //   view alike                                 without it)                  has recorded it, a GET
  //                                                                           tries again (one flight per
  //                                                                           photo and revision); then
  //                                                                           503 EDIT_FAILED, no render
  //   the edit pass (retryFailed: the key        rebuilt, recorded; its       failure recorded by the
  //   its own context or option)                 failure cleared, the ZIP     pass when new (revision or
  //                                              dropped                      reason; the ZIP dropped
  //                                                                           then); nothing woken;
  //                                                                           tried again in 10 min
  //   admin Retry (POST           -              clears the failure, wakes the pass: the pass's row
  //   .../edit/retry)                            applies; requests meanwhile render as a GET with
  //                                              no failure recorded
  //
  // A render made by anyone clears a failure recorded for its revision. A
  // request that respects a recorded failure still registers a render the
  // row names but storage lost (a failure recorded after a request made it).
  // A failure on a pending revision (not applied yet) is the same, but
  // there is no loss to register: the pass has it already (pendingRows).
  // Storage down or the photo deleted registers nothing.
  const passAttempt = retryFailed || editState.retriesFailed(photo);
  const failedBefore = async () => {
    if (passAttempt) return false;
    const failed = 'edit_failed_rev' in photo ? photo.edit_failed_rev
      : (await db('photos').where({ id: photo.id }).first('edit_failed_rev'))?.edit_failed_rev;
    return failed != null && Number(failed) === Number(photo.edit_rev);
  };
  // The source columns only where there is a render to check.
  photo = await withEditColumns(photo, { source: true });
  for (let attempt = 0; attempt < RENDER_ATTEMPTS; attempt++) {
    const key = photo.edit_render_path;
    if (isRenderKeyOf(photo, key, photo.edit_rev)) {
      try {
        if (await getStorage().stat(key)) return key;
      } catch (err) {
        if (require('./storage/storageErrors').isStorageUnavailableError(err)) throw err;
      }
    }
    // A HEAD request answers from what is there; it never starts a render.
    // The applied revision's render lost: the pass is asked to make it again,
    // or a client that only ever asks HEAD (a download preflight) would wait
    // forever, the revision being applied already.
    if (headOnly) {
      await markRenderLost(photo, key);
      throw Object.assign(new Error(`The edit of photo ${photo.id} is not rendered yet`), { status: 503, code: 'EDIT_PENDING' });
    }
    if (await failedBefore()) {
      // The row may still name a render storage lost since (a failure
      // recorded after a request had made it): a loss noticed now is
      // registered whatever failed before, or the pass would never see it.
      await markRenderLost(photo, key);
      throw Object.assign(new Error(`The edit of photo ${photo.id} could not be rendered; it is tried again later`), { status: 503, code: 'EDIT_FAILED' });
    }
    const flightKey = `${editState.isAppliedView(photo) ? 'applied' : 'current'}:${photo.id}:${photo.edit_rev}`;
    let flight = renderFlights.get(flightKey);
    if (!flight) {
      const snapshot = photo;
      const snapshotParams = params;
      flight = renderLimit(() => renderAndRecord(snapshot, snapshotParams, { interactive })).finally(() => renderFlights.delete(flightKey));
      renderFlights.set(flightKey, flight);
    }
    let recorded;
    try {
      recorded = await flight;
    } catch (err) {
      // The applied revision's render is missing and could not be made here:
      // registered as lost, as a HEAD does, so the pass takes it on (and
      // records a failure it can be retried from) instead of every later
      // request rendering it again. Not for storage being down: then nothing
      // was lost; and not from the pass's own attempt, which records its
      // failure itself.
      if (!passAttempt && !require('./storage/storageErrors').isStorageUnavailableError(err) && err.code !== 'PHOTO_GONE') {
        await markRenderLost(photo, key);
      }
      throw err;
    }
    if (recorded) {
      // Made, by whoever: a failure recorded for this revision is over
      // (only one that names it; a newer revision's failure stays).
      await db('photos').where({ id: photo.id, edit_failed_rev: Number(photo.edit_rev) })
        .update({ edit_failed_rev: null, edit_error: null });
      // A registered loss of the applied revision (the row named no render)
      // made again here rather than by the pass: an archive built while it
      // was missing went out without the photo, so it goes, as the pass's
      // recovery drops it.
      if (!passAttempt && !key && await appliedRevision(photo)) {
        await require('./downloadZipService').invalidateIfBuilt(Number(photo.event_id ?? (await db('photos').where({ id: photo.id }).first('event_id'))?.event_id));
      }
      return recorded;
    }
    // Superseded: the row has a newer revision (or another replica recorded
    // this one). Read it again and serve what it says now.
    const fresh = await db('photos').where({ id: photo.id }).first([...EDIT_COLUMNS, ...APPLIED_COLUMNS]);
    // Deleted meanwhile: gone, never "no edit" (which would serve the
    // original, uncropped, from a share file that may still be there).
    if (!fresh) throw Object.assign(new Error(`Photo ${photo.id} was deleted while its edit was rendered`), { status: 404, code: 'PHOTO_GONE' });
    photo = editState.isAppliedView(photo) ? appliedView({ ...photo, ...fresh }) : { ...photo, ...fresh };
    params = paramsOf(photo);
    if (!params) return null;
  }
  throw Object.assign(new Error(`The edit of photo ${photo.id} kept changing while it was rendered`), { status: 503, code: 'EDIT_BUSY' });
}

/** Whether the row's view is of its applied revision (the applied view, or a current one already applied). */
async function appliedRevision(photo) {
  if (editState.isAppliedView(photo)) return true;
  const applied = 'edit_applied_rev' in photo ? photo.edit_applied_rev
    : (await db('photos').where({ id: photo.id }).first('edit_applied_rev'))?.edit_applied_rev;
  return Number(applied) > 0 && Number(applied) === Number(photo.edit_rev);
}

/**
 * The render of an applied revision is missing: its columns
 * stop naming it, so pendingRows includes the photo, and the pass is woken.
 * Only for the applied revision (a pending one is in the pass already), and
 * only for a loss noticed now: the row still names that key. A loss already
 * registered (no key) is the pass's; waking it again from every request
 * that finds it, or from its own failing retry, kept it from ever resting.
 */
async function markRenderLost(photo, key) {
  if (!key) return;
  const rev = Number(photo.edit_rev);
  const cleared = await db('photos').where({ id: photo.id, edit_applied_rev: rev, edit_applied_render_path: key })
    .update({ edit_applied_render_path: null })
    .catch(() => 0);
  if (!cleared) return;
  await db('photos').where({ id: photo.id, edit_rev: rev, edit_render_path: key })
    .update({ edit_render_path: null }).catch(() => {});
  require('./photoEditPass').requestPass();
}

module.exports = {
  withOriginal,
  renderEditedJpeg,
  originalPreviewJpeg,
  ensureEditedSource,
};
