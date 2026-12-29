/**
 * Blurred tile placeholders (issue 1733, B1).
 *
 * A ThumbHash is about 25 bytes that hold a photo's average colour, its
 * rough shape and its aspect ratio. It is computed once from the thumbnail
 * that was just generated, stored base64 in photos.thumb_hash, shipped in the
 * photo list and painted behind the tile while the real thumbnail loads
 * (frontend/src/utils/thumbHash.ts holds the decoder).
 *
 * rgbaToThumbHash is the reference encoder of ThumbHash by Evan Wallace
 * (https://github.com/evanw/thumbhash), optimised with typed arrays and
 * precomputed cosine tables in utils/thumbHashMath.js.
 */

const sharp = require('./isolatedSharp');
const logger = require('../utils/logger');
const { rgbaToThumbHash, MAX_SIDE } = require('../utils/thumbHashMath');

/**
 * The base64 ThumbHash of an image, or null.
 *
 * `input` is the thumbnail that was just generated: its buffer, or the path
 * of a poster frame on local disk. Never the original. Never throws: a photo
 * without a hash shows the plain loading tile, and that is not worth failing
 * an upload over.
 *
 * @param {Buffer|string} input
 * @returns {Promise<string|null>}
 */
async function computeThumbHash(input) {
  try {
    const { data, info } = await sharp(input, { failOn: 'none' })
      .resize(MAX_SIDE, MAX_SIDE, { fit: 'inside', withoutEnlargement: true })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    return Buffer.from(rgbaToThumbHash(info.width, info.height, data)).toString('base64');
  } catch (error) {
    logger.debug(`No placeholder hash: ${error.message}`);
    return null;
  }
}

module.exports = { rgbaToThumbHash, computeThumbHash };
