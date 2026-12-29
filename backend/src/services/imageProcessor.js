const sharp = require('./isolatedSharp');
const { isResourceError, isTransient } = require('./imageResourcePolicy');
const { parseExif } = require('./photoExif');
const path = require('path');
const fsp = require('fs').promises;
const os = require('os');
const crypto = require('crypto');
const logger = require('../utils/logger');

// The scratch directories below hold decoded copies of a photo, or of a
// guest's selfie (issue 2355). A failed removal is logged rather than
// swallowed, so a copy left on disk does not go unnoticed.
async function removeTempDir(dir) {
  try {
    await fsp.rm(dir, { recursive: true, force: true });
  } catch (err) {
    logger.warn(`Could not remove the temporary directory ${dir}: ${err.message}`);
  }
}
const { db } = require('../database/db');
const { getStorage } = require('./storage');
const { resolvePhotoStorageKey, resolvePhotoFilePath, DELIVERY_KEY } = require('./photoResolver');
const editState = require('./photoEditState');
const { isStorageUnavailableError } = require('./storage/storageErrors');
const { heroAnchorPoint, normalizeHeroAnchor, heroRenditionName } = require('../utils/heroAnchor');
const { FOCAL_COLUMNS, focalPointOf, normalizeFocalPoint, focalColumns, sameFocalPoint, sameFocalColumns, focalCoverWindow, focalQuery } = require('../utils/focalPoint');
const { AsyncLocalStorage } = require('async_hooks');
const mediaProcesses = require('./mediaProcessService');
const rawWork = new AsyncLocalStorage();
const attemptContext = require('./mediaAttemptContext');
const derivativeContext = new AsyncLocalStorage();
async function publishDerivative(callback, key) {
  const attempt = attemptContext.current() || derivativeContext.getStore();
  await attempt?.assertCurrent();
  const result = await callback();
  try {
    await attempt?.assertCurrent();
  } catch (error) {
    // A key named after this lazy scope is its alone and nothing records it
    // yet, so a superseded source must not leave it behind. A tier is named
    // after the source instead, which another worker may have just served.
    const scope = attemptContext.current() ? null : derivativeContext.getStore();
    if (key && scope && error.code === 'MEDIA_SUPERSEDED' && key.includes(scope.id)) await getStorage().delete(key).catch(() => {});
    throw error;
  }
  return result;
}

// RAW format knowledge lives in a leaf module so a route can ask "can a
// browser render this?" without loading sharp. Re-exported below, because
// isRawFilename has callers that import it from here.
const { RAW_EXTENSIONS, isRawFilename, isHeifFilename, originalNeedsPreview } = require('../utils/rawFormats');

const derivativeSourceFields = ['event_id', 'path', 'filename', 'external_relpath', 'source_origin', 'processing_attempt_id'];
// A file on a reference share can be rewritten in place: same path, other
// bytes, and none of the fields above change. Its size and modification
// time are what an import pass records and compares, so together they are
// the external source's version (the size alone misses an edit that keeps
// the byte count). A rendition built from the old bytes must neither
// publish over the new row nor share a storage key with the renditions of
// the new bytes. Managed sources are never rewritten in place (a
// replacement moves the path), so their keys and guards stay as they were.
const isExternalSource = photo => photo.source_origin === 'external' || photo.source_origin === 'reference';
const sizeVersion = photo => (isExternalSource(photo) && photo.size_bytes != null ? String(photo.size_bytes) : null);
// A row whose mtime is not recorded yet (imported before it was) keeps the
// size-only version its tiers were named with.
const sourceVersion = photo => (sizeVersion(photo) && photo.source_mtime_ms != null
  ? `${sizeVersion(photo)}m${photo.source_mtime_ms}` : sizeVersion(photo));
// The edit revision a rendition shows, 0 for the original. It is
// in the tier keys and the flight keys, and the source guard checks it, so a
// rendition of one revision is never found or recorded for another.
const editRev = photo => (require('./photoEdits').isEdited(photo) ? Number(photo.edit_rev) || 0 : 0);
const editTag = photo => (editRev(photo) ? `e${editRev(photo)}_` : '');
const versionTag = photo => `${sourceVersion(photo) ? `v${sourceVersion(photo)}_` : ''}${editTag(photo)}`;
// A thumbnail tier is cut around the row's focal point (issue 2377), so the
// point is in its key: the listing names a moved point in the URL as soon as
// the row has it, and a tier of the old point must not be found under it.
const focalTag = photo => (focalQuery(photo) ? `${focalQuery(photo).replace('fp=', 'f')}_` : '');
// The tags this source's tiers carried under an earlier key scheme: none
// (before the version), and the size alone (before the mtime). Still found
// for cleanup; see the lookups for which of them they trust.
const legacyVersionTags = photo => {
  // An edited photo's tiers never had another scheme; the original's are not its.
  if (!sourceVersion(photo) || editRev(photo)) return [];
  return sourceVersion(photo) === sizeVersion(photo) ? [''] : ['', `v${sizeVersion(photo)}_`];
};
const slowDecode = name => isRawFilename(name) || isHeifFilename(name);
const boundedDerivative = photo => isVideoPhoto(photo) || slowDecode(photo.filename || photo.external_relpath || photo.path || '');
const derivativeCacheId = photo => crypto.createHash('sha256')
  .update(JSON.stringify([
    ...derivativeSourceFields.map(field => photo[field] ?? null),
    // Only when known: an external row without a size keeps the id it had
    // before the version existed, so its tiers stay found and cleaned up.
    ...(sourceVersion(photo) ? [sourceVersion(photo)] : []),
    ...(editRev(photo) ? [`e${editRev(photo)}`] : []),
  ])).digest('hex').slice(0, 24);
// Callers hand in rows from many selects. An external row without its size
// or mtime would derive other keys and skip them in its guard, so they are
// read here once rather than trusting every select to carry them.
async function withSourceVersion(photo) {
  // A row as guests receive it (photoEdits.deliveredPhoto) names
  // the edited file in place of the original; renditions are built from the
  // row itself, which the source guard compares against.
  if (photo && photo[DELIVERY_KEY] !== undefined) photo = (await db('photos').where({ id: photo.id }).first()) || photo;
  // The edit columns too: they name and guard the renditions. While a newer
  // edit is being applied, renditions show the applied revision, the one the
  // URLs and face boxes name (photoEdits.renditionView).
  photo = await require('./photoEdits').renditionView(await require('./photoEdits').withEditColumns(photo));
  if (!photo || !isExternalSource(photo) || photo.id == null
      || (photo.size_bytes !== undefined && photo.source_mtime_ms !== undefined)) return photo;
  const row = await db('photos').where({ id: photo.id }).first('size_bytes', 'source_mtime_ms');
  if (!row) return photo;
  return {
    ...photo,
    size_bytes: photo.size_bytes !== undefined ? photo.size_bytes : row.size_bytes,
    source_mtime_ms: photo.source_mtime_ms !== undefined ? photo.source_mtime_ms : row.source_mtime_ms,
  };
}
function cacheBasename(photo, name) {
  return boundedDerivative(photo) ? require('./mediaAttemptService').outputName(name, { id: derivativeCacheId(photo) }) : name;
}
// The scoped name a RAW/video tier of an external row had under an earlier
// version (`tag`, one of legacyVersionTags). Cleanup only: lookup never
// trusts it.
function unversionedCacheBasename(photo, name, tag = '') {
  const id = crypto.createHash('sha256')
    .update(JSON.stringify([
      ...derivativeSourceFields.map(field => photo[field] ?? null),
      ...(tag ? [sizeVersion(photo)] : []),
    ])).digest('hex').slice(0, 24);
  return require('./mediaAttemptService').outputName(name, { id });
}
function sourceGuard(photo) {
  const match = { id: photo.id };
  for (const field of derivativeSourceFields) if (photo[field] !== undefined) match[field] = photo[field];
  if (isExternalSource(photo) && photo.size_bytes !== undefined) match.size_bytes = photo.size_bytes;
  if (isExternalSource(photo) && photo.source_mtime_ms !== undefined) match.source_mtime_ms = photo.source_mtime_ms;
  // The revision it shows: the applied one for an applied view.
  if (photo.edit_rev !== undefined) match[editState.isAppliedView(photo) ? 'edit_applied_rev' : 'edit_rev'] = photo.edit_rev;
  return db('photos').where(match);
}
function withLazyDerivative(photo, callback) {
  if (attemptContext.current() || derivativeContext.getStore() ||
      !boundedDerivative(photo)) return callback();
  const scope = { id: crypto.randomUUID(), cacheId: derivativeCacheId(photo),
    assertCurrent: async () => {
      if (!(await sourceGuard(photo).first())) throw Object.assign(new Error('Media source was superseded'), { code: 'MEDIA_SUPERSEDED', status: 422 });
    } };
  return derivativeContext.run(scope, callback);
}
function derivativeBasename(name, { cache = false } = {}) {
  const scope = derivativeContext.getStore();
  return scope ? require('./mediaAttemptService').outputName(name, { id: cache ? scope.cacheId : scope.id }) : name;
}
// True when the row took the derivative. Unscoped (an ordinary image), a
// source replaced since `photo` was read makes it false: the rendition
// describes the old file, so the caller treats it as nothing generated.
// `narrow` adds conditions to the source guard (a video poster's frame pick).
async function publishPhotoDerivative(photo, key, values, narrow = (query) => query) {
  // Staged (the photo edit pass): the rendition of a revision not
  // applied yet is built beside the live one and recorded later, together
  // with that revision (photoEdits.applyPhoto). Only the source is checked.
  const stage = editState.stageOf(photo);
  if (stage) {
    // The source only: the row's focal point and poster pick are fenced by
    // that later write, which records the staged point with the renditions.
    if (await sourceGuard(photo).first('id')) {
      Object.assign(stage.values, values);
      return true;
    }
    await getStorage().delete(key).catch(() => {});
    return false;
  }
  const scope = derivativeContext.getStore();
  if (!scope) {
    if (await narrow(sourceGuard(photo)).update(values) === 1) return true;
    // Unscoped keys derive from the source name, not from an attempt id, so
    // the key can still be a row's own: an event rename moves the original
    // and keeps the rendition. When in doubt, keep the file.
    try {
      const inUse = await db('photos').where('thumbnail_path', key)
        .orWhere('preview_path', key).orWhere('hero_path', key).first();
      if (!inUse) await getStorage().delete(key).catch(() => {});
    } catch (e) {
      logger.warn(`Could not check whether ${key} is in use; keeping it: ${e.message}`);
    }
    logger.info(`Source of photo ${photo.id} changed while its rendition was built; not recording ${key}`);
    return false;
  }
  // The guarded update is the source check; its refusal drops the file.
  if (await narrow(sourceGuard(photo)).update(values) !== 1) {
    await getStorage().delete(key).catch(() => {});
    throw Object.assign(new Error('Media source was superseded'), { code: 'MEDIA_SUPERSEDED', status: 422 });
  }
  return true;
}

/**
 * Distinguish "the tool isn't installed" from "this file has no preview".
 *
 * Both used to surface as `No usable embedded preview in RAW file X: spawn
 * exiftool ENOENT`, which reads as a corrupt photo and sends people hunting
 * through their RAWs instead of installing a package. RAW upload is the only
 * feature that needs exiftool, so an install can be missing it and not find
 * out until someone uploads a CR3.
 */
const exiftoolMissingError = (rawPath) => new Error(
  'exiftool is not installed on the server, and it is required to read '
  + `RAW files (${path.basename(rawPath)}). Install it (Debian/Ubuntu: `
  + 'apt-get install libimage-exiftool-perl, Alpine: apk add exiftool, '
  + 'macOS: brew install exiftool) and retry. JPEG and other ordinary '
  + 'images do not need it.'
);

// The embedded images a RAW might carry, and how to ask how big each one is.
//
// A camera embeds more than one. A Sony ILCE-7M5 ARW carries all three: a
// 7008x4672 JpgFromRaw, a 1616x1080 PreviewImage, and a 160x120
// ThumbnailImage. Which tag holds the big one is not something you can predict
// from the format - older Sony bodies have no JpgFromRaw at all and their
// PreviewImage is the best available - so the choice is made per file from
// what is actually in it rather than from a fixed order.
//
// This matters by a factor of twenty. Taking PreviewImage from an ILCE-7M5
// would cap a 36.7 MP photo at 1.7 MP, below PicPeak's own 1920px preview
// target, and the hero generator would then upscale that.
const RAW_PREVIEW_TAGS = [
  { tag: '-JpgFromRaw', lengthTag: 'JpgFromRawLength' },
  { tag: '-PreviewImage', lengthTag: 'PreviewImageLength' },
  { tag: '-ThumbnailImage', lengthTag: 'ThumbnailLength' },
];

// The smallest long edge worth treating as a gallery source.
//
// ThumbnailImage is a 160x120 screen thumbnail. Some bodies write an empty
// PreviewImage - exiftool documents the ILCE-5100, 7M2, 7RM2 and 7SM2 - and
// without a floor a file like that would hand 160x120 to the pipeline as the
// photo, silently. Every real embedded preview clears this comfortably; the
// smallest widely reported is Sony's 1616x1080.
const MIN_RAW_PREVIEW_LONG_EDGE = 512;

// exiftool is given a deadline and killed if it misses it.
//
// A wedged exiftool otherwise holds its worker slot until the janitor resets
// the row to 'pending', at which point the next worker picks up the same file
// and wedges on it too. One bad file could occupy the pool indefinitely.
const EXIFTOOL_TIMEOUT_MS = 30_000;
// Enough for any embedded preview - the full-size JPEG in a 36.7 MP ARW is
// 2.4 MB. The old 256 MB let a malformed file balloon a worker's memory.
const EXIFTOOL_MAX_BUFFER = 64 * 1024 * 1024;

const runExiftool = async (args, options = {}) => {
  const budget = rawWork.getStore();
  if (budget && budget.remaining <= 0) throw require('./mediaProcessPolicy').refusal('RAW extracted output exceeds the processing budget');
  const policy = require('./mediaProcessPolicy').configuration();
  const result = await mediaProcesses.run('exiftool', args, {
    memoryBytes: policy.nativeBytes, wallMs: EXIFTOOL_TIMEOUT_MS, cpuSeconds: 30,
    outputBytes: budget?.remaining || EXIFTOOL_MAX_BUFFER, fileBytes: EXIFTOOL_MAX_BUFFER,
  });
  if (budget) budget.remaining -= result.stdout.length;
  return { ...result, stdout: options.encoding === 'buffer' ? result.stdout : result.stdout.toString('utf8') };
};

/**
 * Ask what a RAW actually contains: how many bytes each embedded image is, and
 * the orientation the camera recorded.
 *
 * One spawn, and it settles both of the things that used to be guessed.
 *
 * Byte length rather than pixel size because there is no size tag for
 * JpgFromRaw - only PreviewImageSize exists - and the lengths are far enough
 * apart (2.4 MB against 285 KB against 7.8 KB on the same file) to rank the
 * candidates correctly. The extracted result is still measured before it is
 * accepted, so a pathologically compressed preview cannot slip through on
 * bytes alone.
 *
 * @param {string} rawPath
 * @returns {Promise<{tags: string[], orientation: number|null}>}
 */
async function probeRawPreviews(rawPath) {
  const { stdout } = await runExiftool([
    '-json', '-n',
    ...RAW_PREVIEW_TAGS.map(({ lengthTag }) => `-${lengthTag}`),
    '-Orientation',
    rawPath,
  ], { encoding: 'utf8' });

  const [probe] = JSON.parse(stdout);
  const present = RAW_PREVIEW_TAGS
    .map(({ tag, lengthTag }) => ({ tag, length: Number(probe && probe[lengthTag]) || 0 }))
    .filter(({ length }) => length > 0)
    .sort((a, b) => b.length - a.length);

  const orientation = Number(probe && probe.Orientation);
  return {
    tags: present.map(({ tag }) => tag),
    orientation: Number.isInteger(orientation) ? orientation : null,
  };
}

/**
 * Record the camera's orientation on the extracted preview.
 *
 * The extracted bytes carry NO EXIF at all - verified on an ILCE-7M5 ARW,
 * where the container reports Orientation 8 (rotate 270) and all three
 * embedded images come out bare. So the `.rotate()` in generateThumbnail and
 * its siblings has nothing to act on, and every portrait RAW would be sideways
 * in the grid, the lightbox and the hero, with photos.width/height describing
 * the landscape frame.
 *
 * Writing the tag rather than rotating the pixels, for two reasons. exiftool
 * rewrites metadata without touching the JPEG's pixel data, so it costs no
 * quality where a sharp re-encode of a 32.7 MP frame would. And it leaves the
 * preview looking exactly like an ordinary EXIF-tagged JPEG upload, so every
 * consumer downstream - `.rotate()`, `orientedDimensions()` - keeps behaving
 * the way it already does, with no RAW special case.
 *
 * A preview that states its own orientation is left alone. Sony's states
 * nothing, but this runs for seventeen formats and the vendors agree on very
 * little; where a preview does carry the tag it is describing its own pixels,
 * which the container's value may well contradict. Overwriting it would rotate
 * an already-upright photo.
 *
 * @param {string} previewPath
 * @param {number|null} orientation - from the RAW container
 * @param {number|undefined} previewOrientation - what the extracted preview declares, if any
 */
async function applyContainerOrientation(previewPath, orientation, previewOrientation) {
  if (!orientation || orientation === 1) return;
  if (previewOrientation !== undefined) return;
  try {
    await runExiftool([`-Orientation=${orientation}`, '-n', '-overwrite_original', previewPath]);
  } catch (err) {
    if (isResourceError(err)) throw err;
    // A preview that is right side up in every other respect beats a failed
    // photo, so this warns rather than throws.
    logger.warn(
      `Could not set orientation ${orientation} on the preview extracted from `
      + `${path.basename(previewPath)}: ${err.message}. A portrait photo may appear rotated.`
    );
  }
}

/**
 * A JPEG made from a RAW's embedded preview, with the RAW container's
 * EXIF/XMP/IPTC copied onto it (issue 2393): the preview carries none of its
 * own, so a capped or watermarked RAW download would lose the Artist,
 * Copyright, capture data and GPS the download contract keeps (issue 1649).
 *
 * One exiftool run. The container's Orientation is not copied: it describes
 * the RAW's stored frame, and the rendition already states its own (1 after
 * sharp's .rotate(), the preview's tag when it went out unmarked). The
 * embedded previews stay behind too: they are megabytes, and the download is
 * the photo. A copy that fails ships the rendition without the tags, like
 * applyContainerOrientation.
 *
 * @param {string} rawPath  the RAW the rendition was made from
 * @param {Buffer} jpeg     the finished rendition
 * @returns {Promise<Buffer>}
 */
async function withRawContainerTags(rawPath, jpeg) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'picpeak-rawtags-'));
  const target = path.join(dir, 'download.jpg');
  try {
    await fsp.writeFile(target, jpeg);
    // exiftool reads %d, %f and %e in a -TagsFromFile name as a format, so a
    // photo named "100%f.CR2" would copy from a file that doesn't exist. A
    // link under a fixed name sidesteps the escaping.
    const source = path.join(dir, `source${path.extname(rawPath)}`);
    await fsp.symlink(path.resolve(rawPath), source);
    await runExiftool([
      '-m', '-TagsFromFile', source, '-all:all',
      '--Orientation', '--ThumbnailImage', '--PreviewImage', '--JpgFromRaw',
      '-overwrite_original', target,
    ]);
    return await fsp.readFile(target);
  } catch (err) {
    if (isResourceError(err)) throw err;
    logger.warn(
      `Could not copy the metadata of ${path.basename(rawPath)} onto its download: `
      + `${err.message}. It ships without its EXIF, XMP and IPTC.`
    );
    return jpeg;
  } finally {
    await removeTempDir(dir);
  }
}

/**
 * The metadata an edited photo carries of its source: an
 * allowlist. Camera, lens and exposure, the capture date, the author,
 * copyright, title and description, in EXIF, XMP (dc) and IPTC. Nothing
 * else: no face regions, people, keywords, GPS, maker notes or embedded
 * images (thumbnails, previews, Google depth or image data), any of which
 * can show or name what the edit cropped away. No orientation either: the
 * render is upright.
 */
const EDIT_METADATA_TAGS = [
  'EXIF:Make', 'EXIF:Model', 'EXIF:LensMake', 'EXIF:LensModel',
  'EXIF:ExposureTime', 'EXIF:FNumber', 'EXIF:ISO', 'EXIF:FocalLength', 'EXIF:FocalLengthIn35mmFormat',
  'EXIF:ExposureProgram', 'EXIF:ExposureCompensation', 'EXIF:MeteringMode', 'EXIF:Flash', 'EXIF:WhiteBalance',
  'EXIF:DateTimeOriginal', 'EXIF:CreateDate', 'EXIF:OffsetTime', 'EXIF:OffsetTimeOriginal', 'EXIF:OffsetTimeDigitized',
  'EXIF:SubSecTimeOriginal', 'EXIF:Artist', 'EXIF:Copyright', 'EXIF:ImageDescription',
  'XMP-dc:Creator', 'XMP-dc:Rights', 'XMP-dc:Title', 'XMP-dc:Description',
  'IPTC:By-line', 'IPTC:CopyrightNotice', 'IPTC:Caption-Abstract',
];

/**
 * `jpeg` (an edited render, no metadata of its own) with the allowlisted
 * metadata of the file at `sourcePath`, a JPEG, HEIC or camera RAW. When
 * exiftool cannot copy it the render goes out without metadata, never with
 * more.
 */
async function withAllowedMetadata(sourcePath, jpeg) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'picpeak-edittags-'));
  const target = path.join(dir, 'edited.jpg');
  try {
    await fsp.writeFile(target, jpeg);
    // A link under a fixed name: exiftool reads %d, %f and %e in a
    // -TagsFromFile name as a format (see withRawContainerTags).
    const source = path.join(dir, `source${path.extname(sourcePath)}`);
    await fsp.symlink(path.resolve(sourcePath), source);
    await runExiftool(['-m', '-TagsFromFile', source, ...EDIT_METADATA_TAGS.map((tag) => `-${tag}`), '-overwrite_original', target]);
    return await fsp.readFile(target);
  } catch (err) {
    if (isResourceError(err)) throw err;
    logger.warn(`Could not copy the metadata of ${path.basename(sourcePath)} onto its edit: ${err.message}. It ships without metadata.`);
    return jpeg;
  } finally {
    await removeTempDir(dir);
  }
}

/**
 * Extract the embedded full-resolution JPEG preview from a RAW/DNG file to a
 * temp .jpg and return its path. Throws if none can be extracted or the result
 * isn't a valid image — the caller treats that as a processing failure
 * (photo → 'failed'), same as any unreadable upload.
 */
async function extractRawPreview(rawPath, sourceName = rawPath) {
  return mediaProcesses.withSnapshot(rawPath, 'raw', snapshot => rawWork.run(
    { remaining: EXIFTOOL_MAX_BUFFER }, () => extractRawPreviewSnapshot(snapshot)), { sourceName });
}

async function extractRawPreviewSnapshot(rawPath) {
  const outDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'picpeak-raw-'));
  const outPath = path.join(outDir, `${crypto.randomBytes(4).toString('hex')}.jpg`);
  const cleanup = () => removeTempDir(outDir);
  let lastErr;
  // Best result so far that did not clear the floor. Used only if nothing
  // better turns up: a soft photo beats a photo the client cannot see at all.
  let undersized = null;

  const everyTag = RAW_PREVIEW_TAGS.map(({ tag }) => tag);
  let candidates = everyTag;
  let orientation = null;
  try {
    const probe = await probeRawPreviews(rawPath);
    // What the probe found, biggest first, then the tags it said nothing
    // about.
    //
    // The ones it said nothing about still have to be tried. A length tag is
    // how the probe ranks candidates, not proof that an image is there:
    // Panasonic RW2's JpgFromRaw, Fuji RAF's PreviewImage and the CR3
    // QuickTime boxes carry no length tag, while ThumbnailLength does. Stop at
    // what the probe reported and those three formats offer a 160x120 screen
    // nail as the only candidate on a file that holds a full-size JPEG.
    //
    // Asking for a tag the file does not hold costs one spawn that writes
    // nothing to stdout, and the floor already rejects anything too small to
    // be the photo.
    candidates = [...probe.tags, ...everyTag.filter((tag) => !probe.tags.includes(tag))];
    orientation = probe.orientation;
  } catch (err) {
    lastErr = err;
    if (isResourceError(err)) { await cleanup(); throw err; }
    if (err && err.code === 'ENOENT') {
      await cleanup();
      throw exiftoolMissingError(rawPath);
    }
    // Any other probe failure falls back to trying every tag, biggest first.
    // Worth doing: the probe is the fussier of the two calls, and an
    // extraction that would have worked should not be lost to it.
    logger.debug(`RAW probe failed for ${path.basename(rawPath)}, trying every tag: ${err.message}`);
  }

  for (const tag of candidates) {
    try {
      // `-b` writes the raw tag bytes to stdout; -w isn't reliable across tags,
      // so capture stdout as a buffer and write it ourselves.
      const { stdout } = await runExiftool(['-b', tag, rawPath], { encoding: 'buffer' });
      if (stdout && stdout.length > 0) {
        await fsp.writeFile(outPath, stdout);
        // Validate it's a real, decodable image before handing it to the pipeline.
        const meta = await sharp(outPath).metadata();
        if (meta.width && meta.height) {
          const longEdge = Math.max(meta.width, meta.height);
          if (longEdge >= MIN_RAW_PREVIEW_LONG_EDGE) {
            await applyContainerOrientation(outPath, orientation, meta.orientation);
            return { path: outPath, cleanup };
          }
          if (!undersized || longEdge > undersized.longEdge) {
            undersized = {
              longEdge,
              size: `${meta.width}x${meta.height}`,
              tag,
              bytes: stdout,
              orientation: meta.orientation,
            };
          }
        }
      }
    } catch (err) {
      lastErr = err;
      if (isResourceError(err)) { await cleanup(); throw err; }
      // exiftool missing is a DEPLOYMENT fault, not a bad file, and it fails
      // identically for every tag — so stop rather than retrying the same
      // spawn twice more and reporting the last one as if it described the
      // photo.
      if (err && err.code === 'ENOENT') break;
    }
  }

  if (undersized) {
    // Say so. This is the difference between a gallery that looks bad and a
    // gallery that looks bad for no discoverable reason.
    logger.warn(
      `${path.basename(rawPath)}: no embedded preview above `
      + `${MIN_RAW_PREVIEW_LONG_EDGE}px. Falling back to ${undersized.tag.replace(/^-/, '')} `
      + `at ${undersized.size}, so this photo will be soft everywhere it is shown.`
    );
    try {
      await fsp.writeFile(outPath, undersized.bytes);
    } catch (err) {
      // Nothing is handed back, so nobody is left to call cleanup. Removing
      // the temp dir here is the difference between a failed photo and a
      // failed photo plus a directory nothing will ever collect.
      await cleanup();
      throw err;
    }
    try { await applyContainerOrientation(outPath, orientation, undersized.orientation); }
    catch (error) { await cleanup(); throw error; }
    return { path: outPath, cleanup };
  }

  await cleanup();

  if (lastErr && lastErr.code === 'ENOENT') {
    throw exiftoolMissingError(rawPath);
  }

  throw new Error(`No usable embedded preview in RAW file ${path.basename(rawPath)}: ${lastErr ? lastErr.message : 'no preview tag returned data'}`);
}

// A 48 MP frame at the quality below stays well under this.
const HEIF_DECODE_MAX_BYTES = 128 * 1024 * 1024;
// An iPhone stores its frame as 512px tiles and ffmpeg gives each tile a
// decoder thread: 48 for 12 MP, 187 for 48 MP. The default budget of 128 ends
// the job, so the decoders stay single-threaded and the budget is the maximum.
const HEIF_DECODE_THREADS = 256;
const JPEG_SEGMENT_BYTES = 65533;
const JPEG_ICC_SEGMENT_BYTES = 65519;

/**
 * The header of a HEVC-coded HEIF, or null. Sharp's prebuilt libvips reads that
 * header but has no HEVC decoder, while an AV1-coded .heif decodes as it is. A
 * file sharp cannot read at all is left to fail where any other photo would.
 */
async function hevcHeifMetadata(input) {
  try {
    const metadata = await sharp(input).metadata();
    return metadata.compression === 'hevc' ? metadata : null;
  } catch (error) {
    if (isResourceError(error)) throw error;
    return null;
  }
}

function jpegSegment(marker, payload) {
  const header = Buffer.alloc(4);
  header.writeUInt16BE(marker, 0);
  header.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([header, payload]);
}

/**
 * An EXIF block with its Orientation at 1, or null if it is not one. The decode
 * has already turned the pixels, and every later `.rotate()` reads this tag.
 */
function uprightExif(exif) {
  if (exif.toString('latin1', 0, 6) !== 'Exif\0\0') return null;
  const copy = Buffer.from(exif);
  const little = copy.toString('latin1', 6, 8) === 'II';
  const u16 = offset => (little ? copy.readUInt16LE(offset) : copy.readUInt16BE(offset));
  try {
    const ifd = 6 + (little ? copy.readUInt32LE(10) : copy.readUInt32BE(10));
    for (let index = 0; index < u16(ifd); index++) {
      const entry = ifd + 2 + index * 12;
      if (u16(entry) !== 0x0112) continue;
      if (little) copy.writeUInt16LE(1, entry + 8); else copy.writeUInt16BE(1, entry + 8);
      break;
    }
    return copy;
  } catch {
    return null;
  }
}

/**
 * Put the source's metadata into a JPEG, after the JFIF header ffmpeg writes.
 * ffmpeg drops all of it on the way out. An iPhone shoots in Display P3, so
 * without the ICC profile every photo reads as sRGB and comes out duller, and
 * a watermarked download promises the photo's EXIF and XMP (issue 1649). The
 * renditions stay stripped: sharp only keeps metadata when told to.
 */
function withSourceMetadata(jpeg, { exif, xmp, icc }) {
  const segments = [];
  const upright = exif && uprightExif(exif);
  if (upright && upright.length <= JPEG_SEGMENT_BYTES) segments.push(jpegSegment(0xffe1, upright));
  if (xmp) {
    const text = xmp.toString('utf8').replace(/(tiff:Orientation(?:="|>))\d/g, (_, tag) => `${tag}1`);
    const payload = Buffer.concat([Buffer.from('http://ns.adobe.com/xap/1.0/\0', 'latin1'), Buffer.from(text, 'utf8')]);
    if (payload.length <= JPEG_SEGMENT_BYTES) segments.push(jpegSegment(0xffe1, payload));
  }
  const count = icc ? Math.ceil(icc.length / JPEG_ICC_SEGMENT_BYTES) : 0;
  for (let index = 0; index < count; index++) {
    const header = Buffer.alloc(14);
    header.write('ICC_PROFILE\0', 0, 'latin1');
    header[12] = index + 1;
    header[13] = count;
    const part = icc.subarray(index * JPEG_ICC_SEGMENT_BYTES, (index + 1) * JPEG_ICC_SEGMENT_BYTES);
    segments.push(jpegSegment(0xffe2, Buffer.concat([header, part])));
  }
  const start = jpeg.readUInt16BE(2) === 0xffe0 ? 4 + jpeg.readUInt16BE(4) : 2;
  return Buffer.concat([jpeg.subarray(0, start), ...segments, jpeg.subarray(start)]);
}

/**
 * ffmpeg before 8.1 hands back one tile of a grid with no error, and a file can
 * carry a video track that ffmpeg prefers to the photo sharp read. Either would
 * pass as the photo. The tolerance is for the crop a HEIC can apply to its grid.
 */
function assertDecodedWhole(decoded, source) {
  const edges = ({ width, height }) => [width, height].sort((a, b) => a - b);
  const expected = edges(source);
  if (edges(decoded).some((edge, index) => Math.abs(edge - expected[index]) > expected[index] * 0.1)) {
    throw new Error(`ffmpeg decoded ${decoded.width}x${decoded.height} from a ${source.width}x${source.height} HEIC; a tiled photo needs ffmpeg 8.1 or newer`);
  }
}

/**
 * Decode a HEVC HEIC to a temp .jpg. ffmpeg already ships for video, and it
 * assembles an iPhone's tile grid and applies the stored rotation, so the
 * result is upright with no orientation left to carry. Throws if the file
 * cannot be decoded; the caller treats that as a processing failure, same as
 * any unreadable upload.
 */
async function decodeHevcHeif(localPath, sourceName, metadata) {
  require('./imageResourcePolicy').estimate(metadata);
  return mediaProcesses.withSnapshot(localPath, 'heif', async (snapshot, { policy, format }) => {
    const outDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'picpeak-heif-'));
    const outPath = path.join(outDir, `${crypto.randomBytes(4).toString('hex')}.jpg`);
    const cleanup = () => removeTempDir(outDir);
    try {
      await mediaProcesses.run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
        ...mediaProcesses.inputOptions(format, 1), '-c:v', 'hevc', '-i', snapshot,
        '-frames:v', '1', '-an', '-sn', '-dn', '-pix_fmt', 'yuvj420p', '-q:v', '2',
        '-threads', '1', outPath], {
        memoryBytes: policy.nativeBytes, wallMs: policy.thumbnailMs,
        cpuSeconds: Math.ceil(policy.thumbnailMs / 1000), fileBytes: HEIF_DECODE_MAX_BYTES,
        threadLimit: HEIF_DECODE_THREADS,
      });
      assertDecodedWhole(await sharp(outPath).metadata(), metadata);
      await fsp.writeFile(outPath, withSourceMetadata(await fsp.readFile(outPath), metadata));
      return { path: outPath, cleanup };
    } catch (error) {
      await cleanup();
      throw error;
    }
  }, { sourceName });
}

/**
 * Give a Sharp-processable local image path for `localPath`. For ordinary
 * images it's a pass-through (no cost). For RAW/DNG (by `sourceName` extension)
 * it extracts the embedded JPEG preview, and for a HEVC HEIC it decodes one,
 * and returns that, plus the basename to use for generated outputs so
 * thumbnails/previews stay named after the source rather than the random temp
 * file. Always call `cleanup()` when done.
 */
async function withProcessableImage(localPath, sourceName) {
  const hevc = isHeifFilename(sourceName) ? await hevcHeifMetadata(localPath) : null;
  if (!hevc && !isRawFilename(sourceName)) {
    return { path: localPath, outputBasename: undefined, cleanup: () => {} };
  }
  const { path: previewPath, cleanup } = hevc
    ? await decodeHevcHeif(localPath, sourceName, hevc)
    : await extractRawPreview(localPath, sourceName);
  return { path: previewPath, outputBasename: path.basename(sourceName), cleanup };
}

/**
 * A temp file sharp can read standing in for a HEVC photo, or null for any
 * other input. For the code that takes a path or a buffer and not a source
 * name: the watermark, which a HEIC reaches at both shapes.
 */
async function heifStandIn(input) {
  if (!Buffer.isBuffer(input)) {
    if (!isHeifFilename(input)) return null;
    const proc = await withProcessableImage(input, input);
    return proc.path === input ? null : proc;
  }
  if (input.toString('latin1', 4, 8) !== 'ftyp' || !(await hevcHeifMetadata(input))) return null;
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'picpeak-heif-'));
  const removeDir = () => removeTempDir(dir);
  try {
    const source = path.join(dir, 'source.heic');
    await fsp.writeFile(source, input);
    const proc = await withProcessableImage(source, source);
    return { path: proc.path, cleanup: async () => { await proc.cleanup(); await removeDir(); } };
  } catch (error) {
    await removeDir();
    throw error;
  }
}

/** Render from a reference photo, in place, through whatever makes it readable. */
async function renderExternal(localPath, sourceName, render) {
  const proc = await withProcessableImage(localPath, sourceName);
  try {
    return await render(proc.path);
  } finally {
    await proc.cleanup();
  }
}

// Default thumbnail settings
const DEFAULT_THUMBNAIL_WIDTH = 300;
const DEFAULT_THUMBNAIL_HEIGHT = 300;
// Largest video pulled off a remote backend for a poster frame (#1414 review).
const DEFAULT_VIDEO_THUMBNAIL_MAX_SOURCE_BYTES = 512 * 1024 * 1024;
// 'inside' preserves the source aspect ratio (output ≤ width × height).
// This is the right default for masonry / mosaic / justified layouts —
// the gallery sizes each card from photo.width/height and renders the
// thumbnail with object-cover, so a thumb that already matches the
// source aspect doesn't get re-cropped (#447). Admins who want
// uniform 1:1 grid tiles can switch to 'cover' in the thumbnail settings.
const DEFAULT_THUMBNAIL_FIT = 'inside';
const DEFAULT_THUMBNAIL_QUALITY = 85;
const DEFAULT_THUMBNAIL_FORMAT = 'jpeg';

// Hero image settings - optimized for large displays
const DEFAULT_HERO_WIDTH = 1920;
const DEFAULT_HERO_HEIGHT = 1080;
const DEFAULT_HERO_QUALITY = 85;

// Preview tier (#492). Aspect-preserved downscale for the lightbox so
// guests don't pay the full 5–12 MB original on every photo open.
// Same long edge as the hero (admins are already sizing for it) and
// quality 85 — JPEG artefacts at this size are imperceptible to clients
// browsing on phones / Retina laptops, and storage cost stays modest
// (~200–500 KB per photo vs originals at multi-MB).
const DEFAULT_PREVIEW_LONG_EDGE = 1920;
const DEFAULT_PREVIEW_QUALITY = 85;

// Responsive tiers (#1095). A whitelist, not a free-form ?w=: an open
// parameter lets anyone fill the disk with renditions nobody asked for, and
// every distinct value is a permanent cache entry.
//
// 1920 stays the default so existing preview_path rows keep their meaning and
// nothing regenerates on upgrade. The smaller tiers exist because a phone can
// show ~1170px at most, so the 1920 tier ships roughly twice the bytes it can
// use on every lightbox swipe.
const PREVIEW_WIDTHS = [640, 1280, 1920];
const THUMBNAIL_WIDTHS = [300, 600, 900];

/** Whitelist a requested width, or null. Callers treat null as "use default". */
function normalizeTierWidth(requested, allowed) {
  const n = parseInt(requested, 10);
  return Number.isFinite(n) && allowed.includes(n) ? n : null;
}

// Helper to parse setting value (handles both JSON-encoded and plain values)
function parseSettingValue(value) {
  if (value === null || value === undefined) {
    return null;
  }
  // Try to parse as JSON first (in case it's a JSON-encoded string like '"cover"')
  try {
    return JSON.parse(value);
  } catch (e) {
    // If it's not valid JSON, return the raw value
    return value;
  }
}

// Validate that fit value is valid for Sharp
function validateFitValue(fit) {
  const validFitValues = ['cover', 'contain', 'fill', 'inside', 'outside'];
  if (fit && validFitValues.includes(fit)) {
    return fit;
  }
  return DEFAULT_THUMBNAIL_FIT;
}

// Get thumbnail settings from database. `strict` throws a failed read instead
// of answering the defaults, for a caller that compares them (see
// thumbnailSettingsUnchanged).
async function getThumbnailSettings({ strict = false } = {}) {
  try {
    const settings = await db('app_settings')
      .whereIn('setting_key', [
        'thumbnail_width',
        'thumbnail_height',
        'thumbnail_fit',
        'thumbnail_quality',
        'thumbnail_format'
      ])
      .select('setting_key', 'setting_value');

    const settingsMap = {};
    settings.forEach(s => {
      settingsMap[s.setting_key] = parseSettingValue(s.setting_value);
    });

    // Parse and validate fit value
    const fitValue = validateFitValue(settingsMap.thumbnail_fit);

    return {
      width: parseInt(settingsMap.thumbnail_width) || DEFAULT_THUMBNAIL_WIDTH,
      height: parseInt(settingsMap.thumbnail_height) || DEFAULT_THUMBNAIL_HEIGHT,
      fit: fitValue,
      quality: parseInt(settingsMap.thumbnail_quality) || DEFAULT_THUMBNAIL_QUALITY,
      format: settingsMap.thumbnail_format || DEFAULT_THUMBNAIL_FORMAT
    };
  } catch (error) {
    if (strict) throw error;
    // If database is not ready or settings don't exist, use defaults
    logger.warn('Could not fetch thumbnail settings, using defaults:', error.message);
    return {
      width: DEFAULT_THUMBNAIL_WIDTH,
      height: DEFAULT_THUMBNAIL_HEIGHT,
      fit: DEFAULT_THUMBNAIL_FIT,
      quality: DEFAULT_THUMBNAIL_QUALITY,
      format: DEFAULT_THUMBNAIL_FORMAT
    };
  }
}

const contentTypeFor = (format) => {
  if (format === 'png') return 'image/png';
  if (format === 'webp') return 'image/webp';
  return 'image/jpeg';
};

// The long side, in pixels, of the copy the attention pass below looks at:
// enough to place a subject in a thumbnail, and one shrink-on-load decode.
const FOCAL_DETECTION_SIZE = 256;

/**
 * Where the subject of a photo is (issue 2377), as `{ x, y }` fractions of
 * the oriented image, or null when none was found.
 *
 * sharp's attention strategy, which looks for skin tones, saturation and
 * luminance edges, reports the centre of the region it would keep as
 * `attentionX`/`attentionY`, in the coordinates of the image scaled to cover
 * the box, before the crop. Run on a decoded copy, not the file: on a JPEG
 * the coordinates come back in the scale of libvips' shrink-on-load instead,
 * which is not the one the resize reports. A box of the source's own shape
 * crops nothing and reports nothing, hence the half-height box for a square
 * one. Nothing found comes back as 0/0, which is no subject, not the
 * top-left corner.
 *
 * Never throws: a photo without a point is cropped at the centre, as before,
 * and its upload must not fail over it.
 */
async function detectFocalPoint(imagePath, { interactive } = {}) {
  try {
    const small = await sharp(imagePath, {
      interactive, limitInputPixels: 268402689, sequentialRead: true, failOn: 'none',
    }).rotate()
      .resize(FOCAL_DETECTION_SIZE, FOCAL_DETECTION_SIZE, { fit: 'inside', withoutEnlargement: true })
      .png()
      .toBuffer({ resolveWithObject: true });
    const { width, height } = small.info || {};
    if (!width || !height) return null;
    const boxWidth = Math.min(width, height);
    const boxHeight = width === height ? Math.floor(boxWidth / 2) : boxWidth;
    const { info } = await sharp(small.data, { interactive })
      .resize(boxWidth, boxHeight, { fit: 'cover', position: 'attention' })
      .toBuffer({ resolveWithObject: true });
    const { attentionX, attentionY } = info || {};
    if (!Number.isFinite(attentionX) || !Number.isFinite(attentionY) || (attentionX === 0 && attentionY === 0)) return null;
    // The box is no larger than the copy, so the cover scale is 1.
    return normalizeFocalPoint({
      x: Math.min(1, Math.max(0, attentionX / width)),
      y: Math.min(1, Math.max(0, attentionY / height)),
    });
  } catch (error) {
    logger.warn(`Could not detect the focal point of ${path.basename(imagePath)}; cropping at the centre: ${error && error.message}`);
    return null;
  }
}

/**
 * Generate a thumbnail from a local source image path. The output is written
 * to the storage backend (local fs or S3) under `thumbnails/thumb_<filename>`
 * and the relative storage key is returned for DB persistence.
 *
 * Callers must ensure the source is on the local filesystem. For S3 mode
 * regeneration flows, fetch via `withLocalCopy(storage, sourceKey, fn)` first.
 *
 * options.outputBasename — override the basename portion of the thumbnail
 * filename (default: basename of imagePath). Used for external/reference
 * photos where the source basename can collide across events (#423) — the
 * import path passes a per-photo unique basename so two events both
 * referencing `IMG_0001.jpg` don't clobber each other's thumbnail.
 *
 * options.meta — an object that receives `thumbHash`, the placeholder hash of
 * the thumbnail just written (or null), for photos.thumb_hash.
 *
 * options.focal — the photo's focal point (issue 2377, utils/focalPoint), or
 * null for none: a cover crop keeps it in view instead of the centre. Left
 * out by a caller that passes `meta` (it writes the photo row), the point is
 * detected here first and handed back as `meta.focal`, null when none could
 * be found.
 */
async function generateThumbnail(imagePath, options = {}) {
  const sourceBasename = path.basename(imagePath);
  const outputBasename = options.outputBasename || sourceBasename;
  const storage = getStorage();

  // Get thumbnail settings. A responsive tier or a lazy canonical render
  // passes the ones it read before rendering, so its check compares what
  // shaped it.
  const settings = options.settings || await getThumbnailSettings();

  // Tag against the CONFIGURED canonical width, not the 300 default — the tag
  // has to agree with the key ensureThumbnailAtWidth probed for. On an install
  // with thumbnail_width=600 a w=300 request used to write `thumb_<name>` while
  // the caller looked for `thumb_w300_<name>`: the cache never hit, so every
  // single request re-downloaded the original and ran Sharp, and the file it
  // left behind was in no cleanup list.
  const canonicalWidth = settings.width || DEFAULT_THUMBNAIL_WIDTH;
  const widthTag = options.width && options.width !== canonicalWidth
    ? `w${options.width}_`
    : '';
  const thumbnailFilename = `thumb_${widthTag}${outputBasename}`;
  const thumbnailRelKey = path.posix.join('thumbnails', thumbnailFilename);

  // `options.regenerate` deliberately does NOT delete the existing object
  // first (#1129).
  //
  // It used to, and the delete ran BEFORE sharp had even opened the source —
  // so a source that could not be read (a NAS mount that blipped, a corrupt
  // file) left the old thumbnail already gone and returned null, with the
  // database still pointing at it. One bulk regeneration during a mount outage
  // could therefore strip every canonical thumbnail in a reference gallery and
  // leave the whole library serving 404s.
  //
  // Nothing is lost by dropping it: LocalFsStorage.put stages to a temp file
  // and renames over the target, which replaces atomically, and an S3 put
  // overwrites by key. So the write replaces the old rendition either way —
  // the only thing the delete added was a window in which there was no
  // thumbnail at all.

  try {
    // First, verify the source image is complete and valid
    const metadata = await sharp(imagePath, { interactive: options.interactive }).metadata();

    if (!metadata.width || !metadata.height) {
      throw new Error('Invalid image metadata - file may be incomplete');
    }

    let sharpInstance = sharp(imagePath, {
      // Set by the on-demand tier routes: refused, not queued, under a flood.
      interactive: options.interactive,
      limitInputPixels: 268402689, // ~16k x 16k max
      sequentialRead: true,
      failOn: 'none'
    });

    // Apply EXIF orientation before resizing (#1185). Without this a photo
    // whose Orientation tag is not 1 — routine for portrait shots on bodies
    // that tag rather than rotate the sensor data — is resized from the raw
    // pixels and comes out sideways. sharp's default metadata strip below removes
    // the tag, so the browser has no hint left to correct it either, which is
    // why this cannot be left to the client.
    //
    // Unconditional, unlike resizeToBox and generatePreviewImage. Those open
    // multi-frame sources with `animated: true` and must not rotate them,
    // because `.rotate()` flattens to the first frame. This one never passes
    // that option, so it already produces a still — guarding on `pages` here
    // would protect an animation that was being discarded anyway, and leave
    // the thumbnail in raw orientation while the stored dimensions describe
    // the rotated one.
    sharpInstance = sharpInstance.rotate();

    // No keepMetadata()/withMetadata() on purpose: sharp strips EXIF, GPS,
    // XMP and IPTC from the output by default (privacy). Do not pass
    // withMetadata(false) here — in sharp 0.35 that KEEPS the metadata.
    //
    // A source with an embedded profile still gets an explicit sRGB transform
    // (not attached). sharp's implicit conversion processes a 16-bit tagged
    // source in P3 and then relabels those numbers as sRGB, which shifts the
    // colours; withMetadata() used to hide that by transforming explicitly.
    // An untagged source is left alone: the explicit transform would assume
    // P3 for a 16-bit one and get it wrong the other way.
    if (metadata.hasProfile) sharpInstance = sharpInstance.withIccProfile('srgb', { attach: false });

    // options.width/height override the admin setting for responsive tiers
    // (#1095). The configured `fit` is kept deliberately: the grid renders
    // with object-cover, so every tier must be cropped the same way or the
    // browser would swap between differently-framed images as the viewport
    // changes.
    //
    // A cover crop is cut around the focal point (issue 2377): sharp's
    // `position` takes gravities, not a point, so the window is cut out
    // first and the resize below then only scales it (as generateHeroImage
    // does). No point — every photo from before 348 — keeps the centre crop,
    // byte for byte. Oriented dimensions: .rotate() above runs first.
    // Precompute focal window early so the isolated multiTier fast path
    // applies the exact same crop/ICC/format semantics as the fallback path.
    let focal = options.focal;
    if (focal === undefined && options.meta) {
      focal = await detectFocalPoint(imagePath, { interactive: options.interactive });
      options.meta.focal = focal;
    }
    const boxWidth = options.width || settings.width;
    const boxHeight = options.height || settings.height;
    const { width: orientedWidth, height: orientedHeight } = orientedDimensions(metadata);
    const focalWindow = settings.fit === 'cover'
      ? focalCoverWindow(orientedWidth, orientedHeight, boxWidth, boxHeight, focal)
      : null;

    let buffer = null;
    let fusedThumbHash = null;
    if (
      options.meta
      && typeof sharp.multiTier === 'function'
      && (settings.fit === 'inside' || settings.fit === 'cover')
      && ['jpeg', 'png', 'webp'].includes(settings.format)
    ) {
      try {
        const res = await sharp.multiTier(imagePath, {
          options: {
            limitInputPixels: 268402689,
            sequentialRead: true,
            failOn: 'none',
          },
          tiers: [{
            width: boxWidth,
            height: boxHeight,
            fit: settings.fit,
            format: settings.format,
            quality: Math.max(1, Math.min(100, settings.quality || DEFAULT_THUMBNAIL_QUALITY)),
          }],
          focalWindow,
          includeThumbHash: true,
          interactive: options.interactive,
        });
        buffer = res.tiers?.[0]?.data || null;
        if (buffer && buffer.length > 0 && res.thumbHash) {
          fusedThumbHash = res.thumbHash;
        }
      } catch (multiErr) {
        if (isResourceError(multiErr)) throw multiErr;
        logger.debug(`Isolated multiTier thumbnail failed for ${sourceBasename}, falling back to single sharp pipeline: ${multiErr.message}`);
        buffer = null;
        fusedThumbHash = null;
      }
    }

    if (!buffer) {
      if (focalWindow) sharpInstance = sharpInstance.extract(focalWindow);
      sharpInstance = sharpInstance.resize(boxWidth, boxHeight, {
        withoutEnlargement: true,
        fit: settings.fit,
        position: 'center'
      });

      if (settings.format === 'jpeg') {
        sharpInstance = sharpInstance.jpeg({
          quality: settings.quality,
          progressive: true,
          mozjpeg: true
        });
      } else if (settings.format === 'png') {
        sharpInstance = sharpInstance.png({
          quality: settings.quality,
          compressionLevel: 9,
          progressive: true
        });
      } else if (settings.format === 'webp') {
        sharpInstance = sharpInstance.webp({
          quality: settings.quality,
          effort: 4
        });
      }

      buffer = await sharpInstance.toBuffer();
    }
    if (!buffer || buffer.length === 0) {
      throw new Error('Generated thumbnail is empty');
    }
    // A lazy canonical render writes only while its settings are current
    // (issue 2131, see regenerateThumbnail).
    if (options.stillCurrent && !(await options.stillCurrent())) return null;

    await publishDerivative(() => storage.put(thumbnailRelKey, buffer, { contentType: contentTypeFor(settings.format) }), thumbnailRelKey);
    // Tile placeholder (issue 1733): reuse the fused ThumbHash from the
    // isolated worker so we skip an extra sharp decode of the thumbnail buffer.
    if (options.meta) {
      options.meta.thumbHash = fusedThumbHash || await require('./thumbHash').computeThumbHash(buffer);
    }

    return thumbnailRelKey;
  } catch (error) {
    const msg = (error && error.message) ? error.message : String(error);
    if (isResourceError(error)) throw error;
    logger.error(`Failed to generate thumbnail for ${sourceBasename}: ${msg}`);

    // No cleanup delete here either, for the same reason as above (#1129).
    // This was "clean up any partially uploaded object", but there cannot be
    // one: `storage.put` is the last statement in the try, every throw above
    // it happens before anything is written, and put itself stages to a temp
    // file and only renames on success. So the only object this delete could
    // ever have removed is the PREVIOUS, perfectly good rendition — which is
    // exactly the thumbnail a failed regeneration must leave alone.
    return null;
  }
}

/**
 * Check if a rendition (thumbnail, hero, preview) exists and is valid. For local-fs storage we open the
 * file with sharp to confirm it parses; for S3 we trust the byte-integrity
 * checks built into the protocol and only verify size > 0.
 *
 * Throws when the storage backend cannot be reached (issue 1785): that says
 * nothing about the thumbnail, and answering false would regenerate a healthy
 * one from the original through the backend that is failing.
 *
 * The same check serves thumbnails, hero images and previews; it is exported
 * as isThumbnailValid and isPreviewValid.
 */
async function isRenditionValid(renditionPath) {
  const storage = getStorage();
  try {
    const stat = await storage.stat(renditionPath);
    if (!stat || stat.size === 0) {
      return false;
    }
    if (storage.kind() === 'local') {
      const localPath = storage.resolveLocalPath(renditionPath);
      await sharp(localPath).metadata();
    }
    return true;
  } catch (error) {
    if (isStorageUnavailableError(error)) throw error;
    return false;
  }
}

/**
 * Does this image's EXIF orientation mean `.rotate()` will move its pixels?
 * (#1198)
 *
 * Distinct from orientedDimensions, and the distinction matters. Orientations
 * 2, 3 and 4 are a mirror, a 180° turn and a mirrored 180° turn: every pixel
 * moves, but width and height are unchanged. A square image with 5-8 is the
 * same story. So "did the dimensions change?" is not the same question as "was
 * this image transformed", and anything keyed to derived data — face bounding
 * boxes, cached previews — has to ask the second one or it silently skips
 * exactly those cases.
 *
 * 1 means no transform. Absent means no tag, which is also no transform.
 *
 * @param {Object} metadata - a sharp metadata object
 * @returns {boolean}
 */
function hasOrientationTransform(metadata) {
  const o = metadata && metadata.orientation;
  return typeof o === 'number' && o >= 2 && o <= 8;
}

/**
 * The dimensions a viewer actually sees, given EXIF orientation (#1185).
 *
 * sharp reports `metadata.width`/`height` as the pixels are stored, not as
 * they are displayed. Orientation values 5-8 carry a 90° rotation, so for
 * those the two are swapped — which is why a portrait photo from a body that
 * tags rather than rotates was landing in the database as landscape, and why
 * masonry and justified layouts sized its tile with the wrong aspect ratio on
 * top of the image itself being unrotated.
 *
 * Everything that renders these photos now applies `.rotate()`, so the stored
 * numbers have to describe the rotated result to match.
 *
 * @param {Object} metadata - a sharp metadata object
 * @returns {{ width: number|null, height: number|null }}
 */
function orientedDimensions(metadata) {
  if (!metadata || !metadata.width || !metadata.height) return { width: null, height: null };
  const swap = metadata.orientation >= 5 && metadata.orientation <= 8;
  return {
    width: swap ? metadata.height : metadata.width,
    height: swap ? metadata.width : metadata.height,
  };
}

/**
 * Wraps a callback that needs the source image as a local file. In local-fs
 * mode the storage path is used directly (no copy); in S3 mode the object is
 * streamed to a tmp file which is removed afterwards.
 */
const LOCAL_COPY_DIR_PREFIX = 'picpeak-src-';

async function withLocalCopy(sourceKey, fn) {
  const storage = getStorage();
  if (storage.kind() === 'local') {
    return fn(storage.resolveLocalPath(sourceKey));
  }
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), LOCAL_COPY_DIR_PREFIX));
  const tmpPath = path.join(tmpDir, `${crypto.randomBytes(4).toString('hex')}_${path.basename(sourceKey)}`);
  try {
    await storage.getToFile(sourceKey, tmpPath);
    return await fn(tmpPath);
  } finally {
    await removeTempDir(tmpDir);
  }
}

/**
 * True for a path withLocalCopy made: a one-shot copy under a random name
 * that is removed once its callback returns, so nothing keyed on it can be
 * found again.
 */
function isLocalCopyPath(filePath) {
  if (typeof filePath !== 'string') return false;
  const rel = path.relative(os.tmpdir(), filePath);
  return !rel.startsWith('..') && !path.isAbsolute(rel) && rel.startsWith(LOCAL_COPY_DIR_PREFIX);
}

/**
 * Process-local single-flight for lazy rendition generation (#1020).
 *
 * Every ensure* function below is check-then-generate: look for the
 * rendition, run Sharp if it is missing or invalid. The check reads the path
 * off the photo row the caller already fetched, so N simultaneous requests
 * for a cold photo — several viewers opening the same lightbox slide, two
 * kiosks starting the same slideshow (#1018), a grid mounting one tile per
 * photo — all hold a snapshot where the path is still null, all miss, and
 * all run the same resize. The output key is deterministic, so they leave no
 * orphans; they multiply CPU, memory and source reads (a full download on
 * S3, a full read off the NAS for a reference photo) at exactly the moment
 * the system is already cold.
 *
 * Only a MISS enters the flight. The validity check on the caller's own
 * snapshot runs outside it, lock-free, so a request that already has a good
 * rendition never joins anything — and, the other way round, a forced rebuild
 * (the admin regenerate endpoints pass a row with the path nulled) can never
 * be satisfied by joining a viewer's hot-path flight and being handed the
 * very rendition it was asked to replace. Inside the flight, everything is
 * a regeneration.
 *
 * A forced rebuild (`force: true`) goes one step further: if a flight is
 * already GENERATING for the key it does not join that either, it runs after
 * it. The older flight read the thumbnail settings when it started, so after
 * a settings change it is producing exactly the rendition the admin's
 * regenerate was invoked to replace — adopting its result would count a
 * success while the old size stays cached, and the validity check never
 * notices because it only asks whether the file parses. Lazy misses that
 * arrive while the forced flight is pending join it, so the map always
 * points at the newest work.
 *
 * One map for every rendition, keyed by rendition, photo id AND source
 * rather than by storage key: a preview's key is only known after the
 * source has been probed, and the canonical thumbnail ensureThumbnailAtWidth
 * falls back to must be guarded by the same mechanism as the tier it missed.
 * The source is part of the key because replacePhoto keeps the id and
 * changes the path — a request carrying the replacement row must not join a
 * flight still rendering the file it replaced and cache that for 30 minutes. The entry is
 * cleared in a finally, on success and failure alike, so a rejection cannot
 * poison the key for the lifetime of the process — the next request
 * re-attempts rather than adopting a failure.
 *
 * Deliberately no re-read of the photo row inside the flight. A request
 * whose snapshot was taken while a previous flight was generating, and that
 * reaches the map only after that flight has cleared, generates once more:
 * one extra pass, not N. A re-read would close even that, but the admin
 * regenerate endpoints force a rebuild precisely by passing a row with the
 * path nulled (adminThumbnails.js), and a re-read would find the persisted
 * rendition valid and hand it back untouched.
 *
 * Per-process only. Two replicas still generate independently, which is
 * harmless: LocalFsStorage.put renames atomically and an S3 put overwrites
 * by key, so they converge on the same output. Cross-replica coordination
 * would need a storage-level lock and is not justified by the impact.
 */
const inFlightRenditions = new Map();

function flightKey(rendition, photo, width) {
  const isExternal = isExternalSource(photo);
  const source = (isExternal ? (photo.external_relpath || photo.filename) : photo.path) || '';
  // The version too: a request for the edited file must not join a flight
  // still rendering the old bytes and be handed that rendition.
  // A HEAD's flight is its own: it never renders the edit, and a GET joining
  // it would get its answer (photoEditState headOnly).
  const head = require('./photoEditState').isHeadOnly(photo) ? ':head' : '';
  return `${rendition}:${photo.id}:${source}:${sourceVersion(photo) ?? ''}:e${editRev(photo)}${width ? `:w${width}` : ''}${head}`;
}

function singleFlight(key, fn, { force = false } = {}) {
  const pending = inFlightRenditions.get(key);
  if (pending && !force) return pending;
  // Forced: start once the older flight has settled, whichever way it went.
  const start = pending ? pending.then(fn, fn) : Promise.resolve().then(fn);
  const work = start.finally(() => {
    // Only drop our own entry: an older flight settling later than the forced
    // one that superseded it must not evict the newer work from the map.
    if (inFlightRenditions.get(key) === work) inFlightRenditions.delete(key);
  });
  inFlightRenditions.set(key, work);
  return work;
}

/**
 * Whether a photo row is a video.
 *
 * Both columns are checked because `media_type` was only backfilled for rows
 * created after the video support landed; older rows carry nothing but the
 * mime type.
 */
function isVideoPhoto(photo) {
  return photo.media_type === 'video' || String(photo.mime_type || '').startsWith('video/');
}

/**
 * Where a rendition of `photo` is cut from. A photo with an
 * edit: its edited render, in managed storage whatever the original's
 * source. Else the original: on its mount (`external`, read there by the
 * caller) or at `key` in storage. A null key without `external` means
 * there is nothing to cut from, and the log says why.
 *
 * Throws when the edit's render fails: no rendition is better than one of
 * the original, which the edit may crop.
 */
async function renditionSource(event, photo) {
  const editedKey = isVideoPhoto(photo) ? null : await require('./photoEdits').ensureEditedSource(photo);
  if (editedKey) return { external: false, key: editedKey };
  if (isExternalSource(photo)) return { external: true, key: null };
  try {
    return { external: false, key: resolvePhotoStorageKey(event, photo) };
  } catch (error) {
    logger.error(`Failed to resolve the original's key for a rendition (photo ${photo.id}): ${error.message}`);
    return { external: false, key: null };
  }
}

/**
 * `<prefix><name>`, the stem cut to keep it a valid file name: a key adds
 * `thumb_`/`preview_w1280_`-style prefixes and maybe an attempt id, and a
 * component may not exceed 255 bytes. A camera name close to that limit
 * would otherwise stop getting any thumbnail once a prefix is put in front.
 */
function prefixedBasename(prefix, name) {
  const extension = path.extname(name);
  let stem = '';
  for (const character of name.slice(0, name.length - extension.length)) {
    if (Buffer.byteLength(prefix + stem + character) > 160) break;
    stem += character;
  }
  return `${prefix}${stem}${extension}`;
}

/**
 * The basename a managed photo's derived files (thumbnail, preview, hero) are
 * written under.
 *
 * Their keys (`thumbnails/thumb_<name>`, ...) have no gallery or photo in them.
 * Uploads are safe because their stored file name is generated with a random
 * suffix. A watch-folder import keeps the camera's name as its file name
 * (filename === source_filename), and cameras restart at IMG_0001.JPG, so two
 * galleries regenerating from that name wrote one file: the later one
 * overwrote the other's tile or lightbox preview, and removing either photo's
 * derivative removed both. Such a photo gets its id in front of the name.
 * Inside a derivative scope (videos, RAW) derivativeBasename already adds a
 * per-attempt id, so the name is left alone there. Callers pass rows selected
 * with different columns, so one without source_filename is read by id.
 */
async function ownDerivativeName(photo, name) {
  if (!name || derivativeContext.getStore()) return name;
  const row = 'source_filename' in photo
    ? photo
    : await db('photos').where('id', photo.id).first('filename', 'source_filename');
  const cameraNamed = Boolean(row?.filename) && row.filename === row.source_filename;
  return cameraNamed ? prefixedBasename(`p${photo.id}_`, name) : name;
}

// `checkSettings` gives a forced render the settings check of a lazy one
// (issue 2140): a request-path rebuild, unlike the regenerate sweep, must not
// publish over a regenerate that ran on new settings meanwhile.
// `strictVideoFrame`: a video whose frame cannot be taken gets no poster at
// all (null) rather than the placeholder over the one it has, for a repair
// that must know whether it repaired anything (the orientation backfill)
// or an admin picking a frame (issue 2263, item 4). `posterOffsetSeconds`:
// the frame to take instead of the row's pick (null: the default frame),
// recorded on the row in the same write as the new poster. `focalPoint`
// (issue 2377): `{ point }` an admin's point, recorded with the crop cut
// around it; `{ point: null }` back to the detected one; `{ redetect: true }`
// detected again unless the row's point was set by hand.
async function ensureThumbnail(photo, { force = false, boundVideoSource = true, checkSettings = !force, strictVideoFrame = false, posterOffsetSeconds, focalPoint } = {}) {
  // Check if thumbnail exists and is valid (works for any source).
  if (!force && photo.thumbnail_path) {
    const isValid = await isRenditionValid(photo.thumbnail_path);
    if (isValid) {
      return photo.thumbnail_path;
    }
    logger.warn(`Invalid thumbnail detected for photo ${photo.id}, regenerating...`);
  }

  photo = await withSourceVersion(photo);
  return singleFlight(flightKey('thumbnail', photo), () => withLazyDerivative(photo, () => regenerateThumbnail(photo, { boundVideoSource, lazy: checkSettings, strictVideoFrame, posterOffsetSeconds, focalPoint })), { force });
}

// Video posters rebuilt off the request path (issue 2263). Building one
// copies the video off a remote backend and runs ffmpeg for up to a minute,
// which the gallery's thumbnail request used to wait for; it now answers with
// the placeholder and queues the build here, once per photo in this process
// however many tiles ask meanwhile. ffmpeg's own limits still apply.
const queuedVideoThumbnails = new Set();
// A rebuild that failed is not retried by the next tile for this long: each
// try is a full source copy and an ffmpeg run, and the cause (a missing or
// unreadable source) rarely clears within minutes.
const VIDEO_THUMBNAIL_FAILURE_COOLDOWN_MS = 10 * 60 * 1000;
// A refusal for capacity (a full media queue or staging area) is not a
// verdict on the video: it is tried again after this, within the time the
// image client keeps asking for a pending poster.
const VIDEO_THUMBNAIL_TRANSIENT_COOLDOWN_MS = 30 * 1000;
const failedVideoThumbnails = new Map(); // photo id -> when it may be tried again
// Builds at once, source copy included: a gallery of videos with no posters
// answers every tile at once, and each build may copy up to 512 MB off S3.
// The rest wait their turn; past the backlog a tile queues nothing and its
// next request asks again.
const VIDEO_THUMBNAIL_CONCURRENCY = 2;
const VIDEO_THUMBNAIL_BACKLOG = 200;
let runningVideoThumbnails = 0;
const waitingVideoThumbnails = []; // { id, start }
// Stopped with the other services on shutdown: nothing waiting starts its
// source copy any more, and a tile queues nothing new.
let videoThumbnailQueueStopped = false;

function stopVideoThumbnailQueue() {
  videoThumbnailQueueStopped = true;
  for (const { id } of waitingVideoThumbnails.splice(0)) queuedVideoThumbnails.delete(id);
}

function startVideoThumbnailQueue() {
  videoThumbnailQueueStopped = false;
}

// `build` and `now` are seams for tests.
function queueVideoThumbnail(photo, options = {}, { build = ensureThumbnail, now = Date.now } = {}) {
  const id = Number(photo.id);
  if (videoThumbnailQueueStopped || queuedVideoThumbnails.has(id)) return false;
  const retryAt = failedVideoThumbnails.get(id);
  if (retryAt !== undefined && now() < retryAt) return false;
  const atCapacity = runningVideoThumbnails >= VIDEO_THUMBNAIL_CONCURRENCY;
  if (atCapacity && waitingVideoThumbnails.length >= VIDEO_THUMBNAIL_BACKLOG) return false;
  queuedVideoThumbnails.add(id);
  const settle = (key, error) => {
    queuedVideoThumbnails.delete(id);
    runningVideoThumbnails -= 1;
    const next = videoThumbnailQueueStopped ? null : waitingVideoThumbnails.shift();
    if (next) next.start();
    if (key) {
      failedVideoThumbnails.delete(id);
      return;
    }
    // Expired entries go as a new one comes in, so the map holds at most
    // the failures of one cooldown window.
    const at = now();
    for (const [other, time] of failedVideoThumbnails) {
      if (at >= time) failedVideoThumbnails.delete(other);
    }
    const transient = error && require('./imageResourcePolicy').isTransient(error);
    failedVideoThumbnails.set(id, at + (transient ? VIDEO_THUMBNAIL_TRANSIENT_COOLDOWN_MS : VIDEO_THUMBNAIL_FAILURE_COOLDOWN_MS));
  };
  const start = () => {
    runningVideoThumbnails += 1;
    // defer() logs a failure itself.
    require('./activeApplicationWork').defer('video poster', () => build(photo, options)).then(
      (key) => settle(key), (error) => settle(null, error)
    );
  };
  if (atCapacity) waitingVideoThumbnails.push({ id, start });
  else start();
  return true;
}

// The placeholder those requests get, rendered once per process.
let videoPlaceholderBytes = null;
function videoPlaceholderImage() {
  if (!videoPlaceholderBytes) {
    videoPlaceholderBytes = renderVideoPlaceholder(DEFAULT_THUMBNAIL_WIDTH, DEFAULT_THUMBNAIL_HEIGHT, DEFAULT_THUMBNAIL_QUALITY);
    videoPlaceholderBytes.catch(() => { videoPlaceholderBytes = null; });
  }
  return videoPlaceholderBytes;
}

/**
 * The focal point columns of a photo (issue 2377): the row itself when its
 * select carried them, otherwise read. Null when they cannot be read, which
 * renders at the centre and records nothing.
 */
async function storedFocal(photo) {
  if (FOCAL_COLUMNS.every((column) => column in photo)) return photo;
  try {
    return (await db('photos').where('id', photo.id).first(FOCAL_COLUMNS)) || null;
  } catch (e) {
    logger.warn(`Could not read the focal point of photo ${photo.id}: ${e.message}`);
    return null;
  }
}

/** The photo without its focal columns, so storedFocal reads them from the row. */
function withoutFocalColumns(photo) {
  const { focal_x: _x, focal_y: _y, focal_source: _source, ...rest } = photo;
  return rest;
}

/** Narrow a photo update to rows whose focal point columns are still `row`'s. */
function whereFocalColumns(query, row) {
  for (const column of FOCAL_COLUMNS) {
    query = row[column] == null ? query.whereNull(column) : query.where(column, row[column]);
  }
  return query;
}

/**
 * Regenerate thumbnail if it's broken or missing.
 *
 * Works for both managed photos (stored via the storage backend, possibly
 * S3) and external/reference photos (#423 — sourced from a local mount
 * outside the managed storage tree, e.g. NAS over SMB/NFS). External
 * photos historically had thumbnail_path=null, which forced the gallery
 * to fall back to streaming the full original on every tile — minutes of
 * load time for a 100-photo NAS-mounted gallery.
 */
async function regenerateThumbnail(photo, { boundVideoSource = true, lazy = false, retried = false, strictVideoFrame = false, posterOffsetSeconds, focalPoint } = {}) {

  const event = await db('events').where('id', photo.event_id).first();
  if (!event) {
    logger.error(`ensureThumbnail: event ${photo.event_id} not found for photo ${photo.id}`);
    return null;
  }

  const isExternal = isExternalSource(photo);

  // A lazy render (issue 2131) renders with the settings read here and keeps
  // its result only if they are still the stored ones. Otherwise one still
  // running under the old settings while an admin saved new ones and
  // "Regenerate thumbnails" force-rendered this photo on another replica
  // lands after the sweep: on local storage both write the same key, so the
  // old fit overwrites the new file; on S3 it is the row that ends up on the
  // old render. (In one process `force` already waits for the lazy flight.)
  //
  // Checked before the write, unlike a tier (keepTierIfCurrent): a canonical
  // key is shared with the forced render on local storage, so a stale file
  // written there could not be dropped without deleting the forced render's
  // bytes too. Checked again before the row is updated, which covers the
  // put and the placeholder hash (see below for the key written by then).
  // What is left: the settings save and a whole forced render of this photo
  // landing between that second check and the row update.
  //
  // A settings read that fails, first or at a check, renders and publishes
  // as before. Forced renders (the sweep, the rendition refresh) apply
  // whatever settings they read, unless the caller asks for the check
  // (checkSettings, issue 2140), and a video's poster frame does not depend
  // on them.
  const settings = lazy && !isVideoPhoto(photo)
    ? await getThumbnailSettings({ strict: true }).catch(() => undefined)
    : undefined;
  let settingsChanged = false;
  let focalChanged = false;
  const settingsCurrent = settings && (async () => {
    try {
      if (await thumbnailSettingsUnchanged(settings)) return true;
      logger.info(`Thumbnail settings changed while photo ${photo.id}'s thumbnail was rendered; not keeping it`);
      settingsChanged = true;
      return false;
    } catch (e) {
      logger.warn(`Could not re-read thumbnail settings for photo ${photo.id}; keeping its thumbnail: ${e.message}`);
      return true;
    }
  });

  let newThumbnailPath;
  // Whether that key is this render's alone (see the second check below).
  let ownKey = Boolean(derivativeContext.getStore());
  // For a video: the processing note the row should carry afterwards
  // (undefined = leave it). A placeholder gets the "No poster frame" note the
  // upload paths write, a real frame clears it — otherwise the admin
  // "Regenerate thumbnails" button rebuilt the frame and the tile kept the
  // stale warning and Retry (issue 1430, item 6).
  let posterNote;
  // The frame pick a video poster was taken at, read inside the flight.
  let posterOffsetUsed;
  // Receives the placeholder hash of whatever thumbnail gets written.
  const meta = {};
  // The focal point the crop follows (issue 2377). None stored yet (a photo
  // from before 348, or reset to automatic): left undefined, so
  // generateThumbnail detects one, and it is recorded with the thumbnail.
  // An explicit save reads the row inside its flight: one queued behind
  // another save would otherwise compare against a snapshot taken before
  // that save landed, and be dropped as stale.
  const stored = isVideoPhoto(photo) ? null : await storedFocal(focalPoint ? withoutFocalColumns(photo) : photo);
  let focal = null;
  if (stored) focal = stored.focal_source ? focalPointOf(stored) : undefined;
  // A point the admin asks for (the focal-point route) is not written ahead
  // of its crop: it lands with the thumbnail cut around it, as a picked
  // poster frame does, so no listing names it while the old crop is stored.
  // `point: null` goes back to automatic, detected here. `redetect` (a face
  // scan, the backfill) does the same unless the row's point was set by hand.
  const keepsManual = Boolean(focalPoint?.redetect) && stored?.focal_source === 'manual';
  if (focalPoint && !isVideoPhoto(photo)) {
    if (focalPoint.redetect) focal = keepsManual ? focalPointOf(stored) : undefined;
    else focal = focalPoint.point || undefined;
  }
  // A redetect that keeps the point, set by hand or already where the faces
  // put it (below), has nothing to cut. Decided on the row read in this
  // flight: a scan whose faces agree with a point an older scan's rebuild is
  // about to replace runs after that rebuild, and cuts again. Never on the
  // retry below: that one exists because this render may have overwritten a
  // shared key with a crop around another point.
  const unchanged = async () => {
    if (retried) return null;
    const current = await db('photos').where('id', photo.id).first('thumbnail_path');
    return current?.thumbnail_path && await isRenditionValid(current.thumbnail_path) ? current.thumbnail_path : null;
  };
  if (keepsManual) {
    const kept = await unchanged();
    if (kept) return kept;
  }
  // Faces the scan found are where the subject is: their middle is the
  // point, and sharp's guess only stands in for a photo without any.
  if (focal === undefined && stored) {
    // For the picture this rendition is cut from (the view's edit).
    const fromFaces = await require('./faceFocalPoint').faceFocalPoint(photo.id, { edit: require('./photoEdits').paramsOf(photo) });
    if (fromFaces) {
      focal = fromFaces;
      meta.focal = fromFaces;
      if (focalPoint?.redetect && stored.focal_source === 'auto' && sameFocalPoint(stored, focalColumns(fromFaces, 'auto'))) {
        const kept = await unchanged();
        if (kept) return kept;
      }
    }
  }
  // The render is kept only while the row still has the point it read: a
  // point saved meanwhile (another replica, or the admin) renders its own
  // crop, and this one must not overwrite that thumbnail or land on the row.
  // Staged (the photo edit pass): the point it cuts around is the one the
  // pass records with it, so the row's is not compared here.
  const focalCurrent = stored && !editState.stageOf(photo) && (async () => {
    try {
      const current = await db('photos').where('id', photo.id).first(FOCAL_COLUMNS);
      if (!current || sameFocalColumns(current, stored)) return true;
      logger.info(`Focal point of photo ${photo.id} changed while its thumbnail was rendered; not keeping it`);
      focalChanged = true;
      return false;
    } catch (e) {
      logger.warn(`Could not re-read the focal point of photo ${photo.id}; keeping its thumbnail: ${e.message}`);
      return true;
    }
  });
  const stillCurrent = (settingsCurrent || focalCurrent) && (async () => (
    (!settingsCurrent || await settingsCurrent()) && (!focalCurrent || await focalCurrent())
  ));
  const source = await renditionSource(event, photo);
  if (isVideoPhoto(photo)) {
    // A video's thumbnail is a poster frame, not a Sharp resize of the stored
    // file (#1414). Without this branch the generic path below hands the mp4
    // to Sharp, which throws, so every video whose row reached here with no
    // usable thumbnail_path — uploaded before the upload pipeline learned to
    // fall back to a placeholder, or with its rendition since lost — stayed
    // thumbnail-less forever, however many times it was viewed or the admin
    // pressed regenerate.
    const video = await regenerateVideoThumbnail(event, photo, isExternal, { boundSource: boundVideoSource, strict: strictVideoFrame, offsetSeconds: posterOffsetSeconds });
    newThumbnailPath = video?.thumbnailKey || null;
    meta.thumbHash = video?.thumbHash;
    posterOffsetUsed = video?.offsetSeconds;
    if (video && photo.processing_status === 'complete') {
      const { posterFrameError } = require('./videoProcessor');
      posterNote = video.placeholder ? posterFrameError(video.thumbnailError) : null;
    }
  } else if (source.external) {
    // External: source is on a local mount path. No withLocalCopy needed
    // (storage-backend abstraction doesn't apply — this is a direct fs
    // read). Use a per-photo unique outputBasename so two events both
    // referencing the same NAS basename can't clobber each other's thumb.
    let localPath;
    try {
      localPath = resolvePhotoFilePath(event, photo);
    } catch (e) {
      logger.error(`Failed to resolve external file for thumbnail (photo ${photo.id}): ${e.message}`);
      return null;
    }
    const sourceBasename = path.basename(photo.external_relpath || photo.filename || `photo-${photo.id}`);
    const outputBasename = derivativeBasename(`ext${photo.id}_${versionTag(photo)}${sourceBasename}`);
    logger.info(`Ensuring thumbnail for external photo ${photo.id} from ${localPath}`);
    // Through the RAW extraction, like the managed branch below. Without it a
    // RAW on a NAS mount can never have a thumbnail: sharp throws on the
    // original every time, eagerly and lazily, so the tile stays blank
    // permanently rather than being repaired on the next view.
    const proc = await withProcessableImage(localPath, sourceBasename);
    try {
      newThumbnailPath = await generateThumbnail(proc.path, { regenerate: true, outputBasename, meta, settings, stillCurrent, focal });
    } finally {
      await proc.cleanup();
    }
  } else {
    const sourceKey = source.key;
    if (!sourceKey) return null;
    logger.info(`Ensuring thumbnail for photo ${photo.id} from key: ${sourceKey}`);
    newThumbnailPath = await withLocalCopy(sourceKey, async (localPath) => {
      const proc = await withProcessableImage(localPath, sourceKey);
      try {
        const name = await ownDerivativeName(photo, proc.outputBasename || path.basename(localPath));
        // Named after a random download on remote storage, unless a RAW's
        // own name replaces it.
        if (!proc.outputBasename && getStorage().kind() !== 'local') ownKey = true;
        return await generateThumbnail(proc.path, { regenerate: true, outputBasename: derivativeBasename(name), meta, settings, stillCurrent, focal });
      } finally {
        await proc.cleanup();
      }
    });
  }

  // A stale key written by then is deleted only when it is this render's
  // alone: a lazy scope's, or one named after a random download. Any other
  // key is the name every render of this photo writes, which another replica
  // may have just written and not yet recorded; it is kept and written again
  // under the current settings.
  let rewriteShared = false;
  if (newThumbnailPath && stillCurrent && !(await stillCurrent())) {
    if (ownKey) {
      await getStorage().delete(newThumbnailPath).catch(() => {});
    } else {
      rewriteShared = true;
    }
    newThumbnailPath = null;
  }

  if (newThumbnailPath) {
    // The requested point (automatic: the detected one, or none), or a point
    // detected for a row that had none.
    let focalWrite = {};
    if (focalPoint && stored) {
      if (!keepsManual) focalWrite = focalPoint.point ? focalColumns(focalPoint.point, 'manual') : focalColumns(meta.focal, 'auto');
    } else if (meta.focal) {
      focalWrite = focalColumns(meta.focal, 'auto');
    }
    // A picked frame replaces whatever poster the row names at this point,
    // read inside the flight: picks of one photo rebuild one after the
    // other, so a snapshot taken before the rebuild would name a poster an
    // earlier pick has already replaced, and leave that one behind. A saved
    // focal point the same: on S3 each rebuild of a managed photo writes a
    // new key, so every save would strand the thumbnail it replaced.
    const replaced = (posterOffsetSeconds !== undefined && isVideoPhoto(photo)) || focalPoint
      ? (await db('photos').where('id', photo.id).first('thumbnail_path'))?.thumbnail_path
      : null;
    if (!await publishPhotoDerivative(photo, newThumbnailPath, {
      thumbnail_path: newThumbnailPath,
      thumb_hash: meta.thumbHash || null,
      ...(posterNote !== undefined ? { processing_error: posterNote } : {}),
      // A picked frame lands with its poster: listings never name a frame
      // (in the thumbnail URL) that the stored poster does not show yet.
      ...(isVideoPhoto(photo) && posterOffsetSeconds !== undefined ? { poster_offset_seconds: posterOffsetSeconds } : {}),
      // A requested or detected point lands with the crop it shaped, as a
      // picked frame does: listings name it in the thumbnail URL.
      ...focalWrite,
    }, (query) => {
      // Only while the row still has the point this render read (see
      // focalCurrent): never over one saved while it rendered.
      if (stored) query = whereFocalColumns(query, stored);
      // A rebuild at the row's pick is recorded only while that is still the
      // pick: singleFlight orders rebuilds within one process, not across
      // replicas, and a pick saved elsewhere meanwhile must not be lost
      // under a poster of the old frame.
      if (posterOffsetSeconds !== undefined || posterOffsetUsed === undefined) return query;
      return posterOffsetUsed == null
        ? query.whereNull('poster_offset_seconds')
        : query.where('poster_offset_seconds', posterOffsetUsed);
    })) return null;

    // Only a key in the thumbnail namespace: a legacy row can point its
    // thumbnail column at the original, and that is no authority to delete it.
    if (replaced && replaced !== newThumbnailPath && require('./galleryAssetPolicy').isPresentationRenditionKey(replaced, 'thumbnail')
      && !(await db('photos').where('thumbnail_path', replaced).first('id'))) {
      await getStorage().delete(replaced).catch(() => {});
    }
    // The tiers of the point this replaced are no longer looked up (their
    // key names it), so they go now rather than stay in storage for good;
    // one landing after the row changed drops itself (keepTierIfCurrent).
    if (stored && !sameFocalColumns({ ...stored, ...focalWrite }, stored)) {
      await deleteThumbnailTiers({ ...photo, ...stored }).catch((e) => {
        logger.warn(`Could not drop the thumbnail tiers of photo ${photo.id} after its focal point changed: ${e.message}`);
      });
    }
    logger.info(`Regenerated thumbnail for photo ${photo.id}`);
    return newThumbnailPath;
  }

  // Dropped for a settings change: a caller still needs a thumbnail (a tag
  // job would fail for good on null). Take the one another replica has
  // recorded since for this same source, or render once more under the
  // current settings.
  // Dropped for a focal point saved meanwhile the same way: a shared key this
  // render wrote after the other render's may hold the old crop, so it is
  // rendered once more against the row's point, read again. An explicit save
  // is applied over it (the later save wins); any other render follows it.
  if ((settingsChanged || focalChanged) && !retried) {
    const current = rewriteShared || (focalChanged && focalPoint) ? null : await sourceGuard(photo).first('thumbnail_path');
    if (current?.thumbnail_path && current.thumbnail_path !== photo.thumbnail_path
        && await isRenditionValid(current.thumbnail_path)) return current.thumbnail_path;
    return regenerateThumbnail(focalChanged ? withoutFocalColumns(photo) : photo,
      { boundVideoSource, lazy, retried: true, strictVideoFrame, posterOffsetSeconds, focalPoint });
  }

  return null;
}

/** The largest remote video a poster frame is copied down for, in bytes. */
function videoThumbnailMaxSourceBytes() {
  // Read at call time, as restoreService reads RESTORE_MAX_DECOMPRESSED_BYTES.
  const configured = Number(process.env.VIDEO_THUMBNAIL_MAX_SOURCE_BYTES);
  return Number.isFinite(configured) && configured > 0
    ? configured
    : DEFAULT_VIDEO_THUMBNAIL_MAX_SOURCE_BYTES;
}

/**
 * Rebuild a video's thumbnail from the source video.
 *
 * Same contract as the image branch of regenerateThumbnail: return the new
 * storage key, or null when nothing could be produced. processUploadedVideo
 * is the same routine the upload pipeline uses, so a regenerated thumbnail is
 * byte-for-byte the one a fresh upload of that file would have got — a real
 * poster frame, degrading to the ffmpeg-free SVG placeholder when ffmpeg
 * cannot read the file, and throwing only when even that fails.
 *
 * The key mirrors the upload pipeline's (`thumbnails/thumb_<name>.jpg`) so a
 * regeneration overwrites the previous rendition instead of orphaning it. The
 * external branch keeps regenerateThumbnail's `ext<id>_` prefix, which is what
 * stops two events that reference the same NAS basename from clobbering each
 * other's thumbnail.
 *
 * On a remote backend the source is bounded by VIDEO_THUMBNAIL_MAX_SOURCE_BYTES
 * (default 512 MB): withLocalCopy materialises the whole object on the request
 * path of the gallery thumbnail route, which an unauthenticated visitor can
 * reach, and a poster frame is not worth a multi-GB download. Over the limit
 * the row gets the placeholder after a single HEAD. Local and external sources
 * are exempt: nothing is copied for them.
 *
 * `boundSource: false` lifts that bound. It is for the admin regenerate job
 * only (adminThumbnails.js): an admin asked, it runs in the background one
 * video at a time, and bounded it could never give a large video whose
 * thumbnail is missing anything but the placeholder.
 */
async function regenerateVideoThumbnail(event, photo, isExternal, { boundSource = true, strict = false, offsetSeconds: pickedOffset } = {}) {
  const { processUploadedVideo } = require('./videoProcessor');

  const sourceBasename = path.basename(
    (isExternal ? (photo.external_relpath || photo.filename) : photo.filename) || `video-${photo.id}`
  );
  const outputBasename = derivativeBasename(isExternal
    ? `ext${photo.id}_${versionTag(photo)}${sourceBasename}`
    : await ownDerivativeName(photo, sourceBasename));
  const thumbnailKey = path.posix.join('thumbnails', `thumb_${outputBasename.replace(/\.[^.]+$/, '.jpg')}`);
  // The frame the admin picked (issue 2263, item 4); null is the default.
  // Always read here, never taken from the caller's row: a regenerate sweep
  // selects its rows up front, and a pick saved meanwhile must win. Rebuilds
  // of one photo run one after the other (singleFlight), so the read inside
  // this flight sees every pick saved before it.
  // A caller saving a new pick passes it (recorded with the poster).
  const offsetSeconds = pickedOffset !== undefined
    ? pickedOffset
    : (await db('photos').where('id', photo.id).first('poster_offset_seconds'))?.poster_offset_seconds;

  // Resolves to { thumbnailKey, placeholder, thumbnailError } or null, so the
  // caller can write the processing note the way the upload paths do.
  const generate = async (localPath) => {
    const result = await publishDerivative(() => processUploadedVideo(localPath, thumbnailKey, { offsetSeconds: offsetSeconds ?? null, strict }), thumbnailKey);
    if (!result?.thumbnailKey) return null;
    return { thumbnailKey: result.thumbnailKey, placeholder: Boolean(result.placeholder), thumbnailError: result.thumbnailError || null, thumbHash: result.thumbHash || null, offsetSeconds: offsetSeconds ?? null };
  };

  try {
    if (isExternal) {
      // Direct fs read off the mount, exactly like the external image branch.
      const localPath = resolvePhotoFilePath(event, photo);
      logger.info(`Ensuring thumbnail for external video ${photo.id} from ${localPath}`);
      return await generate(localPath);
    }
    const sourceKey = resolvePhotoStorageKey(event, photo);
    const storage = getStorage();
    if (boundSource && storage.kind() !== 'local') {
      const maxBytes = videoThumbnailMaxSourceBytes();
      const stat = await storage.stat(sourceKey);
      if (stat && stat.size > maxBytes) {
        if (strict) return null;
        logger.warn(`Video ${photo.id} is ${stat.size} bytes, over the ${maxBytes} byte limit; using the placeholder`);
        // Same filename derivation and explicit dimensions as
        // processUploadedVideo's own fallback, so this lands under
        // thumbnailKey and skips the settings lookup.
        const placeholderName = path.basename(thumbnailKey).replace(/^thumb_/, '');
        const key = await generateVideoPlaceholder(placeholderName, {
          width: DEFAULT_THUMBNAIL_WIDTH,
          height: DEFAULT_THUMBNAIL_HEIGHT
        });
        return key ? { thumbnailKey: key, placeholder: true, thumbnailError: `source is ${stat.size} bytes, over the ${maxBytes} byte limit` } : null;
      }
    }
    logger.info(`Ensuring thumbnail for video ${photo.id} from key: ${sourceKey}`);
    return await withLocalCopy(sourceKey, generate);
  } catch (e) {
    logger.error(`Failed to regenerate thumbnail for video ${photo.id}: ${e.message}`);
    if (isResourceError(e)) throw e;
    return null;
  }
}

/** The play-button tile as JPEG bytes, the stand-in for a missing poster frame. */
async function renderVideoPlaceholder(width, height, quality) {
  const svg = `
    <svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <linearGradient id="grad" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="#0f172a" stop-opacity="0.9"/>
          <stop offset="100%" stop-color="#1e293b" stop-opacity="0.9"/>
        </linearGradient>
      </defs>
      <rect width="${width}" height="${height}" rx="18" fill="url(#grad)"/>
      <circle cx="${width / 2}" cy="${height / 2}" r="${Math.min(width, height) / 6}" fill="rgba(255,255,255,0.85)"/>
      <polygon points="${width / 2 - 10},${height / 2 - 14} ${width / 2 - 10},${height / 2 + 14} ${width / 2 + 16},${height / 2}" fill="#0f172a"/>
      <text x="50%" y="${height - 18}" font-family="Arial, sans-serif" font-size="16" fill="rgba(255,255,255,0.9)" text-anchor="middle">
        VIDEO
      </text>
    </svg>
  `;

  return sharp(Buffer.from(svg))
    .resize(width, height, { fit: 'cover' })
    .jpeg({ quality })
    .toBuffer();
}

async function generateVideoPlaceholder(originalFilename, options = {}) {
  const parsed = path.parse(originalFilename || '');
  const baseName = parsed.name || 'video';
  const thumbnailFilename = `thumb_${baseName}.jpg`;
  const thumbnailRelKey = path.posix.join('thumbnails', thumbnailFilename);
  const storage = getStorage();

  // Skip the settings lookup when the caller already supplies dimensions
  // (videoProcessor's placeholder fallback does).
  const settings = (options.width && options.height) ? {} : await getThumbnailSettings();
  const width = options.width || settings.width || DEFAULT_THUMBNAIL_WIDTH;
  const height = options.height || settings.height || DEFAULT_THUMBNAIL_HEIGHT;

  if (options.regenerate) {
    await storage.delete(thumbnailRelKey).catch(() => {});
  }

  try {
    const buffer = await renderVideoPlaceholder(width, height, settings.quality || DEFAULT_THUMBNAIL_QUALITY);

    await publishDerivative(() => storage.put(thumbnailRelKey, buffer, { contentType: 'image/jpeg' }), thumbnailRelKey);

    return thumbnailRelKey;
  } catch (error) {
    logger.error('Failed to generate video placeholder thumbnail:', error.message);
    if (isResourceError(error)) throw error;
    return null;
  }
}

/**
 * Generate a hero-optimized image for gallery headers
 * Outputs a 1920x1080 image suitable for full-width hero sections
 */
async function generateHeroImage(imagePath, options = {}) {
  const filename = options.outputBasename || path.basename(imagePath);
  // One file per focal point (issue 1737): see heroRenditionName.
  const heroFilename = heroRenditionName(filename, options.anchor);
  const heroRelKey = path.posix.join('heroes', heroFilename);
  const storage = getStorage();

  // `options.regenerate` does not delete the existing object first, and the
  // catch below does not clean up either — same reasoning as generateThumbnail
  // (#1129, #1020). `storage.put` is the last statement in the try, so nothing
  // partial can exist for the catch to remove; LocalFsStorage.put stages and
  // renames atomically and an S3 put overwrites by key, so the write replaces
  // the old rendition on its own. All the delete added was a window with no
  // hero at all — in which a concurrent reader was redirected to the full
  // original — and a source that could not be read left the old hero gone
  // with the row still pointing at it.

  try {
    const metadata = await sharp(imagePath).metadata();

    if (!metadata.width || !metadata.height) {
      throw new Error('Invalid image metadata - file may be incomplete');
    }

    const heroWidth = options.width || DEFAULT_HERO_WIDTH;
    const heroHeight = options.height || DEFAULT_HERO_HEIGHT;
    const quality = options.quality || DEFAULT_HERO_QUALITY;

    let sharpInstance = sharp(imagePath, {
      limitInputPixels: 268402689,
      sequentialRead: true,
      failOn: 'none'
    });

    // EXIF orientation, same reasoning as generateThumbnail (#1185) — and
    // unconditional for the same reason: no `animated: true` on the input, so
    // this output is a still whatever the source was.
    sharpInstance = sharpInstance.rotate();

    // Metadata is stripped by sharp's default; colour as in generateThumbnail.
    if (metadata.hasProfile) sharpInstance = sharpInstance.withIccProfile('srgb', { attach: false });

    // Cover-crop at the event's focal point (issue 1737). This used to be
    // `fit: 'cover', position: 'center'`, and the anchor only reached the
    // gallery as CSS object-position — which can move within the centre
    // crop but never reach the top or bottom of a portrait source. sharp's
    // `position` takes compass gravities and the entropy/attention
    // strategies, not a point, so the rectangle is computed here: scale so
    // the shorter side fills the frame, then cut the frame out with the
    // slack distributed by the anchor (0% = start edge, 100% = end edge).
    // Oriented dimensions: .rotate() above swaps them for EXIF 5-8.
    const [anchorX, anchorY] = heroAnchorPoint(options.anchor);
    const swapped = metadata.orientation >= 5;
    const srcWidth = swapped ? metadata.height : metadata.width;
    const srcHeight = swapped ? metadata.width : metadata.height;
    const scale = Math.max(heroWidth / srcWidth, heroHeight / srcHeight);
    const scaledWidth = Math.max(heroWidth, Math.round(srcWidth * scale));
    const scaledHeight = Math.max(heroHeight, Math.round(srcHeight * scale));
    sharpInstance = sharpInstance
      .resize(scaledWidth, scaledHeight, { withoutEnlargement: false, fit: 'fill' })
      .extract({
        left: Math.round((scaledWidth - heroWidth) * anchorX / 100),
        top: Math.round((scaledHeight - heroHeight) * anchorY / 100),
        width: heroWidth,
        height: heroHeight
      });

    sharpInstance = sharpInstance.jpeg({
      quality: quality,
      progressive: true,
      mozjpeg: true
    });

    const buffer = await sharpInstance.toBuffer();
    if (!buffer || buffer.length === 0) {
      throw new Error('Generated hero image is empty');
    }

    await publishDerivative(() => storage.put(heroRelKey, buffer, { contentType: 'image/jpeg' }), heroRelKey);

    logger.info(`Generated hero image for ${filename} → ${heroRelKey}`);
    return heroRelKey;
  } catch (error) {
    const msg = (error && error.message) ? error.message : String(error);
    if (isResourceError(error)) throw error;
    logger.error(`Failed to generate hero image for ${filename}: ${msg}`);
    return null;
  }
}

/**
 * Ensure a hero image exists for a photo, regenerate if needed
 */
async function ensureHeroImage(photo, { anchor } = {}) {
  if (photo.hero_path) {
    const isValid = await isRenditionValid(photo.hero_path);
    // A readable rendition cut at another focal point is stale too (issue
    // 1737). A caller that does not know the event's anchor (undefined)
    // keeps whatever is stored; a NULL hero_anchor is the pre-258 centre crop.
    const anchorMatches = anchor === undefined
      || normalizeHeroAnchor(photo.hero_anchor) === normalizeHeroAnchor(anchor);
    if (isValid && anchorMatches) {
      return photo.hero_path;
    }
    logger.warn(isValid
      ? `Hero image for photo ${photo.id} was cut at another focal point, regenerating...`
      : `Invalid hero image detected for photo ${photo.id}, regenerating...`);
  }

  // Per anchor: a request for the new focal point must not join a flight that
  // is still cutting the old one and be handed that rendition.
  photo = await withSourceVersion(photo);
  const flight = `${flightKey('hero', photo)}:${anchor === undefined ? 'stored' : normalizeHeroAnchor(anchor)}`;
  return singleFlight(flight, () => withLazyDerivative(photo, () => regenerateHeroImage(photo, anchor)));
}

// The rendition of a previous focal point is a different file (see
// heroRenditionName); once the row points at the new one, drop it. Deleting
// only what the row pointed at means a concurrent flight for another anchor
// loses nothing it still needs.
async function dropSupersededHero(photo, newHeroPath) {
  if (!photo.hero_path || photo.hero_path === newHeroPath) return;
  // Managed hero names derive from the source basename, so another photo
  // row can point at the same key; deleteEventCascade (adminEvents/helpers)
  // makes the same check before it deletes. When in doubt, keep the file.
  try {
    const shared = await db('photos')
      .where({ hero_path: photo.hero_path })
      .whereNot({ id: photo.id })
      .first();
    if (shared) return;
  } catch (e) {
    logger.warn(`Could not check whether hero ${photo.hero_path} is shared; keeping it: ${e.message}`);
    return;
  }
  await getStorage().delete(photo.hero_path).catch(() => {});
}

async function regenerateHeroImage(photo, anchor) {

  let event;
  try {
    event = await db('events').where('id', photo.event_id).first();
  } catch (e) {
    logger.error(`Failed to load event for hero image (photo ${photo.id}): ${e.message}`);
    return null;
  }

  // The route passes the anchor it authorised against; anyone else gets the
  // event's. Stored alongside hero_path so the next request can tell whether
  // the file still matches the event.
  const heroAnchor = normalizeHeroAnchor(anchor !== undefined ? anchor : event?.hero_image_anchor);

  // External sources never reach the managed backend, so resolvePhotoStorageKey
  // returns null for them by design — and this function used to feed that null
  // straight to withLocalCopy, which throws, so the hero route fell back to
  // redirecting at the full original. #1078 fixed exactly this for
  // ensurePreviewImage and nobody carried it across; it only became visible
  // when the Story hero started asking for hero_url instead of the original
  // (#1166), which on a reference-mode gallery quietly changed nothing.
  const source = await renditionSource(event, photo);

  let newHeroPath;
  if (source.external) {
    // Mirrors the external branch in ensurePreviewImage: a direct fs read off
    // the mount, so no withLocalCopy, and a per-photo outputBasename so two
    // events referencing the same NAS basename cannot clobber each other.
    let localPath;
    try {
      localPath = resolvePhotoFilePath(event, photo);
    } catch (e) {
      logger.error(`Failed to resolve external file for hero image (photo ${photo.id}): ${e.message}`);
      return null;
    }
    const sourceBasename = path.basename(photo.external_relpath || photo.filename || `photo-${photo.id}`);
    newHeroPath = await renderExternal(localPath, sourceBasename, source => generateHeroImage(source, {
      regenerate: true,
      outputBasename: derivativeBasename(`ext${photo.id}_${versionTag(photo)}${sourceBasename}`),
      anchor: heroAnchor,
    }));
    if (newHeroPath) {
      if (!await publishPhotoDerivative(photo, newHeroPath, { hero_path: newHeroPath, hero_anchor: heroAnchor })) return null;
      await dropSupersededHero(photo, newHeroPath);
    }
    return newHeroPath;
  }

  const sourceKey = source.key;
  if (!sourceKey) {
    // Reference-mode event holding a row with no source_origin: the mode falls
    // back to the event's and resolvePhotoStorageKey returns null. Honour the
    // null-on-failure contract rather than feeding it to withLocalCopy.
    logger.warn(`No managed storage key for hero image (photo ${photo.id}); skipping generation`);
    return null;
  }

  newHeroPath = await withLocalCopy(sourceKey, async (localPath) => {
    const proc = await withProcessableImage(localPath, sourceKey);
    try {
      const name = await ownDerivativeName(photo, proc.outputBasename || path.basename(localPath));
      return await generateHeroImage(proc.path, { regenerate: true, outputBasename: derivativeBasename(name), anchor: heroAnchor });
    } finally {
      await proc.cleanup();
    }
  });

  if (newHeroPath) {
    if (!await publishPhotoDerivative(photo, newHeroPath, { hero_path: newHeroPath, hero_anchor: heroAnchor })) return null;
    await dropSupersededHero(photo, newHeroPath);

    logger.info(`Regenerated hero image for photo ${photo.id}`);
    return newHeroPath;
  }

  return null;
}

/**
 * Generate a lightbox preview image (#492).
 *
 * Aspect-preserving downscale (`fit: 'inside'`) capped at
 * DEFAULT_PREVIEW_LONG_EDGE. Distinct from generateHeroImage:
 *   - hero  → 1920x1080 cover-cropped (gallery hero header banner)
 *   - preview → ≤1920px long edge, aspect preserved (lightbox tile)
 *
 * Output to `previews/preview_<filename>` so an admin who flips the
 * setting back off can wipe the folder cleanly without touching
 * thumbnails or heroes.
 *
 * ENCODING follows the source, it is not always JPEG. JPEG has no alpha
 * channel and no second frame, so encoding everything as JPEG flattened a
 * transparent PNG onto a solid background and reduced an animated GIF to its
 * first frame — for every consumer of this tier: the lightbox, the slideshow,
 * admin previews, face avatars. Sources with alpha or more than one page are
 * encoded as WebP instead, which carries both and is still far smaller than
 * the original.
 *
 * The output extension is rewritten to match what was actually written.
 * Previously the source basename was kept verbatim, so a PNG source produced
 * `preview_foo.png` holding JPEG bytes — harmless while the route hard-coded
 * image/jpeg, and actively wrong now that the encoding varies. Old keys keep
 * working: they are still JPEG and still served as such.
 */
async function generatePreviewImage(imagePath, options = {}) {
  const filename = options.outputBasename || path.basename(imagePath);
  // Non-default tiers get their own key so they cannot collide with the
  // canonical preview the DB column points at.
  const widthTag = options.longEdge && options.longEdge !== DEFAULT_PREVIEW_LONG_EDGE
    ? `w${options.longEdge}_`
    : '';
  const storage = getStorage();

  // Probed BEFORE the key is built: the extension has to match the encoding,
  // and the encoding depends on what the source turns out to be.
  let probe;
  try {
    probe = await sharp(imagePath, { interactive: options.interactive }).metadata();
  } catch (error) {
    const msg = (error && error.message) ? error.message : String(error);
    if (isResourceError(error)) throw error;
    logger.error(`Failed to read metadata for preview of ${filename}: ${msg}`);
    return null;
  }
  const isAnimated = (probe.pages || 1) > 1;
  const needsWebp = isAnimated || probe.hasAlpha === true;

  const base = filename.replace(/\.[^./\\]+$/, '');
  const previewFilename = `preview_${widthTag}${base}.${needsWebp ? 'webp' : 'jpg'}`;
  const previewRelKey = path.posix.join('previews', previewFilename);

  // No delete on `options.regenerate` and none in the catch below — see
  // generateHeroImage; the reasoning (#1129, #1020) is identical.

  try {
    const metadata = probe;
    if (!metadata.width || !metadata.height) {
      throw new Error('Invalid image metadata - file may be incomplete');
    }

    const longEdge = options.longEdge || DEFAULT_PREVIEW_LONG_EDGE;
    const quality = options.quality || DEFAULT_PREVIEW_QUALITY;

    let sharpInstance = sharp(imagePath, {
      // Set by the on-demand tier routes: refused, not queued, under a flood.
      interactive: options.interactive,
      limitInputPixels: 268402689, // ~16k x 16k max
      sequentialRead: true,
      failOn: 'none',
      // Without this an animated source is opened as its first frame only, and
      // every later frame is discarded before the resize ever sees it.
      // limitInputPixels still applies, and sharp counts an animated input as
      // width x (height x pages) — so a pathological GIF is rejected rather
      // than decoded, and the caller falls back to the original.
      animated: isAnimated,
    });

    // EXIF orientation (#1185). Guarded here and not in the thumbnail/hero
    // generators because this one DOES open multi-frame sources with
    // `animated: true` above, and `.rotate()` would flatten them to a single
    // frame — trading an animation for an orientation.
    //
    // Which leaves one corner unsolved: a multi-frame source that also carries
    // an orientation tag keeps its raw orientation here while the thumbnail
    // and the stored dimensions describe the rotated one. GIF has no EXIF at
    // all and animated WebP effectively never sets it, so this is a real gap
    // rather than a common one, and closing it properly means rotating frame
    // by frame rather than dropping the animation.
    if (!isAnimated) {
      sharpInstance = sharpInstance.rotate();
    } else if (metadata.orientation > 1 && metadata.orientation <= 8) {
      // The frames stay unrotated, so keep the Orientation tag (and nothing
      // else from the EXIF) as the viewer's only hint.
      sharpInstance = sharpInstance.withExif({ IFD0: { Orientation: String(metadata.orientation) } });
    }

    // Metadata is stripped by sharp's default; colour as in generateThumbnail.
    if (metadata.hasProfile) sharpInstance = sharpInstance.withIccProfile('srgb', { attach: false });

    // fit: 'inside' + withoutEnlargement keeps small originals at
    // their native size (no upscaling artefacts) and shrinks larger
    // ones until both dimensions fit inside longEdge×longEdge.
    sharpInstance = sharpInstance.resize(longEdge, longEdge, {
      withoutEnlargement: true,
      fit: 'inside',
    });

    sharpInstance = needsWebp
      ? sharpInstance.webp({ quality })
      : sharpInstance.jpeg({ quality, progressive: true, mozjpeg: true });

    const buffer = await sharpInstance.toBuffer();
    if (!buffer || buffer.length === 0) {
      throw new Error('Generated preview image is empty');
    }

    await publishDerivative(() => storage.put(previewRelKey, buffer, {
      contentType: needsWebp ? 'image/webp' : 'image/jpeg',
    }), previewRelKey);

    logger.info(`Generated preview image for ${filename} → ${previewRelKey}`);
    return previewRelKey;
  } catch (error) {
    const msg = (error && error.message) ? error.message : String(error);
    if (isResourceError(error)) throw error;
    logger.error(`Failed to generate preview image for ${filename}: ${msg}`);
    // A write the storage backend could not take is not a photo that has no
    // preview (issue 1785): null would send the guest to the original and
    // mark a face scan failed for good. Callers retry or answer 503.
    if (isStorageUnavailableError(error)) throw error;
    return null;
  }
}

/**
 * Storage keys for every responsive tier of a photo (#1095).
 *
 * Tiers live outside photos.preview_path deliberately — that column owns the
 * canonical rendition — but that also means nothing else knows they exist.
 * Delete, bulk-delete, archive and regenerate all operate on preview_path
 * alone, so without this the tiers survive their own photo: orphaned on disk
 * forever after a delete, and served stale forever after a regenerate.
 *
 * Derived rather than tracked: the key scheme is deterministic, so there is
 * nothing to keep in sync and no migration.
 */
function previewTierKeys(photo) {
  if (!photo) return [];
  return PREVIEW_WIDTHS
    .filter((w) => w !== DEFAULT_PREVIEW_LONG_EDGE)
    .flatMap((w) => previewTierKeyCandidates(photo, w));
}

/**
 * The output basename every preview tier of a photo is written under.
 *
 * ALWAYS scoped by photo id, managed rows included. Basenames are not unique
 * across events — two galleries can each hold an IMG_0001.jpg — and because a
 * tier is served straight from a cache hit without re-reading the source, a
 * collision hands one gallery's photo to another. Scoping by id is what makes
 * the cache safe to trust; it is not a tidiness choice.
 */
function previewTierBasename(photo, { legacyTag = null } = {}) {
  const isExternal = isExternalSource(photo);
  const sourceBasename = path.basename(
    (isExternal ? (photo.external_relpath || photo.filename) : photo.path) || `photo-${photo.id}`
  );
  // An external tier carries its source's version (see sourceVersion), so a
  // tier of the old bytes is never found for the new ones. `legacyTag` (one
  // of legacyVersionTags) is a name tiers had under an earlier key scheme,
  // still read and cleaned up.
  return `p${photo.id}_${legacyTag ?? versionTag(photo)}${sourceBasename}`;
}

/**
 * Every storage key one preview tier of a photo can live under, most likely
 * first.
 *
 * generatePreviewImage rewrites the extension to match the encoding it chose
 * — `.jpg`, or `.webp` for a source with alpha or more than one frame — and
 * which one that is cannot be known without probing the source, which is the
 * work the cache exists to skip. The lookup used to probe a single key that
 * kept the SOURCE extension, so for anything but a lowercase `.jpg` source
 * (`.png`, `.JPG`, `.heic`, RAW) it never matched what had been written: every
 * tier request re-ran Sharp, and cleanup, deriving the same key, never found
 * the files it left behind.
 *
 * The source-extension key stays in the list, last: previews written before
 * the extension rewrite carry it (JPEG bytes under a `.png` name, still
 * served as JPEG), and they have to be found by cleanup as well as lookup.
 */
function previewTierKeyCandidates(photo, width) {
  const outputBasename = previewTierBasename(photo);
  const stem = `preview_w${width}_`;
  const base = outputBasename.replace(/\.[^./\\]+$/, '');
  const keys = [`${stem}${base}.jpg`, `${stem}${base}.webp`];
  const legacy = `${stem}${outputBasename}`;
  if (!keys.includes(legacy)) keys.push(legacy);
  for (const legacyTag of legacyVersionTags(photo)) {
    const unversioned = previewTierBasename(photo, { legacyTag });
    const unversionedBase = unversioned.replace(/\.[^./\\]+$/, '');
    const legacyKeys = [`${stem}${unversionedBase}.jpg`, `${stem}${unversionedBase}.webp`, `${stem}${unversioned}`];
    if (boundedDerivative(photo)) {
      const scoped = unversionedCacheBasename(photo, unversioned, legacyTag).replace(/\.[^./\\]+$/, '');
      legacyKeys.push(`${stem}${scoped}.jpg`, `${stem}${scoped}.webp`);
    }
    for (const k of legacyKeys) if (!keys.includes(k)) keys.push(k);
  }
  if (boundedDerivative(photo)) {
    const scoped = cacheBasename(photo, outputBasename).replace(/\.[^./\\]+$/, '');
    keys.unshift(`${stem}${scoped}.jpg`, `${stem}${scoped}.webp`);
  }
  return keys.map((k) => path.posix.join('previews', k));
}

/**
 * Delete every key, then report what could not be deleted. A missing object
 * is not a failure: both storage backends resolve delete() for it. Anything
 * else (an S3 error, a permission) is logged, and with `strict` thrown once
 * every key has been tried, so a caller that must not report the old tiers
 * as gone (an admin regeneration) can count the photo as failed. Without it
 * the delete stays best-effort: photo delete, trash purge, archive,
 * replacement and rename clean up tiers after the work that matters is done.
 */
async function deleteTierKeys(photo, keys, kind, { strict = false } = {}) {
  const storage = getStorage();
  const results = await Promise.allSettled(keys.map((k) => storage.delete(k)));
  const failed = results.flatMap((r, i) => (r.status === 'rejected' ? [{ key: keys[i], error: r.reason }] : []));
  if (!failed.length) return;
  const message = `Could not delete ${failed.length} ${kind} tier(s) of photo ${photo.id}: ${failed[0].error?.message || failed[0].error}`;
  if (strict) throw Object.assign(new Error(message), { failedKeys: failed.map((f) => f.key) });
  logger.warn(message);
}

/** Removal of every responsive tier for a photo; see deleteTierKeys. */
async function deletePreviewTiers(photo, options) {
  photo = await withSourceVersion(photo);
  await deleteTierKeys(photo, previewTierKeys(photo), 'preview', options);
}

/**
 * Thumbnail storage keys for every responsive tier of a photo (#1095).
 * Mirrors previewTierKeys — see there for why they are derived rather than
 * tracked.
 *
 * Every width is listed, the canonical one included, and deliberately: which
 * width is canonical depends on the thumbnail_width setting, so on a
 * 600-configured install it is w300 that exists as a tier file. Reading the
 * setting here would make the whole cleanup path async for no gain — deleting
 * a key that was never written is already a no-op, so the inclusive
 * list is both simpler and the one that cannot strand a file.
 */
function thumbnailTierKeys(photo) {
  if (!photo) return [];
  const isExternal = isExternalSource(photo);
  const sourceBasename = path.basename(
    (isExternal ? (photo.external_relpath || photo.filename) : photo.path) || `photo-${photo.id}`
  );
  // The untagged name too: tiers cut before the row had a point.
  const names = [...new Set([`p${photo.id}_${versionTag(photo)}${focalTag(photo)}${sourceBasename}`, `p${photo.id}_${versionTag(photo)}${sourceBasename}`])];
  const basenames = names.flatMap(name => (boundedDerivative(photo) ? [cacheBasename(photo, name), name] : [name]));
  // Tiers written under an earlier version scheme (none, or the size alone).
  for (const legacyTag of legacyVersionTags(photo)) {
    const unversioned = `p${photo.id}_${legacyTag}${sourceBasename}`;
    basenames.push(unversioned);
    if (boundedDerivative(photo)) basenames.push(unversionedCacheBasename(photo, unversioned, legacyTag));
  }
  return THUMBNAIL_WIDTHS.flatMap(w => basenames.map(name => path.posix.join('thumbnails', `thumb_w${w}_${name}`)));
}

/**
 * A tier is a cache named after the source basename and recorded nowhere, so
 * one cut from a file the row stopped naming meanwhile (a replacement, whose
 * sweep already ran) would stay in storage under the old name for good. Only
 * freshly generated tiers come through here; a cache hit costs no query.
 */
async function keepTierIfCurrent(photo, key, keysOf, shapeIsCurrent) {
  if (!key) return key;
  try {
    // As its renditions show it: the applied revision while a newer edit is
    // pending, which is what a tier cut for guests shows.
    const current = await require('./photoEdits').renditionView(await db('photos').where({ id: photo.id }).first());
    // The version too, not only the key: the keys of a row include the names
    // its tiers had under an earlier version, and a tier cut while the row
    // still had that version may be of bytes since replaced (issue 2059).
    if (current && keysOf(current).includes(key) && sourceVersion(current) === sourceVersion(photo)
        && (!shapeIsCurrent || await shapeIsCurrent(current))) return key;
  } catch (e) {
    logger.warn(`Could not check whether tier ${key} is current; keeping it: ${e.message}`);
    return key;
  }
  await getStorage().delete(key).catch(() => {});
  return null;
}

/**
 * Are the thumbnail settings still the ones a tier was rendered with?
 *
 * A tier's key carries no settings, so one rendered under the old fit,
 * quality or format and written after "Regenerate thumbnails" had already
 * dropped the tiers of that photo would be served as current (issue 2122).
 * Read after the write, from the database every replica shares: a settings
 * change committed before this read is seen, and one committed after it
 * precedes the regenerate sweep that applies it, which deletes the tier
 * anyway. (A sweep run before the settings are saved applies nothing new:
 * its own renditions are of the old settings too.)
 */
async function thumbnailSettingsUnchanged(settings) {
  const current = await getThumbnailSettings({ strict: true });
  return ['width', 'height', 'fit', 'quality', 'format'].every((field) => current[field] === settings[field]);
}

async function deleteThumbnailTiers(photo, options) {
  photo = await withSourceVersion(photo);
  // The keys carry the focal point: a caller's row without it is read.
  if (!FOCAL_COLUMNS.every((column) => column in photo)) photo = { ...photo, ...(await storedFocal(photo)) };
  await deleteTierKeys(photo, thumbnailTierKeys(photo), 'thumbnail', options);
}

/**
 * A thumbnail at a specific tier width (#1095).
 *
 * Same contract as ensurePreviewImageAtWidth: pure cache, keyed by width,
 * never written to photos.thumbnail_path. The key is scoped by photo id for
 * every source type — basenames are not unique across events, and a tier is
 * served from a cache hit without re-reading the source, so an unscoped key
 * would hand one gallery's photo to another.
 */
async function ensureThumbnailAtWidth(photo, width) {
  if (!width) return ensureThumbnail(photo);
  photo = await withSourceVersion(photo);

  // Against the CONFIGURED canonical width, not the 300 default. An install
  // that set thumbnail_width to 600 already has a 600px thumbnail; generating
  // a w600 tier for it would download the original and run Sharp to produce a
  // byte-equivalent duplicate, once per photo.
  const settings = await getThumbnailSettings();
  const canonicalWidth = settings.width || DEFAULT_THUMBNAIL_WIDTH;
  if (width === canonicalWidth) return ensureThumbnail(photo);

  // Videos never take the tier path. Their thumbnail is a poster frame from
  // videoProcessor, not a resize of the stored file, so the code below would
  // hand the video itself to Sharp — after withLocalCopy has downloaded the
  // whole thing on an S3 backend. Nothing caches that failure, so a crawler
  // walking ?w= over a gallery of videos repeats the download every request.
  if (isVideoPhoto(photo)) {
    return ensureThumbnail(photo);
  }

  // One generation per tier, however many tiles ask for it (#1128, #1020).
  //
  // A grid issues one request per tile simultaneously, and on a cold gallery
  // every one of them misses the stat inside. Without this each would run its
  // own Sharp pass over the same source — and for an external photo, re-read
  // the whole original off the NFS mount to do it. 79 tiles meant 79 decodes
  // of the same file, which is also what made the delete race easy to hit.
  //
  // The stat lives INSIDE the flight so a request that arrives just as the
  // previous flight clears finds the freshly written tier instead of missing
  // on a stale probe and starting another pass.
  return singleFlight(
    flightKey('thumbnail', photo, width),
    () => withLazyDerivative(photo, () => ensureThumbnailTierUnguarded(photo, width, settings, canonicalWidth))
  );
}

async function ensureThumbnailTierUnguarded(photo, width, settings, canonicalWidth) {
  const storage = getStorage();

  let event;
  try {
    event = await db('events').where('id', photo.event_id).first();
  } catch (e) {
    return null;
  }
  if (!event) return null;

  const isExternal = isExternalSource(photo);
  const sourceBasename = path.basename(
    (isExternal ? (photo.external_relpath || photo.filename) : photo.path) || `photo-${photo.id}`
  );
  // Cropped around the same focal point as the canonical one (issue 2377),
  // under a key that names it (focalTag), and kept only while that is still
  // the row's.
  const stored = await storedFocal(photo);
  const focal = focalPointOf(stored);
  const shapeIsCurrent = async (current) => sameFocalPoint(current, stored) && thumbnailSettingsUnchanged(settings);
  const outputBasename = derivativeBasename(`p${photo.id}_${versionTag(photo)}${focalTag(stored)}${sourceBasename}`, { cache: true });
  const key = path.posix.join('thumbnails', `thumb_w${width}_${outputBasename}`);
  // A tier written under an earlier version scheme (none, or the size
  // alone) is still this source's (an in-place edit deletes it along with
  // the versioned ones). A scoped (RAW/video) tier never trusts such a key,
  // and none is trusted for a point: those were all cut around the centre.
  const legacyKeys = derivativeContext.getStore() || focal ? [] : legacyVersionTags(photo)
    .map(tag => path.posix.join('thumbnails', `thumb_w${width}_p${photo.id}_${tag}${sourceBasename}`));

  for (const candidate of [key, ...legacyKeys]) {
    try {
      if (await storage.stat(candidate)) return candidate;
    } catch (e) {
      // Unreachable storage is not a cache miss (issue 1785).
      if (isStorageUnavailableError(e)) throw e;
      // next candidate, then regenerate below
    }
  }

  // Scale the height from the configured aspect ratio rather than forcing a
  // square. Thumbnails are square on a default install, but the settings API
  // accepts any width/height in 50..1000 — and with fit:'cover' a 300x200
  // canonical next to a 600x600 tier are two different crops, so the photo
  // would visibly reframe as the tile size changes.
  const height = Math.round(width * (settings.height / canonicalWidth));

  try {
    // NOT `regenerate: true` (#1128). This path is only reached on a cache
    // MISS, so there is nothing to regenerate — but that flag used to make
    // generateThumbnail open by DELETING the target. Request A publishes the
    // tier, B stats it and heads for storage.get(), and C — still inside
    // generation from its own earlier miss — unlinks the file B is about to
    // open. B's lazy ReadStream then raised an ENOENT nothing was listening
    // for and Node exited.
    //
    // Without the flag the write is a plain put: LocalFsStorage stages to a
    // temp file and renames, which is atomic, so a concurrent reader sees
    // either the old file or the new one and never a hole.
    const source = await renditionSource(event, photo);
    if (source.external) {
      const localPath = resolvePhotoFilePath(event, photo);
      // Through the RAW extraction, like the managed branch below. Without it
      // a RAW on a NAS mount can never have a thumbnail at this width: sharp
      // throws on the original every time, so the tile stays blank rather
      // than being repaired on the next view.
      const proc = await withProcessableImage(localPath, photo.external_relpath || photo.filename);
      try {
        return await keepTierIfCurrent(photo, await generateThumbnail(proc.path, { outputBasename, width, height, settings, interactive: true, focal }),
          thumbnailTierKeys, shapeIsCurrent);
      } finally {
        await proc.cleanup();
      }
    }
    const sourceKey = source.key;
    if (!sourceKey) return null;
    return await keepTierIfCurrent(photo, await withLocalCopy(sourceKey, async (localPath) => {
      const proc = await withProcessableImage(localPath, sourceKey);
      try {
        return await generateThumbnail(proc.path, { outputBasename, width, height, settings, interactive: true, focal });
      } finally {
        await proc.cleanup();
      }
    }), thumbnailTierKeys, shapeIsCurrent);
  } catch (e) {
    logger.warn(`Thumbnail tier w${width} failed for photo ${photo.id}: ${e.message}`);
    // \"Not now\" goes to the caller (503); an image over the limits falls back
    // like any other source that cannot be rendered.
    if (isTransient(e)) throw e;
    return null;
  }
}

/**
 * A preview at a specific tier width (#1095).
 *
 * Deliberately separate from ensurePreviewImage rather than a parameter on it.
 * That function owns photos.preview_path — one column, one canonical rendition
 * — and threading a width through it would either overwrite that column with
 * whatever size was asked for last, or need a column per tier. Extra tiers are
 * pure cache instead: keyed by width, looked up in storage, generated on miss,
 * never written to the row.
 *
 * Returns null on anything unexpected so callers fall back to the default
 * tier, which is always the honest thing to serve.
 */
async function ensurePreviewImageAtWidth(photo, width) {
  if (!width || width === DEFAULT_PREVIEW_LONG_EDGE) return ensurePreviewImage(photo);
  photo = await withSourceVersion(photo);
  return singleFlight(
    flightKey('preview', photo, width),
    () => withLazyDerivative(photo, () => ensurePreviewImageAtWidthUnguarded(photo, width))
  );
}

async function ensurePreviewImageAtWidthUnguarded(photo, width) {
  const storage = getStorage();

  let event;
  try {
    event = await db('events').where('id', photo.event_id).first();
  } catch (e) {
    return null;
  }
  if (!event) return null;

  const outputBasename = derivativeBasename(previewTierBasename(photo), { cache: true });

  // Cache hit: nothing to do. This is the common path once a gallery has been
  // browsed at a given size. Every key the tier can have been written under
  // is probed — see previewTierKeyCandidates for why there is more than one.
  // A RAW tier never trusts a previous source's legacy, unversioned key.
  const cacheCandidates = derivativeContext.getStore() ? ['jpg', 'webp'].map(extension =>
    path.posix.join('previews', `preview_w${width}_${outputBasename.replace(/\.[^.]+$/, '')}.${extension}`)) : previewTierKeyCandidates(photo, width);
  for (const key of cacheCandidates) {
    try {
      if (await storage.stat(key)) return key;
    } catch (e) {
      // Unreachable storage is not a cache miss (issue 1785).
      if (isStorageUnavailableError(e)) throw e;
      // fall through to the next candidate, then regenerate
    }
  }

  try {
    const source = await renditionSource(event, photo);
    if (source.external) {
      const localPath = resolvePhotoFilePath(event, photo);
      const sourceName = photo.external_relpath || photo.filename;
      return await keepTierIfCurrent(photo, await renderExternal(localPath, sourceName, source => generatePreviewImage(source, {
        regenerate: true, outputBasename, longEdge: width, interactive: true,
      })), previewTierKeys);
    }
    const sourceKey = source.key;
    if (!sourceKey) return null;
    return await keepTierIfCurrent(photo, await withLocalCopy(sourceKey, async (localPath) => {
      const proc = await withProcessableImage(localPath, sourceKey);
      try {
        // outputBasename, not proc.outputBasename: the RAW path returns the
        // source basename, which would drop the photo-id scoping above and
        // reintroduce the cross-gallery collision.
        return await generatePreviewImage(proc.path, {
          regenerate: true,
          outputBasename,
          longEdge: width,
          interactive: true,
        });
      } finally {
        await proc.cleanup();
      }
    }), previewTierKeys);
  } catch (e) {
    logger.warn(`Preview tier w${width} failed for photo ${photo.id}: ${e.message}`);
    // \"Not now\" goes to the caller (503); an image over the limits falls back
    // like any other source that cannot be rendered.
    if (isTransient(e)) throw e;
    return null;
  }
}

/**
 * Lazy-generate the preview image for a photo if missing or invalid.
 * Returns the storage key or null on failure (callers fall back to
 * the original URL so the lightbox never shows a broken image).
 *
 * Handles both managed photos (via the storage backend, possibly S3) and
 * external/reference photos (#1078 — sourced from a local mount outside the
 * managed storage tree). Externals used to have no branch here at all:
 * resolvePhotoStorageKey returns null for them by design, that null reached
 * withLocalCopy, and the throw put every lightbox open back on the full-size
 * original — the exact cost the preview tier (#492) exists to avoid.
 */
async function ensurePreviewImage(photo, { force = false } = {}) {
  if (!force && photo.preview_path) {
    const ok = await isRenditionValid(photo.preview_path);
    if (ok) return photo.preview_path;
    logger.warn(`Invalid preview detected for photo ${photo.id}, regenerating…`);
  }

  photo = await withSourceVersion(photo);
  return singleFlight(flightKey('preview', photo), () => withLazyDerivative(photo, () => regeneratePreviewImage(photo)), { force });
}

async function regeneratePreviewImage(photo) {

  let event;
  try {
    event = await db('events').where('id', photo.event_id).first();
  } catch (e) {
    const msg = (e && e.message) ? e.message : String(e);
    logger.error(`Failed to load event for preview (photo ${photo.id}): ${msg}`);
    return null;
  }
  if (!event) {
    logger.error(`ensurePreviewImage: event ${photo.event_id} not found for photo ${photo.id}`);
    return null;
  }

  const source = await renditionSource(event, photo);

  let newPreviewPath;
  if (source.external) {
    // Mirrors ensureThumbnail's external branch: the source is a direct fs
    // read off the mount, so no withLocalCopy. The per-photo outputBasename
    // keeps two events that reference the same NAS basename from clobbering
    // each other's preview.
    let localPath;
    try {
      localPath = resolvePhotoFilePath(event, photo);
    } catch (e) {
      logger.error(`Failed to resolve external file for preview (photo ${photo.id}): ${e.message}`);
      return null;
    }
    const sourceBasename = path.basename(photo.external_relpath || photo.filename || `photo-${photo.id}`);
    const outputBasename = derivativeBasename(`ext${photo.id}_${versionTag(photo)}${sourceBasename}`);
    logger.info(`Ensuring preview for external photo ${photo.id} from ${localPath}`);
    newPreviewPath = await renderExternal(localPath, sourceBasename, source => generatePreviewImage(source, { regenerate: true, outputBasename }));
  } else {
    const sourceKey = source.key;
    if (!sourceKey) {
      // Reference-mode event holding a row with no source_origin: the mode
      // falls back to the event's and resolvePhotoStorageKey returns null.
      // Honour the documented null-on-failure contract instead of feeding
      // null into withLocalCopy, which throws out of this function.
      logger.warn(`No managed storage key for preview (photo ${photo.id}); skipping preview generation`);
      return null;
    }
    newPreviewPath = await withLocalCopy(sourceKey, async (localPath) => {
      const proc = await withProcessableImage(localPath, sourceKey);
      try {
        const name = await ownDerivativeName(photo, proc.outputBasename || path.basename(localPath));
        return await generatePreviewImage(proc.path, { regenerate: true, outputBasename: derivativeBasename(name) });
      } finally {
        await proc.cleanup();
      }
    });
  }

  if (newPreviewPath) {
    if (!await publishPhotoDerivative(photo, newPreviewPath, { preview_path: newPreviewPath })) return null;
    return newPreviewPath;
  }

  return null;
}

// The capture tags in the order extractCaptureDate prefers them, each with
// the EXIF offset tag that belongs to it (exifr names 0x9004 CreateDate).
const CAPTURE_DATE_TAGS = [
  ['DateTimeOriginal', 'OffsetTimeOriginal'],
  ['CreateDate', 'OffsetTimeDigitized'],
  ['DateTimeDigitized', 'OffsetTimeDigitized'],
  ['ModifyDate', 'OffsetTime'],
];

// exifr's own date reviver (exifr/src/dicts/tiff-revivers.mjs), applied here
// because the tags are read raw: the camera clock read in the server's zone.
function reviveExifDate(string) {
  const [year, month, day, hours, minutes, seconds] = string.trim().split(/[-: ]/g).map(Number);
  const date = new Date(year, month - 1, day);
  if (!Number.isNaN(hours) && !Number.isNaN(minutes) && !Number.isNaN(seconds)) {
    date.setHours(hours);
    date.setMinutes(minutes);
    date.setSeconds(seconds);
  }
  return Number.isNaN(+date) ? string : date;
}

// The EXIF text as the camera wrote it, 'YYYY-MM-DDTHH:MM:SS' plus the
// recorded '+HH:MM' offset when there is one; null when it is not a full
// date-time (blank fields, a date alone).
function exifWallClock(raw, offset) {
  const m = /^(\d{4})[:-](\d{2})[:-](\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(String(raw).trim());
  if (!m) return null;
  const off = typeof offset === 'string' && /^[+-]\d{2}:\d{2}$/.test(offset.trim()) ? offset.trim() : '';
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${off}`;
}

/**
 * Read a photo's capture time from EXIF (issue 2305).
 *
 * { capturedAt, wall }: capturedAt is the instant stored in captured_at
 * (the camera clock read in the server's zone, as before); wall is the
 * camera clock itself, as written (exifWallClock), for captured_at_wall.
 * That instant cannot always give it back: a time in the zone's
 * spring-forward gap moves an hour, and a later TZ change shifts them all.
 * Both null when the file carries no usable date. null when the file could
 * not be read at all, like photoExif.extractPhotoExif. Never throws.
 */
async function extractCapture(imagePath) {
  let exif;
  try {
    // Raw values: the revived Date has already lost the camera digits.
    exif = await parseExif(imagePath, {
      pick: CAPTURE_DATE_TAGS.flat(),
      reviveValues: false,
    });
  } catch (error) {
    logger.debug(`Could not extract EXIF date from ${path.basename(imagePath)}:`, error.message);
    return error && error.code ? null : { capturedAt: null, wall: null };
  }
  const none = { capturedAt: null, wall: null };
  if (!exif) return none;

  const [tag, offsetTag] = CAPTURE_DATE_TAGS.find(([name]) => exif[name]) || [];
  if (!tag) return none;
  const raw = exif[tag];
  const captureDate = typeof raw === 'string' ? reviveExifDate(raw) : raw;
  const wall = typeof raw === 'string' ? exifWallClock(raw, exif[offsetTag]) : null;

  if (captureDate instanceof Date) {
    const now = new Date();
    const minDate = new Date('1990-01-01');
    if (captureDate > minDate && captureDate <= now) {
      return { capturedAt: captureDate, wall };
    }
  }
  if (typeof captureDate === 'string') {
    const parsed = new Date(captureDate);
    if (!isNaN(parsed.getTime())) {
      return { capturedAt: parsed, wall };
    }
  }
  return none;
}

/**
 * Extract capture date from EXIF metadata
 */
async function extractCaptureDate(imagePath) {
  const capture = await extractCapture(imagePath);
  return capture ? capture.capturedAt : null;
}

/** The captured_at_wall column for an ingest path ('' = read, none; no column when unreadable). */
function captureWallColumn(capture) {
  return capture ? { captured_at_wall: capture.wall || '' } : {};
}

/**
 * The MIME types resizeToBox re-encodes IN KIND. Everything else either comes
 * back untouched (heif/heic) or falls to its JPEG else-branch — correct for a
 * caller that re-labels its output, wrong for one that keeps the original
 * filename and Content-Type, as the download routes do. Lives here, beside the
 * branching it describes, so adding a format to one is not a silent no-op in
 * the other.
 */
const RESIZE_PRESERVES_FORMAT = new Set([
  'image/jpeg', 'image/png', 'image/webp', 'image/gif',
]);

/**
 * Downscale to fit inside a box, for the download-resolution feature (#858).
 *
 * `fit: 'inside'` + `withoutEnlargement` is exactly the "up to" semantic the
 * requester asked for on #858: the box is a maximum, aspect ratio is kept
 * (so a 3:2 box leaves a 4:3 photo slightly smaller than the box on one
 * edge), and an image already smaller than the box is returned untouched
 * rather than upscaled into mush.
 *
 * Takes and returns a Buffer so callers can chain resize → watermark without
 * a tmp file. Returns the input unchanged when `box` is null ('original').
 * On a corrupt/undecodable source it logs and returns the input, because
 * failing a download outright is worse than serving the full size. It throws
 * only an image-worker refusal (IMAGE_* code): the server's image limits, or
 * a worker that is busy or unavailable, which the route answers as such.
 */
async function resizeToBox(inputBuffer, box, options = {}) {
  if (!box || !box.width || !box.height) return inputBuffer;
  // RAW, for the same reason as HEIC below, but decided on the name because
  // the bytes cannot be trusted to give the answer. Most RAW makes sharp throw
  // and lands in the catch, which returns the input — the accident this makes
  // deliberate. The one that does not is the danger: a RAW that libvips' TIFF
  // loader happens to open falls through to the JPEG branch and ships JPEG
  // bytes under a .arw name with a RAW mime, a file no converter will open.
  if (options.sourceName && isRawFilename(options.sourceName)) return inputBuffer;
  try {
    const probe = sharp(inputBuffer, { limitInputPixels: 268402689, failOn: 'none' });
    const metadata = await probe.metadata();
    // Animated sources must be re-opened with `animated: true`, otherwise
    // sharp keeps only the first frame and the download silently loses its
    // animation. `.rotate()` would flatten an animated source, so it is
    // applied only to stills (where EXIF orientation actually exists).
    const animated = (metadata.pages || 1) > 1;

    // Already inside the box — hand back the original bytes rather than
    // re-encoding, which would only cost quality and CPU. Measured on the
    // dimensions the output would have: a still is rotated below, so for
    // EXIF orientation 5-8 its width and height are transposed — a raw
    // 2000x1000 tagged 6 (shown as 1000x2000) would otherwise "fit" a
    // 2048x1024 box and come back twice as tall as asked (issue 1639). An
    // animation is never rotated, so its raw dimensions are the ones that
    // count. metadata.height of an animation spans every frame; pageHeight
    // is one frame.
    const fit = animated
      ? { width: metadata.width, height: metadata.pageHeight || metadata.height }
      : orientedDimensions(metadata);
    if (fit.width && fit.height && fit.width <= box.width && fit.height <= box.height) {
      return inputBuffer;
    }

    const format = (metadata.format || '').toLowerCase();
    const image = animated
      ? sharp(inputBuffer, { limitInputPixels: 268402689, failOn: 'none', animated: true })
      : probe.rotate();

    // A download keeps the photo's EXIF, XMP and IPTC (issue 1649): the
    // photographer's Artist and Copyright belong on the file the guest takes
    // away, and the original — the default download — ships with them anyway.
    // sharp strips everything unless told otherwise, and this path used to
    // leave it at that. Only the renditions (thumbnails, previews, heroes)
    // strip on purpose. keepMetadata() after rotate() resets the Orientation
    // tag to 1, so the corrected pixels are not rotated a second time.
    let pipeline = image
      .resize(box.width, box.height, { fit: 'inside', withoutEnlargement: true })
      .keepMetadata();

    // Re-encode in the SOURCE format. The download routes keep the original
    // filename and mime type, so emitting JPEG for a .gif would ship
    // mislabelled bytes. GIF is an accepted upload format.
    //
    // HEIC/HEIF is the exception: sharp builds generally cannot ENCODE it, and
    // the browser can't display the original anyway (see originalNeedsPreview
    // in gallery.js). Rather than emit JPEG bytes under a .heic name, leave
    // those downloads at original size — correct-but-larger beats
    // mislabelled-and-broken.
    if (format === 'heif' || format === 'heic') {
      return inputBuffer;
    }
    if (format === 'png') {
      pipeline = pipeline.png({ compressionLevel: 6 });
    } else if (format === 'webp') {
      pipeline = pipeline.webp({ quality: options.quality || 90 });
    } else if (format === 'gif') {
      pipeline = pipeline.gif();
    } else {
      pipeline = pipeline.jpeg({ quality: options.quality || 90, mozjpeg: true });
    }
    return await pipeline.toBuffer();
  } catch (e) {
    logger.warn(`resizeToBox failed (${box.width}x${box.height}), serving original: ${e.message}`);
    // \"Not now\" goes to the caller (503); an image over the limits falls back
    // like any other source that cannot be rendered.
    if (isTransient(e)) throw e;
    return inputBuffer;
  }
}

/**
 * Decode once and generate multiple responsive thumbnail tiers (plus optional
 * fused ThumbHash) inside the isolated `sharpWorker` process, falling back to
 * sequential `generateThumbnail` per width if `sharp.multiTier` is unavailable.
 */
async function generateThumbnailTiers(imagePath, widths = THUMBNAIL_WIDTHS, options = {}) {
  const uniqueWidths = [...new Set(widths.filter((w) => Number.isInteger(w) && w > 0))];
  if (!uniqueWidths.length) return [];
  const storage = getStorage();
  const sourceBasename = path.basename(imagePath);
  const outputBasename = options.outputBasename || sourceBasename;
  const settings = options.settings || await getThumbnailSettings();
  const canonicalWidth = settings.width || DEFAULT_THUMBNAIL_WIDTH;
  const tierKey = (w) => path.posix.join('thumbnails', `thumb_${w !== canonicalWidth ? `w${w}_` : ''}${outputBasename}`);

  let focal = options.focal;
  if (
    typeof sharp.multiTier === 'function'
    && (settings.fit === 'inside' || settings.fit === 'cover')
    && ['jpeg', 'png', 'webp'].includes(settings.format)
  ) {
    let multiRes = null;
    try {
      if (focal === undefined && options.meta) {
        focal = await detectFocalPoint(imagePath, { interactive: options.interactive });
        options.meta.focal = focal;
      }
      let focalWindow = null;
      if (settings.fit === 'cover' && focal) {
        const metadata = await sharp(imagePath, { interactive: options.interactive }).metadata();
        const { width: orientedWidth, height: orientedHeight } = orientedDimensions(metadata);
        focalWindow = focalCoverWindow(orientedWidth, orientedHeight, canonicalWidth, settings.height, focal);
      }
      const tiers = uniqueWidths.map((w) => ({
        width: w,
        height: Math.round(w * (settings.height / canonicalWidth)),
        fit: settings.fit,
        format: settings.format,
        quality: Math.max(1, Math.min(100, settings.quality || DEFAULT_THUMBNAIL_QUALITY)),
      }));
      multiRes = await sharp.multiTier(imagePath, {
        options: {
          limitInputPixels: 268402689,
          sequentialRead: true,
          failOn: 'none',
        },
        tiers,
        focalWindow,
        includeThumbHash: Boolean(options.meta),
        interactive: options.interactive,
      });
    } catch (multiErr) {
      if (isResourceError(multiErr)) throw multiErr;
      logger.debug(`Isolated multiTier failed for ${sourceBasename}, falling back to sequential sharp: ${multiErr.message}`);
      multiRes = null;
    }

    if (multiRes && Array.isArray(multiRes.tiers) && multiRes.tiers.length === uniqueWidths.length) {
      const keys = [];
      for (let i = 0; i < uniqueWidths.length; i += 1) {
        const buf = multiRes.tiers[i]?.data;
        if (!buf || buf.length === 0) throw new Error(`Empty thumbnail tier for width ${uniqueWidths[i]}`);
        const relKey = tierKey(uniqueWidths[i]);
        if (options.stillCurrent && !(await options.stillCurrent())) return keys;
        await publishDerivative(() => storage.put(relKey, buf, { contentType: contentTypeFor(settings.format) }), relKey);
        keys.push(relKey);
      }
      if (options.meta) {
        options.meta.thumbHash = multiRes.thumbHash
          || (multiRes.tiers[0]?.data ? await require('./thumbHash').computeThumbHash(multiRes.tiers[0].data) : null);
      }
      return keys;
    }
  }

  const keys = [];
  for (const width of uniqueWidths) {
    const height = Math.round(width * (settings.height / canonicalWidth));
    keys.push(await generateThumbnail(imagePath, { ...options, ...(focal !== undefined ? { focal } : {}), width, height, settings }));
  }
  return keys;
}

module.exports = {
  getThumbnailSettings,
  orientedDimensions,
  hasOrientationTransform,
  ensurePreviewImageAtWidth,
  ensureThumbnailAtWidth,
  thumbnailTierKeys,
  deleteThumbnailTiers,
  previewTierKeys,
  deletePreviewTiers,
  sourceVersion,
  PREVIEW_WIDTHS,
  THUMBNAIL_WIDTHS,
  normalizeTierWidth,
  resizeToBox,
  RESIZE_PRESERVES_FORMAT,
  generateThumbnail,
  generateThumbnailTiers,
  detectFocalPoint,
  isThumbnailValid: isRenditionValid,
  ensureThumbnail,
  queueVideoThumbnail,
  stopVideoThumbnailQueue,
  startVideoThumbnailQueue,
  videoThumbnailMaxSourceBytes,
  VIDEO_THUMBNAIL_FAILURE_COOLDOWN_MS,
  VIDEO_THUMBNAIL_TRANSIENT_COOLDOWN_MS,
  VIDEO_THUMBNAIL_CONCURRENCY,
  videoPlaceholderImage,
  generateVideoPlaceholder,
  generateHeroImage,
  ensureHeroImage,
  renditionSource,
  generatePreviewImage,
  isPreviewValid: isRenditionValid,
  ensurePreviewImage,
  extractCaptureDate,
  extractCapture,
  captureWallColumn,
  withLocalCopy,
  isLocalCopyPath,
  isRawFilename,
  originalNeedsPreview,
  extractRawPreview,
  withProcessableImage,
  withRawContainerTags,
  withAllowedMetadata,
  withSourceMetadata,
  heifStandIn,
  prefixedBasename,
  RAW_EXTENSIONS,
  DEFAULT_THUMBNAIL_WIDTH,
  DEFAULT_THUMBNAIL_HEIGHT,
};
