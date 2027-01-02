// Event/Gallery types

// Uploader names (#1561).
export type GuestNameMode = 'off' | 'optional' | 'required';

/** An admin account on a gallery's team (issue 743). */
export interface AssignedAdmin {
  id: number;
  username: string;
  /** The role's display name. */
  role_name: string | null;
}

export interface Event {
  id: number;
  /** CRM project attached to the gallery, when present in the admin response. */
  project_id?: number | null;
  slug: string;
  event_type: string;
  event_name: string;
  event_date: string | null;
  customer_name?: string;
  customer_email: string;
  customer_phone?: string | null;
  admin_email: string;
  welcome_message?: string;
  color_theme?: string;
  share_link: string;
  created_at: string;
  expires_at: string | null;
  // The instance time zone a date-only expiry ends its day in (event detail
  // only); the settings date field reads expires_at back in it.
  expiry_time_zone?: string | null;
  is_active: boolean;
  is_archived: boolean;
  archive_path?: string;
  archived_at?: string;
  require_password?: boolean;
  temporarily_disabled?: boolean;
  // Rows of either type. video_count says how many are videos, and
  // video_duration is their total runtime in seconds (issue 1430).
  photo_count?: number;
  video_count?: number;
  video_duration?: number;
  total_size?: number;
  recent_photos?: Array<{
    filename: string;
    type: string;
    size_bytes: number;
    uploaded_at: string;
  }>;
  allow_user_uploads?: boolean;
  // Uploader names (#1561): the upload dialog's name step, and whether guests
  // see the names. SQLite hands the flag back as 0/1.
  guest_name_mode?: GuestNameMode;
  show_credits_to_guests?: boolean | number;
  // Live refresh of an open gallery (issue 1733, C5)
  live_refresh?: boolean | number;
  // Camera details in the guest lightbox (issue 1733, D1).
  show_exif_to_guests?: boolean | number;
  // "Photo 12 of 84" instead of the filename for guests (issue 1733, E6).
  neutral_photo_labels?: boolean | number;
  // First-visit walkthrough for clients and guests (issue 2551).
  walkthrough_enabled?: boolean | number;
  // Share button in the gallery header (default off).
  allow_sharing?: boolean | number;
  // Image usage licence requests (Issue #2349, default off).
  allow_licence_requests?: boolean | number;
  // Reveal mode (#838)
  reveal_mode?: boolean;
  reveal_at?: string | null;
  revealed_at?: string | null;
  upload_category_id?: number | null;
  guest_upload_max_edge?: number | null;
  hero_photo_id?: number | null;
  total_views?: number;
  total_downloads?: number;
  unique_visitors?: number;
  source_mode?: 'managed' | 'reference' | string;
  external_path?: string | null;
  // Curated selection subfolder of external_path (issue 2356); null = none.
  selection_path?: string | null;
  // Folder watcher opt-in (issue 1187). SQLite hands back 0/1, Postgres a boolean.
  external_watch?: boolean | number | null;
  // Mirror subfolders of uploads and imports as gallery folders (issue 1786).
  folder_structure?: boolean | number | null;
  // Two-stage delivery (issue 1562).
  delivery_status?: 'complete' | 'partial';
  delivery_expected_count?: number | null;
  delivery_due_at?: string | null;
  // 'manual' | 'default' — how the promised date was set.
  delivery_due_source?: string | null;
  delivery_badge_label?: string | null;
  delivery_completed_at?: string | null;
  // Internal delivery deadline, admin area only (migration 423). 'YYYY-MM-DD'.
  internal_deadline?: string | null;
  // Download protection fields
  allow_downloads?: boolean;
  is_priced?: boolean;
  free_photo_count?: number;
  free_quota_available?: boolean;
  photo_price?: number | null;
  purchase_access_days?: number;
  // One-time promo code for the first order's free quota (backend
  // galleryQueryService). Advertised when checkout is configured
  // and the promo has not been redeemed.
  promo_code?: string | null;
  promo_discount_ready?: boolean;
  protection_level?: 'basic' | 'standard' | 'enhanced' | 'maximum';
  disable_right_click?: boolean;
  watermark_downloads?: boolean;
  watermark_text?: string | null;
  enable_devtools_protection?: boolean;
  use_canvas_rendering?: boolean;
  // Hero logo customization fields
  hero_logo_visible?: boolean | null;
  hero_logo_size?: 'small' | 'medium' | 'large' | 'xlarge' | null;
  hero_logo_position?: 'top' | 'center' | 'bottom';
  hero_logo_url?: string | null;
  // Hide the branding logo on the gallery password page (#894).
  // null = default (show); only an explicit false hides it.
  login_logo_visible?: boolean | null;
  // Per-event opt-in for using the hero photo as the social-share
  // preview image (#474). When false, og:image falls back to the
  // brand logo. Defaults false on existing rows so no admin's hero
  // photo gets surfaced via WhatsApp share until they consciously
  // flip it on.
  og_image_share_enabled?: boolean;
  // Opt-in for the public website (issue 2618, migration 379).
  show_on_website?: boolean;
  // Header style settings (decoupled from layout)
  header_style?: 'hero' | 'standard' | 'minimal' | 'none';
  hero_divider_style?: 'wave' | 'straight' | 'angle' | 'curve' | 'none';
  // Hero image anchor position (#162) – keyword or "X% Y%" focal point
  hero_image_anchor?: string;
  // Chapter markers above the categories (issue 2548). 'off' by default.
  chapter_marker_style?: ChapterMarkerStyle;
  // Multilingual texts (issue 2550). 'off' by default.
  text_language_mode?: TextLanguageMode;
  text_primary_language?: string | null;
  text_secondary_language?: string | null;
  // CSS Template
  css_template_id?: number | null;
  // Off = the gallery renders the global Branding theme; on = its own
  // color_theme / css_template_id (backend services/galleryTheme).
  custom_theme_enabled?: boolean | number | null;
  // Photo cap
  photo_cap?: number | null;
  // Download limit (issue 1560). null = unlimited.
  download_limit?: number | null;
  // Draft mode
  is_draft?: boolean;
  // Client access (#172)
  client_access_enabled?: boolean;
  client_pin_entry_enabled?: boolean;
  client_share_token?: string;
  // Set when the API withheld the gallery links because the admin sees this
  // event but cannot act on it (another owner's gallery).
  share_secrets_hidden?: boolean;
  // Team members (issue 743): admin accounts assigned to the gallery, from
  // the event details. Only the owner changes them (can_manage_assignments);
  // the owner or a photos.review holder reviews the uploads held by
  // review_contributor_uploads (can_review_uploads).
  assigned_admins?: AssignedAdmin[];
  // The owner's admin id; null for a legacy ownerless gallery.
  created_by?: number | null;
  can_manage_assignments?: boolean;
  // Whether invoices may be linked to this gallery: its creator or a super
  // admin (the CRM owner rule the server applies).
  can_link_crm?: boolean;
  can_review_uploads?: boolean;
  review_contributor_uploads?: boolean | number;
  // Guest uploads wait for approval the same way (issue 1733).
  moderate_guest_uploads?: boolean | number;
  // Live Slideshow / "Diashow" (migration 138). Token-only fullscreen kiosk
  // link minted on demand; null token = disabled. Settings drive the running
  // projector and can be changed live.
  show_share_token?: string | null;
  // Website embed (migration 363): the token in /gallery/:slug/embed/:token,
  // and the websites allowed to frame it as a JSON array (null = any).
  embed_token?: string | null;
  embed_allowed_origins?: string | null;
  // Event code for the guest entry page /code (migration 367); null = none.
  access_code?: string | null;
  show_interval_ms?: number;
  show_transition?: 'crossfade' | 'cut' | 'slide' | 'kenburns' | 'dipwhite' | 'dipblack';
  show_transition_ms?: number;
  // Watermark MODE only (null=inherit global / true / false). The look lives
  // globally in Settings → Slideshow, not per event.
  show_watermark?: boolean | null;
  // QR overlay MODE (#837) — same tri-state semantics as show_watermark.
  show_qr?: boolean | null;
  // Image fit override (issue 2261); null = inherit the global default.
  show_fit?: 'auto' | 'contain' | 'cover' | null;
  show_colorfilter?: 'none' | 'bw' | 'sepia' | 'warm' | 'cool' | 'vignette';
  // Default photo sort order
  default_photo_sort?: string;
  // Videos ahead of photos in the guest gallery (issue 2263).
  videos_first?: boolean | number;
  // Which photos get the larger tiles (issue 2549), and the admin star rating
  // that makes one in 'rating' mode.
  highlights_mode?: HighlightsMode;
  highlights_threshold?: number;
  // Pre-event reminder override (migration 143)
  event_reminder_disabled?: boolean;
  event_reminder_offset_days?: number | null;
  event_reminder_body_override?: string | null;
  event_reminder_sent_at?: string | null;
}

export type GalleryAccessLevel = 'guest' | 'client';

/** Which photos get the larger tiles (issue 2549). */
export type HighlightsMode = 'off' | 'manual' | 'rating';

export interface GalleryInfo {
  event_name: string;
  // Multilingual texts (issue 2550): the title's texts, while the mode is on.
  text_language_mode?: TextLanguageMode;
  text_primary_language?: string | null;
  text_secondary_language?: string | null;
  translations?: { event_name?: TextTranslations };
  event_type: string;
  event_date: string | null;
  expires_at: string | null;
  is_active: boolean;
  is_expired: boolean;
  requires_password?: boolean;
  color_theme?: string;
  default_photo_sort?: string;
  allow_downloads?: boolean;
  is_priced?: boolean;
  free_photo_count?: number;
  photo_price?: number | null;
  purchase_access_days?: number;
  allow_user_uploads?: boolean;
  // Resolved server-side (#894): false only when the admin hid the logo
  // on this gallery's password page.
  login_logo_visible?: boolean;
  // The gallery's own logo (Event › Custom Event Logo), when it has one.
  hero_logo_url?: string | null;
}

/**
 * A person clustered within one gallery (#1074).
 *
 * `face_count` is scoped to the photos THIS viewer can see, which is not the
 * same as the number of faces stored for them — a guest must never learn how
 * many hidden photos someone appears in. `label` is null until the
 * photographer names them; the UI shows the count instead of inventing a
 * "Person 7", because a number is honest and a fake name is not.
 */
export interface GalleryPerson {
  id: number;
  label: string | null;
  face_count: number;
  cover: {
    face_id: number;
    photo_id: number;
    /** [x, y, w, h] in the pixels of photo_width x photo_height — scale by the rendered size. */
    bbox: [number, number, number, number];
    /**
     * The size the box is measured in: the original's, or for an edited
     * photo its applied edit's delivered image, which the
     * listing's width/height may not be while a newer edit is applied.
     */
    photo_width?: number | null;
    photo_height?: number | null;
    /** The applied edit revision the box is placed in. */
    edit_applied_rev?: number | null;
  } | null;
}

export interface GalleryPeopleResponse {
  people: GalleryPerson[];
  scan: {
    in_progress: boolean;
    scanned: number;
    total: number;
  };
}

/** Camera details read from EXIF (issue 1733, D1). Every field is optional. */
export interface PhotoExif {
  make?: string;
  model?: string;
  lens?: string;
  /** Millimetres. */
  focal_length?: number;
  /** The f-number. */
  aperture?: number;
  /** Seconds. */
  exposure_time?: number;
  iso?: number;
}

export interface Photo {
  id: number;
  filename: string;
  // Original camera filename (e.g. DSC_1234.jpg) — populated for uploads
  // post migration 062. Null for legacy rows. Surfaced in the lightbox
  // when the admin toggles `use_original_filenames` on (#508).
  original_filename?: string | null;
  // The camera name written once at ingest; survives a replace, unlike
  // original_filename (migration 193). What the admin export matches on.
  source_filename?: string | null;
  url: string;
  thumbnail_url?: string;
  // Blurred tile placeholder (issue 1733): a base64 ThumbHash of the
  // thumbnail, painted behind the tile while it loads. Null for photos
  // processed before the column existed and not backfilled.
  thumb_hash?: string | null;
  // Where crops keep the subject (issue 2377), as 0..1 fractions of the
  // photo; null: the centre. Applied as object-position by the object-cover
  // layouts (utils/focalPoint).
  focal_point?: { x: number; y: number } | null;
  hero_url?: string; // Hero-optimized image URL (1920x1080) for full-width hero sections
  // Lightbox preview URL (#492). Set only when the admin has flipped
  // lightbox_preview_enabled in Settings → Thumbnails. Aspect-preserved
  // ≤1920px JPEG.
  preview_url?: string | null;
  // Aspect-preserved ≤1920px source for the fullscreen slideshow (#1015).
  // Always set for image photos, unlike `preview_url` — the slideshow must
  // never fall back to `hero_url`, which is a 16:9 centre crop and makes
  // the "Black Bars (No crop)" fit letterbox an already-cropped frame.
  //
  // The lightbox takes it as its second choice for the same reason (#1166):
  // the same /preview/:id URL, so an install that never flipped the toggle
  // stops serving multi-megabyte originals to display a photo on screen.
  slideshow_url?: string | null;
  // Where the lightbox may load the untouched original once the viewer zooms
  // past fit (issue 1733). Null unless this viewer could download exactly
  // that file anyway; the route decides again on every request.
  full_resolution_url?: string | null;
  type: 'collage' | 'individual' | 'video';
  // Filter category (Portraits, Ceremony …). Since migration 265 never a
  // folder: folders live in folder_id.
  category_id?: number | string | null;
  // Every filter category the photo is in, primary first (issue 2742). Only
  // the primary while several categories per photo are off.
  category_ids?: number[];
  category_name?: string;
  category_slug?: string;
  // The folder the photo lives in (issue 1786); null/absent = gallery root.
  folder_id?: number | null;
  // Delivered as part of a first look (issue 1562). The badge stays after the
  // full gallery lands.
  first_look?: boolean;
  // Drawn as a larger tile where the layout can (issue 2549).
  is_highlight?: boolean;
  // Per-category download permission (#640). Defaults true for uncategorised
  // photos and for categories that pre-date migration 135. The frontend hides
  // the lightbox download button when this is false (event-level allow_downloads
  // also has to be true — they AND together).
  category_allow_downloads?: boolean;
  // Download limit (issue 1560): this gallery already downloaded the photo,
  // so downloading it again is free. Always false on an unlimited gallery.
  download_granted?: boolean;
  // Photo sales: per-photo price override for priced
  // galleries (null = gallery default).
  photo_price?: number | null;
  // Photo sales: signs the cart line (backend modules/photoSales/sellable.js);
  // null when the photo is not for sale.
  sale_token?: string | null;
  // Photo sales (#2348): true when the authenticated customer owns an active
  // completed purchase of this photo in this gallery.
  is_purchased?: boolean;
  // People detected in this photo (#1074). Always present when the feature
  // is on for the event — an empty array means "scanned, nobody found",
  // which is different from the feature being off (see
  // GalleryInfo.event.people_enabled). Hidden and ignored people are
  // filtered out server-side, so this never reveals a person the
  // photographer suppressed.
  person_ids?: number[];
  // Scene tags of this photo (issue 1733), best first. Present only while
  // tagging is on for the gallery (GalleryData.event.tags_enabled).
  tag_keys?: string[];
  // Photo credit (#1561). Present only when the viewer may see names
  // (GalleryData.event.credits_visible). `uploaded_by_guest` tells a nameless
  // guest upload apart from the photographer's own photos.
  credit_name?: string | null;
  uploaded_by_guest?: boolean;
  // Camera details (issue 1733, D1). The key is present only when the
  // gallery shows them to guests; null when the photo carries none.
  exif?: PhotoExif | null;
  size: number;
  uploaded_at: string;
  captured_at?: string; // EXIF capture date (if available)
  sort_order?: number | null; // the photographer's order (null = not arranged)
  // Media type fields
  media_type?: 'photo' | 'video' | 'image';
  mime_type?: string;
  duration?: number; // Duration in seconds for videos
  /** Adaptive stream (HLS master playlist) when one exists and playing it is free for this viewer. */
  hls_url?: string | null;
  video_codec?: string;
  audio_codec?: string;
  width?: number;
  height?: number;
  // Visibility (#172)
  visibility?: 'visible' | 'hidden';
  // Feedback fields
  has_feedback?: boolean;
  average_rating?: number;
  total_ratings?: number;
  comment_count?: number;
  like_count?: number;
  // Per-viewer flag (#590 follow-up). True when the requesting viewer has
  // an active like row for this photo, false otherwise. Computed server-side
  // by gallery.js using the same identity model as galleryFeedback.js
  // (guest_id when a guest token is present, else IP+UA hash fallback).
  // Used to seed the lifted likedPhotoIds Set in grid layouts on mount.
  is_liked?: boolean;
  // The requesting viewer's own star rating, 1-5 (issue 1733). Same identity
  // model and hidden-row rule as `is_liked`; null when unrated and whenever
  // ratings are switched off for the event. Drives the tile rating control.
  my_rating?: number | null;
  favorite_count?: number;
  // Colour labels (#1044). `color_label_count` is aggregate data and follows
  // show_feedback_to_guests; `my_color_label` is the requesting viewer's own
  // label and is always present, so the grid badge survives a refresh even in
  // galleries where feedback isn't shared between guests.
  color_label_count?: number;
  my_color_label?: string | null;
  // Distinct colours OTHER viewers gave this photo (#1178). The lightbox has
  // always shown these as per-colour tallies; without this field the grid
  // could only ever render the viewer's own label, so a colour set by someone
  // else was visible in fullscreen and invisible on the tile. Empty when the
  // gallery has show_feedback_to_guests off — it is other people's feedback.
  other_color_labels?: string[];
  // Approve / reject (issue 744). The tallies follow show_feedback_to_guests
  // like color_label_count; the viewer's own decision and reason do not.
  approved_count?: number;
  rejected_count?: number;
  my_decision?: 'approved' | 'rejected' | null;
  my_decision_reason?: string | null;
}

// Download resolutions (#858).
export type DownloadJobStatus = 'pending' | 'building' | 'ready' | 'failed';

export interface DownloadResolutionChoice {
  id: string; // 'original' | '<width>x<height>'
  label: string;
  width: number | null;
  height: number | null;
}

export interface DownloadJobState {
  status: DownloadJobStatus;
  resolution: string;
  photo_count: number;
  size_bytes: number | null;
  error?: string;
  /** Set on a ready job the download limit would now refuse (issue 1560). */
  download_limit_reached?: { limit?: number; used?: number; remaining?: number };
  /**
   * "Email me when it is ready" (issue 1733). Present only while the job is
   * being prepared and the server holds an address for this visitor.
   */
  notify?: 'available' | 'requested';
  /**
   * A ready job the server would no longer hand over (past its retention, or
   * the gallery changed since) that the sweep has not removed yet.
   */
  unavailable?: boolean;
}

export interface PhotoCategory {
  id: number | string;
  name: string;
  slug: string;
  is_global: boolean;
  hero_photo_id?: number | null;
  // Per-category download opt-out (#640). false hides the download affordance
  // for this category — including a folder's own "download folder" button.
  allow_downloads?: boolean;
  // Folder vs filter (#1160). A filter category leaves its photos in the root
  // grid and narrows it when picked; a folder CONTAINS them — they are absent
  // from the root grid and only render once the guest opens the folder.
  is_folder?: boolean;
  // Nesting (issue 1786): the parent folder, null = top level. Only folders
  // nest, at most three levels deep.
  parent_id?: number | null;
  // Chapter marker (issue 2548). Present only while the gallery shows
  // markers and the category is part of the storyline; plain text, the
  // heading falls back to the category name.
  chapter?: ChapterMarkerText;
  // Hand-written names in other languages (issue 2550), language → text.
  // Present only while the gallery's text language mode is on.
  translations?: { name?: TextTranslations };
}

export type ChapterMarkerStyle = 'off' | 'divider' | 'hero';

/** Multilingual gallery texts (issue 2550). */
export type TextLanguageMode = 'off' | 'visitor' | 'bilingual';
/** language code → text, the default text excluded. */
export type TextTranslations = Partial<Record<string, string>>;

export interface ChapterMarkerText {
  heading: string | null;
  subheading: string | null;
  // Wall-clock time of day, 'HH:MM' (24 h).
  time: string | null;
  location: string | null;
  // Hand-written texts in other languages (issue 2550); time is not text.
  translations?: { heading?: TextTranslations; subheading?: TextTranslations; location?: TextTranslations };
  // Filled in by the client for bilingual mode: the secondary language's
  // heading and subheading, shown smaller below the primary ones.
  secondary?: { heading: string | null; subheading: string | null };
}

// Two-stage delivery (issue 1562) as the guest payload carries it. Absent or
// null for an ordinary gallery.
export interface GalleryDelivery {
  status: 'partial' | 'complete';
  expected_count: number | null;
  delivered_count: number;
  // Skeleton tiles to draw below the delivered photos; already capped.
  placeholder_count: number;
  due_at: string | null;
  // Badge text; null = the translated default ("First look").
  badge_label: string | null;
}

export interface GalleryData {
  pagination?: { page: number; limit: number; total: number; has_more: boolean };
  event: {
    id: number;
    event_name: string;
    is_priced?: boolean;
    event_type: string;
    /** Server-derived capability; never contains the private client link or PIN. */
    client_pin_entry_available?: boolean;
    event_date: string | null;
    // Download resolutions (#858). `choices` is empty when the picker is off,
    // so the UI never offers a size the server would reject.
    download_resolution?: {
      standard: string;
      picker_enabled: boolean;
      choices: DownloadResolutionChoice[];
      /** Downloads carry a watermark (global branding or the gallery's own flag). */
      watermarked?: boolean;
    };
    welcome_message?: string;
    color_theme?: string;
    expires_at: string | null;
    allow_user_uploads?: boolean;
    upload_category_id?: number | null;
    hero_photo_id?: number | null;
    allow_downloads?: boolean;
    // Two-stage delivery (issue 1562).
    delivery?: GalleryDelivery | null;
    /** True when a pre-built download zip is on disk, so "download all" can skip the build. */
    download_zip_ready?: boolean;
    // Download limit (issue 1560). null = unlimited. Counted in distinct
    // photos; `downloads_remaining` is null when there is no limit.
    download_limit?: number | null;
    downloads_used?: number;
    downloads_remaining?: number | null;
    // A share-link guest of a limited gallery: downloads are preview-size
    // copies, and only the client draws on the quota.
    download_preview_only?: boolean;
    disable_right_click?: boolean;
    watermark_downloads?: boolean;
    watermark_text?: string;
    require_password?: boolean;
    protection_level?: 'basic' | 'standard' | 'enhanced' | 'maximum';
    image_quality?: number;
    use_canvas_rendering?: boolean;
    enable_devtools_protection?: boolean;
    overlay_protection?: boolean;
    // Hero logo customization fields
    hero_logo_visible?: boolean | null;
    hero_logo_size?: 'small' | 'medium' | 'large' | 'xlarge' | null;
    hero_logo_position?: 'top' | 'center' | 'bottom';
    hero_logo_url?: string | null;
    // Resolved server-side (#894): false only when the admin hid the
    // logo on this gallery's password page.
    login_logo_visible?: boolean;
    // Header style settings (decoupled from layout)
    header_style?: 'hero' | 'standard' | 'minimal' | 'none';
    hero_divider_style?: 'wave' | 'straight' | 'angle' | 'curve' | 'none';
    // Hero image anchor position (#162) – keyword or "X% Y%" focal point
    hero_image_anchor?: string;
    // Chapter markers above the categories (issue 2548).
    chapter_marker_style?: ChapterMarkerStyle;
    // Multilingual texts (issue 2550): the texts are present only while the mode is on.
    text_language_mode?: TextLanguageMode;
    text_primary_language?: string | null;
    text_secondary_language?: string | null;
    translations?: { event_name?: TextTranslations; welcome_message?: TextTranslations };
    // Default photo sort order
    default_photo_sort?: string;
    // Live refresh (issue 1733, C5): poll /photos/state for new photos.
    live_refresh?: boolean;
    // Media this viewer will see once processing finishes (issue 2263).
    media_processing?: boolean;
    // Videos ahead of photos, the chosen sort within each (issue 2263).
    videos_first?: boolean;
    // Mirror of admin's `general_use_original_filenames_for_downloads`.
    // When true, the lightbox surfaces each photo's `original_filename`
    // alongside the position counter (#508).
    use_original_filenames?: boolean;
    // Neutral photo labels (issue 1733, E6): guests see "Photo 12 of 84"
    // instead of a filename. Display only; downloads keep their names.
    neutral_photo_labels?: boolean;
    // First-visit walkthrough (issue 2551): shown once, reopenable.
    walkthrough_enabled?: boolean;
    album_drafts_enabled?: boolean;
    // The gallery's share link for the header Share button; null when the
    // photographer switched sharing off.
    share_url?: string | null;
    // "People in this gallery" (#1074). False whenever the global `faces`
    // flag is off, detection is off for this event, or the photographer
    // chose to keep the people strip to themselves. The whole face UI hangs
    // off this one boolean.
    people_enabled?: boolean;
    // Guests may find their photos with a selfie (issue 2355).
    selfie_search_enabled?: boolean;
    // Automatic scene tags (issue 1733): the feature flag and the gallery's
    // own switch are both on.
    tags_enabled?: boolean;
    // Several categories per photo (issue 2742): the category filter takes
    // more than one, and a photo has to be in all of them.
    multi_category?: boolean;
    // Uploader names (#1561). guest_name_mode drives the upload dialog's name
    // step; credits_visible says whether photos carry credit_name at all.
    guest_name_mode?: GuestNameMode;
    credits_visible?: boolean;
    // Longest edge guest photos are scaled to before upload (issue 1733).
    guest_upload_max_edge?: number | null;
  };
  categories?: PhotoCategory[];
  // Tags in use among the photos this viewer may see, most used first
  // (issue 1733). Absent while tagging is off for the gallery.
  tags?: Array<{ key: string; count: number }>;
  photos: Photo[];
  // Reveal mode (#838): the server returns the event shell with photos: []
  // and this flag while the gallery is hidden from guests.
  hidden_until_reveal?: boolean;
  reveal_at?: string | null;
}

export interface ResolvedGalleryIdentifier {
  slug: string;
  token: string;
  matchType: string;
  share_link: string;
  share_path: string;
  share_url: string;
  short_enabled: boolean;
  requires_password: boolean;
}

// Auth types
export interface AdminUser {
  id: number;
  username: string;
  email: string;
  mustChangePassword?: boolean;
  role?: {
    name: string;
    displayName: string;
  };
  roleId?: number;
  roleName?: string;
  roleDisplayName?: string;
  isActive?: boolean;
  lastLogin?: string | null;
  lastLoginIp?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  createdByUsername?: string;
  // Photo credit for the account's uploads when a file has no EXIF name
  // (issue 743).
  creditName?: string | null;
  /**
   * Whether a first SSO login may link to this admin by email
   * (admin_users.email_link_eligible, migration 227). Undefined on a backend
   * that predates the column — callers read that as eligible.
   */
  emailLinkEligible?: boolean;
}

export interface LoginResponse {
  token: string;
  user: AdminUser;
}

// Two-step admin login: when MFA is enabled, POST /auth/admin/login returns
// this challenge instead of a session (no cookie yet). The mfaToken is a
// short-lived (5 min) JWT exchanged at POST /auth/admin/login/mfa.
export interface MfaChallengeResponse {
  mfaRequired: true;
  mfaToken: string;
  // The account has a passkey that can stand in for the code (issue 1733).
  passkeyAvailable?: boolean;
}

export type AdminLoginResponse = LoginResponse | MfaChallengeResponse;

export function isMfaChallenge(res: AdminLoginResponse): res is MfaChallengeResponse {
  return (res as MfaChallengeResponse).mfaRequired === true;
}

export interface GalleryAuthResponse {
  token: string;
  event: {
    id: number;
    event_name: string;
    event_type: string;
    event_date: string;
    welcome_message?: string;
    color_theme?: string;
    expires_at: string;
    allow_user_uploads?: boolean;
    upload_category_id?: number | null;
    require_password?: boolean;
    photo_cap?: number | null;
    download_limit?: number | null;
  };
  accessLevel?: GalleryAccessLevel;
  viaCustomer?: boolean;
  viaClientPin?: boolean;
  // Opened with the full link of a gallery with a curated selection (issue 2356).
  full_view?: boolean;
}

// Role and Permission types
export interface AdminRole {
  id: number;
  name: string;
  displayName: string;
  description?: string;
  isSystem?: boolean;
  priority?: number;
}

export interface AdminPermissions {
  role: {
    name: string;
    displayName: string;
  } | null;
  permissions: string[];
}

export interface AdminInvitation {
  id: number;
  email: string;
  roleName: string;
  invitedBy: string;
  expiresAt: string;
  createdAt: string;
}
