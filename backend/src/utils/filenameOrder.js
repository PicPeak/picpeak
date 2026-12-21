'use strict';

/**
 * Filename order as Explorer and Lightroom show it: the name without its
 * extension first, then the extension, digit runs compared as numbers
 * (IMG_9 < IMG_10). Compared whole, collation ranks "_" and "-" before ".",
 * which put "image-0014_1.jpg" ahead of "image-0014.jpg". Mirrors
 * compareFilenames in frontend/src/utils/photoFilename.ts.
 */
const NATURAL = new Intl.Collator('en', { numeric: true });

/** "image-0014_1.jpg" → ["image-0014_1", "jpg"]; a leading dot belongs to the name. */
function stemAndExtension(name) {
  const value = String(name ?? '');
  const dot = value.lastIndexOf('.');
  return dot > 0 ? [value.slice(0, dot), value.slice(dot + 1)] : [value, ''];
}

function compareFilenames(a, b) {
  const [stemA, extA] = stemAndExtension(a);
  const [stemB, extB] = stemAndExtension(b);
  return NATURAL.compare(stemA, stemB) || NATURAL.compare(extA, extB);
}

module.exports = { compareFilenames };
