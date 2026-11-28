/**
 * Limits the photo editor shares with the server (issue 2619). Each mirrors a
 * constant there; the shared fixtures pin the two (editMath.parity.test.ts).
 */

/** Photos one batch, retry or develop request takes (adminPhotoEditor.js MAX_BATCH); more go in parts. */
export const BATCH_SIZE = 1000;
/** Longest preset name (adminPhotoEditPresets.js NAME_MAX). */
export const PRESET_NAME_MAX = 80;
