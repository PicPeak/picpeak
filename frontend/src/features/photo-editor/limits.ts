/**
 * Limits the photo editor shares with the server (issue 2619). Each mirrors a
 * constant there; the shared fixtures pin the two (editMath.parity.test.ts).
 */

/** Photos one batch, retry or develop request takes (adminPhotoEditor.js MAX_BATCH); more go in parts. */
export const BATCH_SIZE = 1000;
/** Longest preset name (adminPhotoEditPresets.js NAME_MAX). */
export const PRESET_NAME_MAX = 80;
/**
 * The long edges the editor's base image comes in: the first to start with,
 * the next once the preview is shown larger than that resolves.
 */
export const BASE_SIZES = [2048, 4096] as const;
/** A filter's LUT: points per axis, and the largest .cube file the server takes (photoEditMath LIMITS.lut). */
export const LUT_LIMITS = { minSize: 2, maxSize: 65, cubeBytes: 8 * 1024 * 1024 } as const;
/** How long a save waits for a filter's LUT still on its way before it refuses (the preview would not show the filter). */
export const LUT_WAIT_MS = 10_000;
