'use strict';

/**
 * Pure-JS high-performance ZIP builder and HTTP streaming ZIP writer.
 *
 * Uses Node's native C/SIMD `zlib.crc32()`, direct ZIP/ZIP64 binary framing,
 * a single reused I/O buffer, and smart per-entry STORE vs. DEFLATE selection
 * so already-compressed photos and videos are never needlessly re-compressed.
 *
 * Local-filesystem builds (`LocalFsStorage` or external file paths) and
 * rendered in-memory Buffers use `buildZipFile` / `createZipStream`; S3 streams
 * and transformed/quota-limited paths fall back cleanly to `archiver`.
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const zlib = require('zlib');
const logger = require('./logger');
const { uniquifyZipNames } = require('./filenameSanitizer');

// ZIP format signatures (APPNOTE 6.3.x)
const SIG_LFH = 0x04034b50;
const SIG_DD = 0x08074b50;
const SIG_CFH = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const SIG_ZIP64_EOCD_LOC = 0x07064b50;

const ZIP64_EXTRA_ID = 0x0001;
const ZIP64_U32_LIMIT = 0xffffffff;
const ZIP64_U16_LIMIT = 0xffff;

const MIN_VERSION_STORE = 10;
const MIN_VERSION_DEFLATE_OR_DD = 20;
const MIN_VERSION_ZIP64 = 45;
// Unix (3) in high byte, ZIP spec 4.5 (45) in low byte.
const VERSION_MADE_BY_UNIX = (3 << 8) | 45;

const FLAG_DATA_DESCRIPTOR = 0x0008;
const FLAG_UTF8 = 0x0800;

const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;

// (((S_IFREG | 0o644) << 16) | S_DOS_A)
const EXT_FILE_ATTR_FILE = 0x81a40020;

// 1980-01-01 00:00:00 UTC in MS-DOS packed format.
const DOS_MIN = 0x00210000;
// 2043-12-31 23:59:58 UTC in MS-DOS packed format (matches compress-commons).
const DOS_MAX = 2141175677;
// 2044-01-01T00:00:00Z in Unix epoch milliseconds.
const DOS_MAX_EPOCH_MS = 2335219200000;

const DEFAULT_FILE_BUFFER_SIZE = 256 * 1024;
const MIN_BUFFER_SIZE = 16 * 1024;
const MAX_BUFFER_SIZE = 4 * 1024 * 1024;
const DEFLATE_OVERHEAD_MARGIN = 16 * 1024 * 1024;

const DEFAULT_STREAM_CHUNK_SIZE = 65536;
const DEFAULT_MAX_PENDING_BUFFER_BYTES = 2 * 1024 * 1024;
// Per-write idle timeout for stalled HTTP clients. Keep this at tens of seconds
// or higher (default 10 min): on steady slow readers (~64 KB/s), OS TCP buffers
// free space in ~256 KB steps, so write callbacks can legitimately be several
// seconds apart.
const DEFAULT_IDLE_TIMEOUT_MS = (() => {
  const n = Number.parseInt(process.env.ZIP_STREAM_IDLE_TIMEOUT_MS, 10);
  return Number.isFinite(n) && n > 0 ? n : 10 * 60 * 1000;
})();

// Extensions whose payloads are already compressed; deflating them again wastes
// CPU for ~0% size reduction.
const PRECOMPRESSED_EXTENSIONS = new Set([
  '.jpg', '.jpeg', '.jpe', '.jfif',
  '.png', '.webp', '.gif', '.avif', '.heic', '.heif', '.jxl',
  '.mp4', '.m4v', '.mov', '.mkv', '.webm', '.avi', '.3gp', '.mts', '.m2ts',
  '.mp3', '.aac', '.m4a', '.ogg', '.opus', '.flac',
  '.zip', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.rar', '.zst', '.br',
  '.pdf', '.docx', '.xlsx', '.pptx', '.odt', '.ods', '.odp',
  '.woff', '.woff2',
]);

const computeCrc32 = (buf, prev = 0) => zlib.crc32(buf, prev) >>> 0;

/**
 * Return true when an archive entry's filename indicates an already-compressed
 * media/archive format that should be stored without DEFLATE.
 */
function shouldStoreEntry(name) {
  if (typeof name !== 'string') return false;
  const ext = path.posix.extname(name).toLowerCase();
  return PRECOMPRESSED_EXTENSIONS.has(ext);
}

/**
 * Return true when `storage` is a local-filesystem backend exposing the public
 * `resolveLocalPath(key)` helper.
 */
function isLocalStorage(storage) {
  return Boolean(
    storage
    && storage.kind?.() === 'local'
    && typeof storage.resolveLocalPath === 'function',
  );
}

/**
 * Return the absolute filesystem path for a storage key on a local-filesystem
 * backend, or `null` for non-local backends or rejected/unsafe keys.
 */
function resolveLocalStorageFile(storage, key) {
  if (!isLocalStorage(storage)) return null;
  try {
    return storage.resolveLocalPath(key);
  } catch {
    return null;
  }
}

/** Convert an optional Date/number into a finite Unix epoch ms or undefined. */
function toDateMs(date) {
  if (date instanceof Date) {
    const ms = date.getTime();
    return Number.isFinite(ms) ? ms : undefined;
  }
  if (typeof date === 'number' && Number.isFinite(date)) return date;
  return undefined;
}

function normalizePathKeepTrailing(filepath) {
  if (filepath === '\\' || filepath === '/') return '/';
  if (filepath.length <= 1) return filepath;

  let prefix = '';
  let rest = filepath;
  if (
    filepath.length > 4
    && filepath[0] === '\\'
    && filepath[1] === '\\'
    && (filepath[2] === '?' || filepath[2] === '.')
    && filepath[3] === '\\'
  ) {
    prefix = '//';
    rest = filepath.slice(2);
  }

  let out = prefix;
  let prevSep = false;
  for (let i = 0; i < rest.length; i += 1) {
    const ch = rest[i];
    if (ch === '/' || ch === '\\') {
      if (!prevSep) {
        out += '/';
        prevSep = true;
      }
    } else {
      out += ch;
      prevSep = false;
    }
  }
  return out;
}

function stripLeadingWordColon(s) {
  let i = 0;
  while (i < s.length) {
    const code = s.charCodeAt(i);
    const isWord = (code >= 48 && code <= 57)
      || (code >= 65 && code <= 90)
      || (code >= 97 && code <= 122)
      || code === 95;
    if (!isWord) break;
    i += 1;
  }
  if (i > 0 && i < s.length && s[i] === ':') {
    return s.slice(i + 1);
  }
  return s;
}

function stripLeadingDotDotOrSlash(s) {
  let cur = s;
  for (;;) {
    if (cur.startsWith('../')) {
      cur = cur.slice(3);
    } else if (cur.startsWith('/')) {
      cur = cur.slice(1);
    } else {
      break;
    }
  }
  return cur;
}

/**
 * Sanitize an archive entry path against traversal, Windows drive prefixes,
 * backslash separators, and null bytes, iterating to a fixed point and
 * collapsing interior `..`/`.` segments safely within the archive root.
 */
function sanitizeZipPath(filepath) {
  if (typeof filepath !== 'string') return '';
  let cur = filepath.replace(/\0/g, '');
  let prev;
  do {
    prev = cur;
    cur = stripLeadingDotDotOrSlash(stripLeadingWordColon(normalizePathKeepTrailing(cur)));
  } while (cur !== prev);

  if (!cur) return '';
  const safeParts = [];
  for (const part of cur.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (safeParts.length > 0) safeParts.pop();
      continue;
    }
    safeParts.push(part);
  }
  if (safeParts.length === 0) return '';
  return safeParts.join('/');
}

function sanitizeAndValidateEntryName(rawName, seenNames = null) {
  if (typeof rawName !== 'string') {
    throw new TypeError('entry name must be a non-empty string value');
  }
  let sanitized = sanitizeZipPath(rawName);
  if (!sanitized) {
    throw new RangeError(`entry name must be a non-empty string value (got "${rawName}")`);
  }
  if (seenNames) {
    sanitized = uniquifyZipNames([sanitized], seenNames)[0];
  }
  const nameBuf = Buffer.from(sanitized, 'utf8');
  if (nameBuf.length > ZIP64_U16_LIMIT) {
    throw new RangeError(`ZIP entry name exceeds 65535 UTF-8 bytes (${nameBuf.length} bytes)`);
  }
  return { name: sanitized, nameBuf };
}

/**
 * Convert a Unix epoch timestamp in milliseconds to packed MS-DOS date/time in
 * UTC, matching `compress-commons/lib/archivers/zip/util.js` `dateToDos`.
 */
function dateMsToDos(ms) {
  if (ms === undefined || ms === null) {
    return dateMsToDos(Date.now());
  }
  if (typeof ms !== 'number' || !Number.isFinite(ms)) {
    throw new RangeError(`Invalid dateMs ${ms}; expected a finite Unix epoch timestamp in milliseconds`);
  }
  if (ms < 0) return DOS_MIN;
  if (ms >= DOS_MAX_EPOCH_MS) return DOS_MAX;

  const d = new Date(Math.floor(ms / 1000) * 1000);
  const year = d.getUTCFullYear();
  if (year < 1980) return DOS_MIN;
  if (year >= 2044) return DOS_MAX;

  const month = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  const hours = d.getUTCHours();
  const minutes = d.getUTCMinutes();
  const seconds = d.getUTCSeconds() >> 1;

  const dosDate = ((year - 1980) << 9) | (month << 5) | day;
  const dosTime = (hours << 11) | (minutes << 5) | seconds;
  return (((dosDate << 16) | dosTime) >>> 0);
}

function validateZipOptions(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  let level = 0;
  if (opts.level !== undefined && opts.level !== null) {
    if (typeof opts.level !== 'number' || !Number.isInteger(opts.level) || opts.level < 0 || opts.level > 9) {
      throw new RangeError(`Invalid compression level ${opts.level}; expected integer in 0..9`);
    }
    level = opts.level;
  }

  let bufferSize = DEFAULT_FILE_BUFFER_SIZE;
  if (opts.bufferSize !== undefined && opts.bufferSize !== null) {
    if (typeof opts.bufferSize !== 'number' || !Number.isFinite(opts.bufferSize) || opts.bufferSize <= 0) {
      throw new RangeError(`Invalid bufferSize ${opts.bufferSize}; expected a positive finite number`);
    }
    bufferSize = Math.floor(Math.min(MAX_BUFFER_SIZE, Math.max(MIN_BUFFER_SIZE, opts.bufferSize)));
  }

  return {
    level,
    store: Boolean(opts.store),
    smartStore: opts.smartStore !== false,
    bufferSize,
    skipMissing: Boolean(opts.skipMissing),
    forceZip64: Boolean(opts.forceZip64),
    signal: opts.signal || null,
    onProgress: typeof opts.onProgress === 'function' ? opts.onProgress : null,
  };
}

function effectiveMethodFor(name, config) {
  if (config.store || config.level === 0) return METHOD_STORE;
  if (config.smartStore && shouldStoreEntry(name)) return METHOD_STORE;
  return METHOD_DEFLATE;
}

function buildLocalFileHeader({
  nameBuf,
  method,
  dosTimeDate,
  useDataDescriptor,
  useZip64,
  crc32 = 0,
  compressedSize = 0,
  uncompressedSize = 0,
}) {
  const flags = FLAG_UTF8 | (useDataDescriptor ? FLAG_DATA_DESCRIPTOR : 0);
  const versionNeeded = useZip64
    ? MIN_VERSION_ZIP64
    : (useDataDescriptor || method === METHOD_DEFLATE ? MIN_VERSION_DEFLATE_OR_DD : MIN_VERSION_STORE);

  // Per APPNOTE 4.3.9.2, when writing a 24-byte ZIP64 Data Descriptor, the
  // LFH MUST include the ZIP64 extended information extra field (0x0001) so
  // streaming extractors know the Data Descriptor carries 8-byte sizes.
  const extraLen = useZip64 ? 20 : 0;
  const buf = Buffer.allocUnsafe(30 + nameBuf.length + extraLen);

  buf.writeUInt32LE(SIG_LFH, 0);
  buf.writeUInt16LE(versionNeeded, 4);
  buf.writeUInt16LE(flags, 6);
  buf.writeUInt16LE(method, 8);
  buf.writeUInt16LE(dosTimeDate & 0xffff, 10);
  buf.writeUInt16LE((dosTimeDate >>> 16) & 0xffff, 12);

  if (useDataDescriptor) {
    buf.writeUInt32LE(0, 14);
    buf.writeUInt32LE(0, 18);
    buf.writeUInt32LE(0, 22);
  } else {
    buf.writeUInt32LE(crc32 >>> 0, 14);
    buf.writeUInt32LE(useZip64 ? ZIP64_U32_LIMIT : compressedSize, 18);
    buf.writeUInt32LE(useZip64 ? ZIP64_U32_LIMIT : uncompressedSize, 22);
  }

  buf.writeUInt16LE(nameBuf.length, 26);
  buf.writeUInt16LE(extraLen, 28);
  nameBuf.copy(buf, 30);

  if (useZip64) {
    const off = 30 + nameBuf.length;
    buf.writeUInt16LE(ZIP64_EXTRA_ID, off);
    buf.writeUInt16LE(16, off + 2);
    buf.writeBigUInt64LE(useDataDescriptor ? 0n : BigInt(uncompressedSize), off + 4);
    buf.writeBigUInt64LE(useDataDescriptor ? 0n : BigInt(compressedSize), off + 12);
  }

  return buf;
}

function buildDataDescriptor(crc32, compressedSize, uncompressedSize, useZip64) {
  if (useZip64) {
    const buf = Buffer.allocUnsafe(24);
    buf.writeUInt32LE(SIG_DD, 0);
    buf.writeUInt32LE(crc32 >>> 0, 4);
    buf.writeBigUInt64LE(BigInt(compressedSize), 8);
    buf.writeBigUInt64LE(BigInt(uncompressedSize), 16);
    return buf;
  }
  const buf = Buffer.allocUnsafe(16);
  buf.writeUInt32LE(SIG_DD, 0);
  buf.writeUInt32LE(crc32 >>> 0, 4);
  buf.writeUInt32LE(compressedSize, 8);
  buf.writeUInt32LE(uncompressedSize, 12);
  return buf;
}

function buildCentralDirectoryAndEocd(records, cdOffset, forceZip64) {
  const chunks = [];
  let cdSize = 0;

  for (const rec of records) {
    const needUncomp64 = forceZip64 || rec.size >= ZIP64_U32_LIMIT;
    const needComp64 = forceZip64 || rec.compressedSize >= ZIP64_U32_LIMIT;
    const needOffset64 = forceZip64 || rec.offset >= ZIP64_U32_LIMIT;
    const extraFieldsCount = (needUncomp64 ? 1 : 0) + (needComp64 ? 1 : 0) + (needOffset64 ? 1 : 0);
    const extraLen = extraFieldsCount > 0 ? 4 + extraFieldsCount * 8 : 0;

    const flags = FLAG_UTF8 | (rec.useDataDescriptor ? FLAG_DATA_DESCRIPTOR : 0);
    const versionNeeded = (rec.useZip64 || extraLen > 0)
      ? MIN_VERSION_ZIP64
      : (rec.useDataDescriptor || rec.method === METHOD_DEFLATE ? MIN_VERSION_DEFLATE_OR_DD : MIN_VERSION_STORE);

    const buf = Buffer.allocUnsafe(46 + rec.nameBuf.length + extraLen);
    buf.writeUInt32LE(SIG_CFH, 0);
    buf.writeUInt16LE(VERSION_MADE_BY_UNIX, 4);
    buf.writeUInt16LE(versionNeeded, 6);
    buf.writeUInt16LE(flags, 8);
    buf.writeUInt16LE(rec.method, 10);
    buf.writeUInt16LE(rec.dosTimeDate & 0xffff, 12);
    buf.writeUInt16LE((rec.dosTimeDate >>> 16) & 0xffff, 14);
    buf.writeUInt32LE(rec.crc32 >>> 0, 16);
    buf.writeUInt32LE(needComp64 ? ZIP64_U32_LIMIT : rec.compressedSize, 20);
    buf.writeUInt32LE(needUncomp64 ? ZIP64_U32_LIMIT : rec.size, 24);
    buf.writeUInt16LE(rec.nameBuf.length, 28);
    buf.writeUInt16LE(extraLen, 30);
    buf.writeUInt16LE(0, 32); // comment length
    buf.writeUInt16LE(0, 34); // disk number start
    buf.writeUInt16LE(0, 36); // internal file attrs
    buf.writeUInt32LE(EXT_FILE_ATTR_FILE, 38);
    buf.writeUInt32LE(needOffset64 ? ZIP64_U32_LIMIT : rec.offset, 42);
    rec.nameBuf.copy(buf, 46);

    if (extraLen > 0) {
      let pos = 46 + rec.nameBuf.length;
      buf.writeUInt16LE(ZIP64_EXTRA_ID, pos);
      buf.writeUInt16LE(extraFieldsCount * 8, pos + 2);
      pos += 4;
      if (needUncomp64) {
        buf.writeBigUInt64LE(BigInt(rec.size), pos);
        pos += 8;
      }
      if (needComp64) {
        buf.writeBigUInt64LE(BigInt(rec.compressedSize), pos);
        pos += 8;
      }
      if (needOffset64) {
        buf.writeBigUInt64LE(BigInt(rec.offset), pos);
      }
    }

    chunks.push(buf);
    cdSize += buf.length;
  }

  const entryCount = records.length;
  const needZip64Eocd = forceZip64
    || entryCount >= ZIP64_U16_LIMIT
    || cdSize >= ZIP64_U32_LIMIT
    || cdOffset >= ZIP64_U32_LIMIT;

  if (needZip64Eocd) {
    const z64EocdOffset = cdOffset + cdSize;
    const z64 = Buffer.allocUnsafe(56 + 20);
    // ZIP64 EOCD (56 bytes)
    z64.writeUInt32LE(SIG_ZIP64_EOCD, 0);
    z64.writeBigUInt64LE(44n, 4);
    z64.writeUInt16LE(VERSION_MADE_BY_UNIX, 12);
    z64.writeUInt16LE(MIN_VERSION_ZIP64, 14);
    z64.writeUInt32LE(0, 16);
    z64.writeUInt32LE(0, 20);
    z64.writeBigUInt64LE(BigInt(entryCount), 24);
    z64.writeBigUInt64LE(BigInt(entryCount), 32);
    z64.writeBigUInt64LE(BigInt(cdSize), 40);
    z64.writeBigUInt64LE(BigInt(cdOffset), 48);
    // ZIP64 EOCD Locator (20 bytes)
    z64.writeUInt32LE(SIG_ZIP64_EOCD_LOC, 56);
    z64.writeUInt32LE(0, 60);
    z64.writeBigUInt64LE(BigInt(z64EocdOffset), 64);
    z64.writeUInt32LE(1, 72);
    chunks.push(z64);
  }

  const eocd = Buffer.allocUnsafe(22);
  eocd.writeUInt32LE(SIG_EOCD, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entryCount >= ZIP64_U16_LIMIT ? ZIP64_U16_LIMIT : entryCount, 8);
  eocd.writeUInt16LE(entryCount >= ZIP64_U16_LIMIT ? ZIP64_U16_LIMIT : entryCount, 10);
  eocd.writeUInt32LE(cdSize >= ZIP64_U32_LIMIT ? ZIP64_U32_LIMIT : cdSize, 12);
  eocd.writeUInt32LE(cdOffset >= ZIP64_U32_LIMIT ? ZIP64_U32_LIMIT : cdOffset, 16);
  eocd.writeUInt16LE(0, 20);
  chunks.push(eocd);

  return Buffer.concat(chunks);
}

async function writeFull(handle, buf, length = buf.length) {
  let written = 0;
  while (written < length) {
    const res = await handle.write(buf, written, length - written);
    if (res.bytesWritten <= 0) {
      throw new Error('Short write to ZIP output file');
    }
    written += res.bytesWritten;
  }
}

function deflateRawBuffer(buf, level) {
  return new Promise((resolve, reject) => {
    zlib.deflateRaw(buf, { level }, (err, out) => {
      if (err) reject(err);
      else resolve(out);
    });
  });
}

function deflateChunk(deflater, chunk) {
  return new Promise((resolve, reject) => {
    if (deflater.destroyed) {
      resolve([]);
      return;
    }
    const outputs = [];
    let settled = false;
    const onData = (d) => outputs.push(d);
    const cleanup = () => {
      deflater.removeListener('data', onData);
      deflater.removeListener('error', onError);
      deflater.removeListener('end', onEnd);
      deflater.removeListener('close', onClose);
    };
    const settle = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(outputs);
    };
    const onError = (err) => settle(err);
    const onEnd = () => settle(null);
    const onClose = () => settle(null);

    deflater.on('data', onData);
    deflater.once('error', onError);
    deflater.once('close', onClose);

    if (chunk === null) {
      deflater.once('end', onEnd);
      deflater.end();
      return;
    }

    deflater.write(chunk, (err) => settle(err || null));
  });
}

/**
 * Build a complete ZIP file on disk from local file paths and/or Buffers.
 *
 * Returns `{ totalBytes, entryCount, centralDirectoryOffset, entries, skipped }`
 * with exact per-entry `[offset, endOffset]` boundaries for delivery manifests.
 * Supports optional `{ signal, onProgress }` for cancellation and stall watchdogs.
 */
async function buildZipFile(outputPath, entries, options = {}) {
  if (typeof outputPath !== 'string' || !outputPath) {
    throw new TypeError('outputPath must be a non-empty string');
  }
  if (!Array.isArray(entries)) {
    throw new TypeError('entries must be an array');
  }

  const config = validateZipOptions(options);
  config.signal?.throwIfAborted();

  const ioBuf = Buffer.allocUnsafe(config.bufferSize);
  const outHandle = await fsp.open(outputPath, 'w');

  let offset = 0;
  let succeeded = false;
  let activeInHandle = null;
  const records = [];
  const skipped = [];
  const seenNames = new Map();
  const onAbort = () => {
    if (activeInHandle) {
      const h = activeInHandle;
      activeInHandle = null;
      h.close().catch(() => {});
    }
  };
  config.signal?.addEventListener('abort', onAbort, { once: true });

  try {
    for (let idx = 0; idx < entries.length; idx += 1) {
      config.signal?.throwIfAborted();
      const rawEntry = entries[idx];
      const { name, nameBuf } = sanitizeAndValidateEntryName(rawEntry.name, seenNames);
      const dosTimeDate = dateMsToDos(rawEntry.dateMs);
      const method = effectiveMethodFor(name, config);
      const hasData = rawEntry.data !== undefined && rawEntry.data !== null;
      const hasPath = typeof rawEntry.path === 'string' && rawEntry.path.length > 0;

      if (!hasData && !hasPath) {
        throw new TypeError(`ZIP entry "${name}" must specify either data or path`);
      }

      if (hasData) {
        const dataBuf = Buffer.isBuffer(rawEntry.data) ? rawEntry.data : Buffer.from(rawEntry.data);
        const crc = computeCrc32(dataBuf, 0);
        const payload = method === METHOD_DEFLATE
          ? await deflateRawBuffer(dataBuf, config.level)
          : dataBuf;
        config.signal?.throwIfAborted();

        const size = dataBuf.length;
        const compressedSize = payload.length;
        const useZip64 = config.forceZip64 || size >= ZIP64_U32_LIMIT || compressedSize >= ZIP64_U32_LIMIT;

        const entryOffset = offset;
        const lfh = buildLocalFileHeader({
          nameBuf,
          method,
          dosTimeDate,
          useDataDescriptor: false,
          useZip64,
          crc32: crc,
          compressedSize,
          uncompressedSize: size,
        });
        await writeFull(outHandle, lfh);
        offset += lfh.length;
        if (payload.length > 0) {
          await writeFull(outHandle, payload);
          offset += payload.length;
        }
        config.onProgress?.({ bytesWritten: offset, entryIndex: idx });
        records.push({
          name,
          nameBuf,
          offset: entryOffset,
          endOffset: offset,
          size,
          compressedSize,
          crc32: crc,
          method,
          dosTimeDate,
          useDataDescriptor: false,
          useZip64,
          photoId: rawEntry.photoId,
        });
        continue;
      }

      // File entry
      let inHandle = null;
      let st;
      try {
        inHandle = await fsp.open(rawEntry.path, 'r');
        activeInHandle = inHandle;
        config.signal?.throwIfAborted();
        st = await inHandle.stat();
        if (!st.isFile()) {
          const err = new Error(`ZIP entry source is not a regular file: ${rawEntry.path}`);
          err.code = 'EISDIR';
          throw err;
        }
      } catch (err) {
        if (inHandle) {
          if (activeInHandle === inHandle) activeInHandle = null;
          try { await inHandle.close(); } catch { /* ignore */ }
        }
        if (config.skipMissing && err && err.code === 'ENOENT') {
          skipped.push({ name, error: err.message });
          continue;
        }
        throw err;
      }

      try {
        config.signal?.throwIfAborted();
        const expectedSize = st.size;
        const useZip64 = config.forceZip64
          || expectedSize >= (ZIP64_U32_LIMIT - (method === METHOD_DEFLATE ? DEFLATE_OVERHEAD_MARGIN : 0));
        const entryOffset = offset;
        const lfh = buildLocalFileHeader({
          nameBuf,
          method,
          dosTimeDate,
          useDataDescriptor: true,
          useZip64,
        });
        await writeFull(outHandle, lfh);
        offset += lfh.length;

        let crc = 0;
        let uncompressedSize = 0;
        let compressedSize = 0;

        if (method === METHOD_STORE) {
          for (;;) {
            config.signal?.throwIfAborted();
            const { bytesRead } = await inHandle.read(ioBuf, 0, ioBuf.length, null);
            if (bytesRead === 0) break;
            config.signal?.throwIfAborted();
            const slice = ioBuf.subarray(0, bytesRead);
            crc = computeCrc32(slice, crc);
            await writeFull(outHandle, ioBuf, bytesRead);
            uncompressedSize += bytesRead;
            compressedSize += bytesRead;
            offset += bytesRead;
            config.onProgress?.({ bytesWritten: offset, entryIndex: idx });
          }
        } else {
          const deflater = zlib.createDeflateRaw({ level: config.level });
          try {
            for (;;) {
              config.signal?.throwIfAborted();
              const { bytesRead } = await inHandle.read(ioBuf, 0, ioBuf.length, null);
              if (bytesRead === 0) break;
              config.signal?.throwIfAborted();
              const slice = ioBuf.subarray(0, bytesRead);
              crc = computeCrc32(slice, crc);
              uncompressedSize += bytesRead;
              const outs = await deflateChunk(deflater, slice);
              config.signal?.throwIfAborted();
              for (const out of outs) {
                if (out.length > 0) {
                  await writeFull(outHandle, out);
                  compressedSize += out.length;
                  offset += out.length;
                  config.onProgress?.({ bytesWritten: offset, entryIndex: idx });
                }
              }
            }
            config.signal?.throwIfAborted();
            const tail = await deflateChunk(deflater, null);
            config.signal?.throwIfAborted();
            for (const out of tail) {
              if (out.length > 0) {
                await writeFull(outHandle, out);
                compressedSize += out.length;
                offset += out.length;
                config.onProgress?.({ bytesWritten: offset, entryIndex: idx });
              }
            }
          } finally {
            deflater.destroy();
          }
        }

        if (!useZip64 && (uncompressedSize >= ZIP64_U32_LIMIT || compressedSize >= ZIP64_U32_LIMIT)) {
          throw new RangeError(`ZIP entry "${name}" grew past 4 GiB during read`);
        }

        const dd = buildDataDescriptor(crc, compressedSize, uncompressedSize, useZip64);
        await writeFull(outHandle, dd);
        offset += dd.length;

        records.push({
          name,
          nameBuf,
          offset: entryOffset,
          endOffset: offset,
          size: uncompressedSize,
          compressedSize,
          crc32: crc,
          method,
          dosTimeDate,
          useDataDescriptor: true,
          useZip64,
          photoId: rawEntry.photoId,
        });
      } finally {
        if (activeInHandle === inHandle) {
          activeInHandle = null;
          await inHandle.close().catch(() => {});
        }
      }
    }

    config.signal?.throwIfAborted();
    const centralDirectoryOffset = offset;
    const trailer = buildCentralDirectoryAndEocd(records, centralDirectoryOffset, config.forceZip64);
    await writeFull(outHandle, trailer);
    offset += trailer.length;
    succeeded = true;

    return {
      totalBytes: offset,
      entryCount: records.length,
      centralDirectoryOffset,
      entries: records.map((r) => ({
        name: r.name,
        offset: r.offset,
        endOffset: r.endOffset,
        size: r.size,
        compressedSize: r.compressedSize,
        crc32: r.crc32,
        ...(r.photoId !== undefined ? { photoId: r.photoId } : {}),
      })),
      skipped,
    };
  } finally {
    config.signal?.removeEventListener('abort', onAbort);
    await outHandle.close().catch(() => {});
    if (!succeeded) {
      await fsp.unlink(outputPath).catch(() => {});
    }
  }
}

/**
 * Create a streaming pure-JS ZIP writer pumped directly into an HTTP response
 * using a single reusable 64 KiB read buffer, avoiding per-chunk heap
 * allocations while preserving strict backpressure, idle-timeout, size-cap,
 * and abort semantics.
 *
 * For real `http.ServerResponse` targets (`typeof res.writeHead === 'function'`
 * and `typeof res.cork === 'function'`), each chunk write awaits its callback
 * before reusing the 64 KiB Buffer so bytes are never overwritten while queued
 * in Node/libuv. For `Transform`/`PassThrough` streams (which retain buffer
 * references after invoking `cb`) and minimal test mocks, a slice copy is
 * written instead.
 */
function createZipStream(res, {
  options = {},
  chunkSize = DEFAULT_STREAM_CHUNK_SIZE,
  idleMs = DEFAULT_IDLE_TIMEOUT_MS,
  maxBytes = 0,
  maxPendingBufferBytes = DEFAULT_MAX_PENDING_BUFFER_BYTES,
  maxPendingEntries = 2,
  onError = null,
} = {}) {
  const config = validateZipOptions(options);
  const reusableChunk = Buffer.allocUnsafe(chunkSize);
  const isRealWritable = Boolean(res && typeof res.cork === 'function');
  const canReuseAcrossWrite = Boolean(isRealWritable && typeof res.writeHead === 'function');

  let stopped = Boolean(!res || res.destroyed);
  let finalized = false;
  let pumpStarted = false;
  let pumpPromise = null;
  let emittedBytes = 0;
  let pendingBufferBytes = 0;
  let roomWaiters = [];
  let queueWake = null;
  let cancelPendingWrite = null;
  let activeFileHandle = null;
  let activeDeflater = null;

  const queue = [];
  const records = [];

  const wakeRoomWaiters = () => {
    if (!roomWaiters.length) return;
    const waiters = roomWaiters;
    roomWaiters = [];
    for (const resolve of waiters) resolve();
  };

  const wakeQueue = () => {
    if (!queueWake) return;
    const wake = queueWake;
    queueWake = null;
    wake();
  };

  const closeActiveResources = () => {
    if (activeDeflater) {
      const def = activeDeflater;
      activeDeflater = null;
      try { def.destroy(); } catch { /* noop */ }
    }
    if (activeFileHandle) {
      const fh = activeFileHandle;
      activeFileHandle = null;
      fh.close().catch(() => {});
    }
  };

  const onDrain = () => wakeRoomWaiters();
  const onClose = () => {
    if (!res.writableFinished && !res.writableEnded && !stopped) {
      stop(null, { destroyRes: false });
    }
  };
  const onResError = () => {
    if (!stopped) stop(null, { destroyRes: false });
  };

  const cleanupListeners = () => {
    if (res && typeof res.removeListener === 'function') {
      res.removeListener('drain', onDrain);
      res.removeListener('close', onClose);
      res.removeListener('error', onResError);
    }
  };

  function stop(err, { destroyRes = false } = {}) {
    if (stopped) return;
    stopped = true;
    pendingBufferBytes = 0;
    queue.length = 0;
    cleanupListeners();
    closeActiveResources();
    if (cancelPendingWrite) {
      const wake = cancelPendingWrite;
      cancelPendingWrite = null;
      wake();
    }
    wakeQueue();
    wakeRoomWaiters();
    if (err && typeof onError === 'function') {
      onError(err);
    } else if (destroyRes && res && !res.destroyed) {
      res.destroy(err instanceof Error ? err : undefined);
    }
  }

  if (!stopped && typeof res.on === 'function') {
    res.on('drain', onDrain);
    res.on('close', onClose);
    res.on('error', onResError);
  }

  const writeSlice = (slice, isReusableBuf = false) => new Promise((resolve, reject) => {
    if (stopped || !res || res.destroyed) {
      if (!stopped) stop(null, { destroyRes: false });
      resolve(false);
      return;
    }
    const nextTotal = emittedBytes + slice.length;
    if (maxBytes > 0 && nextTotal > maxBytes) {
      const err = new Error('archive over the size cap');
      err.code = 'ZIP_TOO_LARGE';
      err.streamedBytes = nextTotal;
      stop(err, { destroyRes: true });
      resolve(false);
      return;
    }
    emittedBytes = nextTotal;
    wakeRoomWaiters();

    const payload = (isReusableBuf && !canReuseAcrossWrite) ? Buffer.from(slice) : slice;

    if (!isRealWritable) {
      try {
        res.write(payload);
      } catch (err) {
        reject(err);
        return;
      }
      wakeRoomWaiters();
      resolve(true);
      return;
    }

    let settled = false;
    let idleTimer = null;
    const finish = (ok, err) => {
      if (settled) return;
      settled = true;
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      cancelPendingWrite = null;
      wakeRoomWaiters();
      if (err) reject(err);
      else resolve(ok);
    };
    if (idleMs > 0) {
      idleTimer = setTimeout(() => {
        idleTimer = null;
        if (settled || stopped) return;
        logger.warn('Streamed archive response ended: client stopped reading', { idleMs });
        stop(null, { destroyRes: true });
      }, idleMs);
      if (typeof idleTimer.unref === 'function') idleTimer.unref();
    }
    cancelPendingWrite = () => finish(false);
    try {
      res.write(payload, (err) => finish(!err, err));
    } catch (err) {
      finish(false, err);
    }
  });

  const emitBufferInChunks = async (buf) => {
    for (let pos = 0; pos < buf.length; pos += chunkSize) {
      if (stopped) return false;
      const end = Math.min(pos + chunkSize, buf.length);
      const ok = await writeSlice(buf.subarray(pos, end), false);
      if (!ok) return false;
    }
    return true;
  };

  const pumpEntry = async (entry) => {
    const { name, nameBuf, dosTimeDate } = entry;
    const method = effectiveMethodFor(name, config);

    if (entry.kind === 'buffer') {
      const dataBuf = entry.data;
      try {
        const crc = computeCrc32(dataBuf, 0);
        const payload = method === METHOD_DEFLATE
          ? await deflateRawBuffer(dataBuf, config.level)
          : dataBuf;
        if (stopped) return false;

        const size = dataBuf.length;
        const compressedSize = payload.length;
        const useZip64 = config.forceZip64 || size >= ZIP64_U32_LIMIT || compressedSize >= ZIP64_U32_LIMIT;
        const entryOffset = emittedBytes;
        const lfh = buildLocalFileHeader({
          nameBuf,
          method,
          dosTimeDate,
          useDataDescriptor: false,
          useZip64,
          crc32: crc,
          compressedSize,
          uncompressedSize: size,
        });
        if (!await writeSlice(lfh, false)) return false;
        if (payload.length > 0 && !await emitBufferInChunks(payload)) return false;

        records.push({
          name,
          nameBuf,
          offset: entryOffset,
          size,
          compressedSize,
          crc32: crc,
          method,
          dosTimeDate,
          useDataDescriptor: false,
          useZip64,
        });
        return true;
      } finally {
        pendingBufferBytes = Math.max(0, pendingBufferBytes - dataBuf.length);
        wakeRoomWaiters();
      }
    }

    // File entry
    let fh = null;
    try {
      try {
        fh = await fsp.open(entry.filePath, 'r');
      } catch (err) {
        if (config.skipMissing && err && err.code === 'ENOENT') {
          return true;
        }
        throw err;
      }
      activeFileHandle = fh;
      if (stopped) return false;

      const st = await fh.stat();
      if (!st.isFile()) {
        const err = new Error(`ZIP entry source is not a regular file: ${entry.filePath}`);
        err.code = 'EISDIR';
        throw err;
      }

      const useZip64 = config.forceZip64
        || st.size >= (ZIP64_U32_LIMIT - (method === METHOD_DEFLATE ? DEFLATE_OVERHEAD_MARGIN : 0));
      const entryOffset = emittedBytes;
      const lfh = buildLocalFileHeader({
        nameBuf,
        method,
        dosTimeDate,
        useDataDescriptor: true,
        useZip64,
      });
      if (!await writeSlice(lfh, false)) return false;

      let crc = 0;
      let uncompressedSize = 0;
      let compressedSize = 0;

      if (method === METHOD_STORE) {
        for (;;) {
          if (stopped) return false;
          const { bytesRead } = await fh.read(reusableChunk, 0, reusableChunk.length, null);
          if (stopped) return false;
          if (bytesRead === 0) break;
          const slice = reusableChunk.subarray(0, bytesRead);
          crc = computeCrc32(slice, crc);
          uncompressedSize += bytesRead;
          compressedSize += bytesRead;
          if (!await writeSlice(slice, true)) return false;
        }
      } else {
        const deflater = zlib.createDeflateRaw({ level: config.level });
        activeDeflater = deflater;
        try {
          for (;;) {
            if (stopped) return false;
            const { bytesRead } = await fh.read(reusableChunk, 0, reusableChunk.length, null);
            if (stopped) return false;
            if (bytesRead === 0) break;
            const slice = reusableChunk.subarray(0, bytesRead);
            crc = computeCrc32(slice, crc);
            uncompressedSize += bytesRead;
            const outs = await deflateChunk(deflater, slice);
            if (stopped) return false;
            for (const out of outs) {
              if (out.length > 0) {
                compressedSize += out.length;
                if (!await emitBufferInChunks(out)) return false;
              }
            }
          }
          if (stopped) return false;
          const tail = await deflateChunk(deflater, null);
          if (stopped) return false;
          for (const out of tail) {
            if (out.length > 0) {
              compressedSize += out.length;
              if (!await emitBufferInChunks(out)) return false;
            }
          }
        } finally {
          if (activeDeflater === deflater) activeDeflater = null;
          deflater.destroy();
        }
      }

      if (!useZip64 && (uncompressedSize >= ZIP64_U32_LIMIT || compressedSize >= ZIP64_U32_LIMIT)) {
        throw new RangeError(`ZIP entry "${name}" grew past 4 GiB during read`);
      }

      const dd = buildDataDescriptor(crc, compressedSize, uncompressedSize, useZip64);
      if (!await writeSlice(dd, false)) return false;

      records.push({
        name,
        nameBuf,
        offset: entryOffset,
        size: uncompressedSize,
        compressedSize,
        crc32: crc,
        method,
        dosTimeDate,
        useDataDescriptor: true,
        useZip64,
      });
      return true;
    } finally {
      if (fh) {
        if (activeFileHandle === fh) activeFileHandle = null;
        try { await fh.close(); } catch { /* ignore */ }
      }
    }
  };

  const startPump = () => {
    if (pumpStarted || stopped) return;
    pumpStarted = true;
    pumpPromise = (async () => {
      try {
        while (!stopped) {
          if (queue.length === 0) {
            if (finalized) {
              const cdOffset = emittedBytes;
              const trailer = buildCentralDirectoryAndEocd(records, cdOffset, config.forceZip64);
              const ok = await emitBufferInChunks(trailer);
              if (ok && !stopped && !res.destroyed && !res.writableEnded) {
                if (isRealWritable) {
                  await new Promise((resolve) => {
                    let done = false;
                    let endTimer = null;
                    const settle = () => {
                      if (done) return;
                      done = true;
                      if (endTimer) {
                        clearTimeout(endTimer);
                        endTimer = null;
                      }
                      res.removeListener('close', settle);
                      res.removeListener('error', settle);
                      resolve();
                    };
                    if (idleMs > 0) {
                      endTimer = setTimeout(() => {
                        endTimer = null;
                        if (done || stopped) return;
                        logger.warn('Streamed archive response ended: client stopped reading', { idleMs });
                        stop(null, { destroyRes: true });
                        settle();
                      }, idleMs);
                      if (typeof endTimer.unref === 'function') endTimer.unref();
                    }
                    res.once('close', settle);
                    res.once('error', settle);
                    res.end(settle);
                  });
                } else {
                  res.end();
                }
              }
              break;
            }
            await new Promise((resolve) => { queueWake = resolve; });
            continue;
          }
          const entry = queue.shift();
          wakeRoomWaiters();
          const ok = await pumpEntry(entry);
          if (!ok) break;
        }
      } catch (err) {
        if (!stopped) stop(err, { destroyRes: true });
      } finally {
        cleanupListeners();
        closeActiveResources();
        wakeRoomWaiters();
      }
    })();
  };

  const seenNames = new Map();

  return {
    addFile(name, filePath, date) {
      if (stopped || finalized) return;
      const { name: sanitized, nameBuf } = sanitizeAndValidateEntryName(name, seenNames);
      queue.push({
        kind: 'file',
        name: sanitized,
        nameBuf,
        filePath,
        dosTimeDate: dateMsToDos(toDateMs(date)),
      });
      wakeQueue();
      startPump();
    },
    addBuffer(name, data, date) {
      if (stopped || finalized) return;
      const { name: sanitized, nameBuf } = sanitizeAndValidateEntryName(name, seenNames);
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
      pendingBufferBytes += buf.length;
      queue.push({
        kind: 'buffer',
        name: sanitized,
        nameBuf,
        data: buf,
        dosTimeDate: dateMsToDos(toDateMs(date)),
      });
      wakeQueue();
      startPump();
    },
    async room() {
      while (
        !stopped
        && !res.destroyed
        && (
          res.writableNeedDrain
          || (maxPendingEntries > 0 && queue.length >= maxPendingEntries)
          || (maxPendingBufferBytes > 0 && pendingBufferBytes >= maxPendingBufferBytes)
        )
      ) {
        await new Promise((resolve) => { roomWaiters.push(resolve); });
      }
      return !stopped && !res.destroyed;
    },
    async finalize() {
      if (stopped) return;
      if (!finalized) {
        finalized = true;
        wakeQueue();
        startPump();
      }
      if (pumpPromise) await pumpPromise;
    },
    abort() {
      stop(null, { destroyRes: false });
    },
    isStopped: () => stopped,
    getEmittedBytes: () => emittedBytes,
  };
}

module.exports = {
  buildZipFile,
  createZipStream,
  shouldStoreEntry,
  isLocalStorage,
  resolveLocalStorageFile,
  toDateMs,
  sanitizeZipPath,
  dateMsToDos,
};
