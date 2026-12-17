'use strict';

/**
 * PDF fonts (#1445): the regular, bold and italic faces a document uses.
 *
 * Resolution:
 *   1. an uploaded family (`upload-<id>`, services/pdf/uploadedFonts): the
 *      theme service resolves it to files before the render and passes them
 *      as `fontFiles` — the renderer runs in a worker without a database;
 *   2. a bundled family (backend/assets/fonts/<Family>/): 400 → 500 → 600 →
 *      700 for regular, 700 → 600 → 500 → 400 for bold, `400i.ttf` for
 *      italic. A family without an italic file uses its upright regular
 *      rather than a synthetic slant;
 *   3. PDFKit's built-in Helvetica / Helvetica-Bold / Helvetica-Oblique.
 *
 * A document whose text the chosen font cannot print (Helvetica is
 * WinAnsi-only, the bundled families are Latin subsets) is set in the
 * complete IBM Plex Sans instead: see registerFontsFor.
 *
 * The retired free-text path (business_profile.pdf_font_ttf_path) is no
 * longer read: a boot step moves it into an uploaded font.
 *
 * The web font picker (fontsService) only lists `<digits>.woff2`, so the
 * italic TTFs never show up as extra families there.
 */

const fs = require('fs');
const path = require('path');

const FONTS_ROOT = path.resolve(__dirname, '../../../assets/fonts');
const HELVETICA = Object.freeze({ body: 'Helvetica', bold: 'Helvetica-Bold', italic: 'Helvetica-Oblique' });
const CUSTOM = Object.freeze({ body: 'crm-body', bold: 'crm-bold', italic: 'crm-italic' });

const exists = (file) => {
  try { return fs.existsSync(file); } catch (_) { return false; }
};
const firstExisting = (dir, names) => names.map((n) => path.join(dir, n)).find(exists) || null;

/** The files for `{ fontFamily, fontFiles }`, or null for Helvetica. */
function resolveFontFiles({ fontFamily, fontFiles } = {}) {
  if (fontFiles && fontFiles.body && exists(fontFiles.body)) {
    const or = (file) => (file && exists(file) ? file : fontFiles.body);
    return { body: fontFiles.body, bold: or(fontFiles.bold), italic: or(fontFiles.italic) };
  }
  if (fontFamily) {
    // The family name comes from a saved setting: strip anything that could
    // walk out of the fonts directory.
    const family = String(fontFamily).replace(/[^A-Za-z0-9_-]/g, '');
    if (family) {
      const dir = path.join(FONTS_ROOT, family);
      const body = firstExisting(dir, ['400.ttf', '500.ttf', '600.ttf', '700.ttf']);
      const bold = firstExisting(dir, ['700.ttf', '600.ttf', '500.ttf', '400.ttf']);
      if (body && bold) {
        return { body, bold, italic: firstExisting(dir, ['400i.ttf', '500i.ttf']) || body };
      }
    }
  }
  return null;
}

/**
 * Register the faces on a PDFKit document. Returns the logical names to
 * pass to doc.font(), or null when the document stays on Helvetica.
 */
function registerFonts(doc, options) {
  const files = resolveFontFiles(options);
  if (!files) return null;
  try {
    doc.registerFont(CUSTOM.body, files.body);
    doc.registerFont(CUSTOM.bold, files.bold);
    doc.registerFont(CUSTOM.italic, files.italic);
    return { ...CUSTOM };
  } catch (_) {
    return null;
  }
}

// The complete IBM Plex Sans (Latin, Cyrillic, Greek), already the font of the
// QR cards and print sheets. Helvetica only covers WinAnsi, and the other
// bundled families are Latin subsets, so a document whose text needs more
// (Polish ą ę ł ś, Cyrillic, …) is set in this one instead.
const UNICODE_FAMILY = 'IBM-Plex-Sans-Full';

// The characters Helvetica (WinAnsiEncoding) prints beyond ASCII and Latin-1.
const WIN_ANSI_EXTRA = new Set([...'€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ'].map((c) => c.codePointAt(0)));
const inWinAnsi = (cp) => cp < 0x80 || (cp >= 0xa0 && cp <= 0xff) || WIN_ANSI_EXTRA.has(cp);

/**
 * The code points in `value` (a string, or the strings anywhere inside an
 * object or array) that Helvetica cannot print. Buffers are skipped.
 */
function codePointsBeyondWinAnsi(value) {
  const found = new Set();
  const seen = new Set();
  const walk = (v, depth) => {
    if (v == null || depth > 12) return;
    if (typeof v === 'string') {
      for (const ch of v) {
        const cp = ch.codePointAt(0);
        if (!inWinAnsi(cp) && !/\s/.test(ch)) found.add(cp);
      }
      return;
    }
    if (typeof v !== 'object' || Buffer.isBuffer(v) || ArrayBuffer.isView(v) || seen.has(v)) return;
    seen.add(v);
    for (const item of Array.isArray(v) ? v : Object.values(v)) walk(item, depth + 1);
  };
  walk(value, 0);
  return [...found];
}

const coverageCache = new Map();
/** Whether the font file has a glyph for every code point. */
function fontCovers(file, codePoints) {
  try {
    let font = coverageCache.get(file);
    if (!font) {
      font = require('fontkit').openSync(file);
      coverageCache.set(file, font);
    }
    return codePoints.every((cp) => font.hasGlyphForCodePoint(cp));
  } catch (_) {
    return false;
  }
}

/**
 * Register the faces for `options`, or the complete IBM Plex Sans when
 * `content` has characters the chosen font (or Helvetica) lacks. Returns the
 * logical names, or null when the document stays on Helvetica.
 */
function registerFontsFor(doc, options, content) {
  const needed = codePointsBeyondWinAnsi(content);
  if (needed.length) {
    const files = resolveFontFiles(options);
    if (!files || !fontCovers(files.body, needed)) {
      const full = registerFonts(doc, { fontFamily: UNICODE_FAMILY });
      if (full) return full;
    }
  }
  return registerFonts(doc, options);
}

/** Bundled families that have at least a regular TTF. */
function availableFamilies() {
  try {
    return fs.readdirSync(FONTS_ROOT, { withFileTypes: true })
      .filter((e) => e.isDirectory() && exists(path.join(FONTS_ROOT, e.name, '400.ttf')))
      .map((e) => e.name)
      .sort();
  } catch (_) {
    return [];
  }
}

module.exports = {
  HELVETICA,
  CUSTOM,
  FONTS_ROOT,
  resolveFontFiles,
  registerFonts,
  registerFontsFor,
  codePointsBeyondWinAnsi,
  UNICODE_FAMILY,
  availableFamilies,
};
