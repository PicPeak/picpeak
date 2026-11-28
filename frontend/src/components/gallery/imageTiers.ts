/**
 * Responsive image tiers (#1095).
 *
 * PicPeak serves the same bytes to a 375px phone as to a 4K desktop. The
 * preview tier is a single 1920px JPEG, but a phone can display ~1170px at
 * most — so every lightbox swipe pulls roughly twice the pixels it can use,
 * and the lightbox prefetches neighbours, which multiplies it.
 *
 * The widths mirror the backend whitelist (imageProcessor.js). They are
 * duplicated rather than fetched because they are a contract, not
 * configuration: a value the server does not recognise is ignored and the
 * default tier served, so drift degrades to today's behaviour rather than
 * breaking. The backend test pins the same lists.
 */

export const PREVIEW_WIDTHS = [640, 1280, 1920] as const;

/** Fallback tier for face avatars when the face's size in frame is unknown. */
export const FACE_CROP_WIDTH = 640;

/** CSS px of the avatar the crop has to fill; used to size the tier. */
const FACE_AVATAR_PX = 64;

export const THUMBNAIL_WIDTHS = [300, 600, 900] as const;

/** Smallest tier that still covers `needed`, or the largest if none does. */
function smallestCovering(needed: number, tiers: readonly number[]): number {
  return tiers.find((w) => w >= needed) ?? tiers[tiers.length - 1];
}

/**
 * Device pixels the image's LONG EDGE will occupy, capped.
 *
 * The long edge specifically, because that is what the server's `w` bounds:
 * it resizes with fit:'inside', so `w` caps both dimensions. Sizing from
 * viewport WIDTH alone undersizes portraits — on a 390x844 phone at DPR 3 a
 * 2:3 photo is contained by height and renders ~1755 device px tall, so
 * picking by width lands on 1280 and makes portrait photos softer than they
 * are today. Landscape on the same phone genuinely needs only ~1170.
 *
 * DPR is capped at 3: uncapped, a DPR-10 device asks for thousands of pixels
 * and lands back on the desktop rendition, which is the thing being fixed.
 *
 * Without photo dimensions there is nothing to reason about, so it falls back
 * to the largest edge the viewport could possibly demand — which resolves to
 * the top tier, i.e. exactly today's behaviour.
 */
export function viewportPreviewWidth(photo?: { width?: number | null; height?: number | null }): number {
  if (typeof window === 'undefined') return PREVIEW_WIDTHS[PREVIEW_WIDTHS.length - 1];
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  const vw = window.innerWidth;
  const vh = window.innerHeight;

  const pw = photo?.width;
  const ph = photo?.height;
  if (!pw || !ph) {
    return smallestCovering(Math.round(Math.max(vw, vh) * dpr), PREVIEW_WIDTHS);
  }

  // Contained in the viewport, so one axis binds; the rendered long edge is
  // the source long edge times that scale.
  const scale = Math.min(vw / pw, vh / ph);
  const renderedLongEdge = Math.max(pw, ph) * scale * dpr;
  return smallestCovering(Math.round(renderedLongEdge), PREVIEW_WIDTHS);
}

/**
 * Downshift one tier when the browser says the connection is poor or the user
 * asked for less data. Both signals are Chromium-only and absent on Safari, so
 * this is a bonus rather than the mechanism — the viewport cap above is what
 * does the real work.
 */
function applyDataSaver(width: number, tiers: readonly number[]): number {
  const conn = (navigator as unknown as {
    connection?: { saveData?: boolean; effectiveType?: string };
  }).connection;
  if (!conn) return width;

  const slow = conn.effectiveType === '2g' || conn.effectiveType === 'slow-2g'
    || conn.effectiveType === '3g';
  if (!conn.saveData && !slow) return width;

  const i = tiers.indexOf(width);
  return i > 0 ? tiers[i - 1] : width;
}

/** The preview tier this device asks for, after any data saver. */
function previewTier(photo?: { width?: number | null; height?: number | null }): number {
  return applyDataSaver(viewportPreviewWidth(photo), PREVIEW_WIDTHS);
}

/** Append ?w= to a derivative URL, preserving any existing query string. */
function withWidth(url: string, width: number): string {
  return `${url}${url.includes('?') ? '&' : '?'}w=${width}`;
}

/**
 * The preview URL sized for this device. Returns the input untouched when
 * there is nothing to size — a null preview_url means the caller is about to
 * fall back to the original, and adding ?w= to that would be a lie.
 */
export function previewUrlForViewport(
  previewUrl: string | null | undefined,
  photo?: { width?: number | null; height?: number | null },
): string | null {
  if (!previewUrl) return null;
  const width = previewTier(photo);
  // The top tier is the default the server already serves; leaving the
  // parameter off keeps those URLs byte-identical to today's, so existing
  // caches and ETags stay valid.
  if (width === PREVIEW_WIDTHS[PREVIEW_WIDTHS.length - 1]) return previewUrl;
  return withWidth(previewUrl, width);
}

/**
 * What the lightbox actually puts in an <img> (#1166).
 *
 * `preview_url` is only emitted when the admin has flipped
 * lightbox_preview_enabled, which is off by default — so a stock install fell
 * straight through to `url`, the untouched original. A reporter measured
 * 16.5 MB per photo where the preview is 345 KB, and the lightbox renders its
 * neighbours too, so opening one photo pulled three originals.
 *
 * `slideshow_url` is the same /preview/:id URL, watermark query and all, but
 * emitted unconditionally for images since #1015 — the slideshow has never had
 * a fallback worth taking. Preferring it here fixes every existing install
 * without an admin touching a setting.
 *
 * `url` stays as the last resort, which is where videos land (both derivative
 * URLs are null for them) and where an image goes if the server ever stops
 * emitting either. The preview route generates lazily and redirects to the
 * original on any failure, so nothing here can show less than it does today.
 */
export function lightboxImageUrl(photo: {
  url: string;
  preview_url?: string | null;
  slideshow_url?: string | null;
  width?: number | null;
  height?: number | null;
}): string {
  // No format is excluded any more. This used to bypass the preview tier for
  // GIF, APNG and PNG because generatePreviewImage always encoded JPEG, which
  // has neither an alpha channel nor a second frame — so a transparent source
  // came back flattened and an animated one came back as a still. That is
  // fixed at the source: previews of alpha or multi-page images are now WebP,
  // which carries both, and the guess-by-MIME this file could never make
  // correctly (a still and an animated WebP declare the same type) is gone
  // with it.
  return previewUrlForViewport(photo.preview_url || photo.slideshow_url, photo) || photo.url;
}

/**
 * Long edge, in pixels, of the image lightboxImageUrl serves, when it can be
 * known: the preview tier it asks for (the server renders fit 'inside' and
 * without enlargement, so never past the source), or the original. The
 * lightbox shows that image at most at its natural size, so this is how large
 * the photo will be on a stage wider than it. Null without dimensions for an
 * original.
 */
export function lightboxImageLongEdge(photo: {
  preview_url?: string | null;
  slideshow_url?: string | null;
  width?: number | null;
  height?: number | null;
}): number | null {
  const sourceLongEdge = photo.width && photo.height ? Math.max(photo.width, photo.height) : null;
  if (!(photo.preview_url || photo.slideshow_url)) return sourceLongEdge;
  const tier = previewTier(photo);
  return sourceLongEdge ? Math.min(tier, sourceLongEdge) : tier;
}

/**
 * An aspect-preserved rendition for a face avatar (#1096).
 *
 * NOT the thumbnail. faceCropStyle positions the crop by scaling the whole
 * frame and offsetting so the face lands centre — which holds only while the
 * rendition IS the whole frame. thumbnail_fit is seeded to 'cover' (migration
 * 040_add_thumbnail_settings), so thumbnails are centre-cropped on essentially
 * every install and every avatar rendered against one is silently offset. It
 * presents as a bad detector: a shoulder, the back of a head, a patch of
 * background.
 *
 * Previews use fit: 'inside', so they are the whole frame. 640 is plenty for a
 * 64px avatar even at DPR 3, and face scanning has already generated a preview
 * for any photo that has a face — faceProcessor calls ensurePreviewImage to
 * get something to scan — so this asks for a rendition that is already there.
 */
/**
 * The `e=` part (issue 2619) of the URLs the gallery listing gave a photo:
 * its applied edit revision. A URL the frontend builds itself carries it
 * too, or a copy the browser cached before the edit landed is reused.
 * Empty for a photo never edited.
 */
export function guestEditQuery(photo: { url?: string | null; thumbnail_url?: string | null }): string {
  for (const url of [photo.url, photo.thumbnail_url]) {
    if (!url) continue;
    const rev = new URLSearchParams(url.split('?')[1] || '').get('e');
    if (rev) return `e=${encodeURIComponent(rev)}`;
  }
  return '';
}

/** The applied edit revision the photo's listed URLs name (issue 2619); 0 for none. */
export function guestEditRevision(photo: { url?: string | null; thumbnail_url?: string | null }): number {
  const query = guestEditQuery(photo);
  return query ? Number(query.slice(2)) || 0 : 0;
}

export function facePreviewUrl(
  slug: string | undefined,
  photo: {
    id: number | string;
    preview_url?: string | null;
    url?: string | null;
    thumbnail_url?: string | null;
    width?: number | null;
    height?: number | null;
  } | null | undefined,
  cover?: { bbox: number[]; edit_applied_rev?: number | null } | null,
): string | null {
  if (!photo) return null;
  const width = faceTierWidth(photo, cover);
  // The revision the cover's box is placed in (issue 2619): the people list
  // is cached apart from the photos, so the photo's own revision can be newer
  // than the box. The image is asked for under the box's revision; a newer
  // photo has the people list refetched (staleFaceCovers).
  const edit = cover?.edit_applied_rev != null
    ? (Number(cover.edit_applied_rev) > 0 ? `e=${Number(cover.edit_applied_rev)}` : '')
    : guestEditQuery(photo);

  // preview_url carries the watermark query when the server emitted one, so
  // prefer it; it is only absent when lightbox previews are off.
  if (photo.preview_url) return withWidth(withEditQuery(photo.preview_url, edit), width);
  if (!slug) return null;

  // Carry admin_preview through. verifyGalleryAccess only accepts the admin
  // cookie when admin_preview=1 is on the request (middleware/gallery.js:28),
  // and the preview flow deliberately mints no gallery JWT — so a synthesized
  // URL without it 401s, and every avatar breaks in exactly the mode an admin
  // uses to check their gallery before sending it.
  const adminPreview = typeof window !== 'undefined'
    && new URLSearchParams(window.location.search).get('admin_preview') === '1'
    ? '&admin_preview=1'
    : '';
  return `/api/gallery/${slug}/preview/${photo.id}?w=${width}${edit ? `&${edit}` : ''}${adminPreview}`;
}

/** The URL with its `e=` set to the given one (`e=N`), or removed for ''. */
function withEditQuery(url: string, edit: string): string {
  const [base, query = ''] = url.split('?');
  const params = new URLSearchParams(query);
  if (edit) params.set('e', edit.slice(2));
  else params.delete('e');
  const rest = params.toString();
  return rest ? `${base}?${rest}` : base;
}

/**
 * Whether a person's cover box is older than the photo it is shown on
 * (issue 2619): the photo's URLs name a newer applied revision than the box
 * was placed in, so the people list is to be fetched again.
 */
export function staleFaceCovers(
  people: Array<{ cover?: { photo_id: number; edit_applied_rev?: number | null } | null }>,
  photosById: Map<number, { url?: string | null; thumbnail_url?: string | null }>,
): boolean {
  return people.some((person) => {
    const cover = person.cover;
    if (!cover || cover.edit_applied_rev == null) return false;
    const photo = photosById.get(cover.photo_id);
    return Boolean(photo) && guestEditRevision(photo!) > Number(cover.edit_applied_rev);
  });
}

/**
 * Tier for a face crop, sized by how much of the frame the face occupies.
 *
 * A fixed small tier is wrong for the case that matters most: in a 6000px
 * group shot a 200px face is only ~21px at the 640 tier, and faceCropStyle
 * then blows that up ~9x to fill a 64px avatar at DPR 3 — visibly mush, and
 * indistinguishable from the mis-positioning bug this was meant to fix.
 *
 * Working back from the avatar: the frame must be large enough that the
 * bbox's share of it still covers the avatar's device pixels. A close-up
 * lands on 640, a face across a hall lands on 1920.
 */
function faceTierWidth(
  photo: { width?: number | null; height?: number | null },
  cover?: { bbox: number[] } | null,
): number {
  const avatarDevicePx = FACE_AVATAR_PX
    * (typeof window !== 'undefined' ? Math.min(window.devicePixelRatio || 1, 3) : 2);

  const frameLongEdge = Math.max(photo.width || 0, photo.height || 0);
  const bboxLongEdge = cover?.bbox ? Math.max(cover.bbox[2] || 0, cover.bbox[3] || 0) : 0;
  if (!frameLongEdge || !bboxLongEdge) return FACE_CROP_WIDTH;

  const faceShareOfFrame = bboxLongEdge / frameLongEdge;
  return smallestCovering(Math.round(avatarDevicePx / faceShareOfFrame), PREVIEW_WIDTHS);
}

/**
 * The `e=` an admin preview URL carries (issue 2619): the photo's applied
 * edit revision, as the admin listings give it. The preview route keeps an
 * answer only under that revision, so a preview cut before an edit landed
 * is never combined with the edit's face boxes or focal point. Empty for a
 * photo never edited.
 */
export function adminPreviewEditQuery(editAppliedRev?: number | null): string {
  return editAppliedRev && editAppliedRev > 0 ? `e=${editAppliedRev}` : '';
}

/**
 * A photo's default admin preview as the admin's image loader takes it (a
 * path under the API), under its applied edit revision.
 */
export function adminPreviewPath(eventId: number | string, photoId: number | string, editAppliedRev?: number | null): string {
  const edit = adminPreviewEditQuery(editAppliedRev);
  return `/admin/photos/${eventId}/preview/${photoId}${edit ? `?${edit}` : ''}`;
}

/** Admin equivalent — the admin API has its own preview route. */
export function adminFacePreviewUrl(
  eventId: number | string,
  photoId: number | string,
  photo?: { width?: number | null; height?: number | null },
  cover?: { bbox: number[] } | null,
  editAppliedRev?: number | null,
): string {
  const width = photo ? faceTierWidth(photo, cover) : FACE_CROP_WIDTH;
  const edit = adminPreviewEditQuery(editAppliedRev);
  return `/api/admin/photos/${eventId}/preview/${photoId}?w=${width}${edit ? `&${edit}` : ''}`;
}

/**
 * Device pixels one grid tile occupies, resolved to a tier (#1095).
 *
 * `tileCssWidth` is the tile's measured rendered width, which is the only
 * honest input: column counts differ per layout (Mosaic is 1-up on mobile
 * where Grid is 2-up) and every layout shifts again with the thumbnailScale
 * theme setting, so no breakpoint table is right for all of them. When it is
 * unavailable the viewport falls back to the default grid's columns — 2 up on
 * phones, 3 on tablets, 4 on desktop — which is approximate but never worse
 * than the flat 300 it replaces.
 *
 * At the mobile default a tile is ~195 CSS px, about 585 device px on a DPR-3
 * phone, so the 300px thumbnail is upscaled ~1.9x and faces visibly mush.
 * That is the symptom #1095 reports.
 *
 * DPR is capped at 3 for the same reason as the preview tier: a DPR-10 device
 * would otherwise ask for thousands of pixels and land on the top tier for a
 * thumbnail nobody can see that much of.
 */
export function tileThumbnailWidth(
  photo?: { width?: number | null; height?: number | null },
  tileCssWidth?: number | null,
): number {
  if (typeof window === 'undefined') return THUMBNAIL_WIDTHS[0];
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  const vw = window.innerWidth;
  const cssWidth = tileCssWidth && tileCssWidth > 0
    ? tileCssWidth
    : vw / (vw <= 640 ? 2 : vw <= 1024 ? 3 : 4);
  const target = smallestCovering(Math.round(cssWidth * dpr), THUMBNAIL_WIDTHS);

  // Thumbnails are square, so the source's SHORT edge is what bounds them: a
  // 4000x600 panorama can still only fill a 600 tile. Clamp to the first tier
  // that already covers the whole source — past that, withoutEnlargement means
  // every larger tier returns the same pixels, so asking buys a second Sharp
  // run and a second cache entry for a byte-identical file.
  //
  // Clamping to the largest tier the source *fits inside* would be the wrong
  // rule: a 400px source would drop to 300 and lose 100 real pixels, when
  // asking for 600 returns all 400 of them.
  const shortEdge = photo?.width && photo?.height
    ? Math.min(photo.width, photo.height)
    : null;
  if (!shortEdge) return target;
  return Math.min(target, smallestCovering(shortEdge, THUMBNAIL_WIDTHS));
}

/**
 * The grid thumbnail URL sized for this device (#1095).
 *
 * One URL rather than a srcset, for the same reason the lightbox picks one:
 * AuthenticatedImage fetches its `src` with the gallery bearer token and
 * renders the resulting blob. An `<img>` carrying a `w`-descriptor srcset
 * ignores `src` entirely, so that authenticated fetch would be thrown away and
 * the browser would issue its own — unauthenticated, and resolved against the
 * page origin rather than the configured API host.
 *
 * Returns the input untouched when there is nothing to size — a null
 * thumbnail_url means the caller is about to fall back to the original, and
 * adding ?w= to that URL would mean something else entirely.
 */
export function thumbnailUrlForTile(
  thumbnailUrl: string | null | undefined,
  photo?: { width?: number | null; height?: number | null },
  tileCssWidth?: number | null,
): string | null {
  if (!thumbnailUrl) return null;
  const width = applyDataSaver(tileThumbnailWidth(photo, tileCssWidth), THUMBNAIL_WIDTHS);
  // The canonical tier is what the server already serves without a parameter;
  // leaving it off keeps those URLs byte-identical to today's, so existing
  // caches and ETags stay valid.
  if (width === THUMBNAIL_WIDTHS[0]) return thumbnailUrl;
  return withWidth(thumbnailUrl, width);
}

/**
 * The WHOLE frame at the top tier, for looking at a face in context (#1096).
 *
 * Preview, never thumbnail, and the distinction is load-bearing rather than a
 * quality preference: thumbnail_fit is seeded to 'cover' on every install, so
 * a thumbnail has had its edges removed. A bounding box expressed as ratios of
 * the ORIGINAL frame lands nowhere on a cropped one — that was #1100, and it
 * presented as a broken detector. Previews use fit:'inside' and are the whole
 * frame, so the ratios hold.
 */
export function adminPhotoPreviewUrl(
  eventId: number | string,
  photoId: number | string,
  width: number = PREVIEW_WIDTHS[PREVIEW_WIDTHS.length - 1],
  editAppliedRev?: number | null,
): string {
  const edit = adminPreviewEditQuery(editAppliedRev);
  return `/api/admin/photos/${eventId}/preview/${photoId}?w=${width}${edit ? `&${edit}` : ''}`;
}

