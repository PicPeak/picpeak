import { api } from '../config/api';

export interface PublicSettings {
  photo_sales_checkout_configured?: boolean;
  photo_sales_providers?: Array<'stripe' | 'snipcart'>;
  photo_sales_preferred_provider?: 'stripe' | 'snipcart' | null;
  snipcart_api_key?: string | null;
  branding_company_name: string;
  branding_company_tagline: string;
  branding_support_email: string;
  branding_footer_text: string;
  branding_watermark_enabled: boolean;
  branding_watermark_logo_url: string;
  branding_watermark_position: 'bottom-right' | 'bottom-left' | 'top-right' | 'top-left' | 'center';
  branding_watermark_opacity: number;
  branding_watermark_size: number;
  branding_favicon_url: string;
  branding_logo_url: string;
  branding_logo_url_dark?: string;
  branding_logo_size?: string;
  branding_logo_max_height?: number;
  /**
   * Logo placement. 'left' | 'center' | 'right' = inside the gallery
   * header. 'sidepanel' = moved into the admin sidebar's brand row
   * (admin chrome only — gallery falls back to 'left').
   */
  branding_logo_position?: 'left' | 'center' | 'right' | 'sidepanel';
  branding_logo_display_mode?: 'logo_only' | 'text_only' | 'logo_and_text';
  branding_logo_display_header?: boolean;
  branding_logo_display_hero?: boolean;
  branding_hide_powered_by?: boolean;
  /**
   * Force the entire site into a specific color mode (instance-wide).
   * 'dark' or 'light' override user/system preference; null = no force.
   * AdminDarkModeContext + ThemeContext both honor this.
   */
  branding_force_color_mode?: 'dark' | 'light' | null;
  /** Status hues picked in Branding › Colours; missing keys use tokens.css. */
  branding_status_colors?: Partial<Record<'success' | 'warning' | 'danger' | 'info' | 'storno', string>>;
  /**
   * Login-page-only branding (#354 follow-up). Applies exclusively to
   * /admin/login and /customer/login. Defaults: frame on, size 'medium'.
   */
  branding_login_logo_frame_enabled?: boolean;
  branding_login_logo_size?: 'small' | 'medium' | 'large' | 'xlarge';
  // Studio website the gallery's logo and name link to. Empty = no link.
  branding_website_url?: string;
  // Footer overhaul (#441 + #440). Empty strings mean "hide".
  branding_facebook_url?: string;
  branding_instagram_url?: string;
  branding_whatsapp_url?: string;
  branding_twitter_url?: string;
  branding_youtube_url?: string;
  branding_promo_markdown?: string;
  // Global default for the gallery info banner (#932).
  branding_info_markdown?: string;
  branding_promo_position?: 'above_footer' | 'below_footer';
  // Per-install promo banner alignment (#482). Defaults to 'center'
  // so the banner aligns with the gallery footer's centering.
  branding_promo_alignment?: 'left' | 'center' | 'right';
  theme_config: any;
  default_language: string;
  enable_analytics: boolean;
  general_date_format: string | { format: string; locale: string };
  /** '12h' or '24h' — controls how times are rendered in admin +
   *  customer views. Storage is always 24h; only display toggles. */
  general_time_format?: '12h' | '24h';
  /** The instance time zone a date-only gallery expiry ends its day in;
   *  expiry dates are shown as their day there (useLocalizedDate.formatExpiry). */
  expiry_time_zone?: string | null;
  /** Dashboard CRM-overview tile visibility. All default true; only
   *  explicit false hides the matching tile. */
  crm_overview_show_revenue?: boolean;
  crm_overview_show_outstanding?: boolean;
  crm_overview_show_quotes?: boolean;
  crm_overview_show_invoices?: boolean;
  enable_recaptcha: boolean;
  recaptcha_site_key: string | null;
  maintenance_mode: boolean;
  umami_enabled: boolean;
  // Pluggable trackers (#663 Phase 1). Only the provider is public; a
  // missing value falls back to the legacy umami_enabled flag.
  analytics_tracker_provider?: 'none' | 'umami' | 'rybbit';
  analytics_honor_do_not_track?: boolean;
  // Deprecated compatibility field: always empty; custom scripts are disabled.
  analytics_custom_head_html?: string;
  // Upload settings
  allowed_file_types?: string;
  // #613 — per-batch file count limit, surfaced so the guest UserPhotoUpload
  // modal can render the real number in `upload.fileRequirements` and refuse
  // oversized batches client-side. Backend enforces the same value too.
  general_max_files_per_upload?: number;
  // #613 follow-up — per-file size limit (MB), surfaced so the guest upload
  // modal shows the real limit and guards client-side. Backend enforces it too.
  general_max_file_size_mb?: number;
  // Per-file video limit (MB), which guest uploads honour (issue 2315).
  general_max_video_size_mb?: number;
  // Event field requirements
  event_require_customer_name?: boolean;
  event_require_customer_email?: boolean;
  event_require_admin_email?: boolean;
  event_require_event_date?: boolean;
  event_require_expiration?: boolean;
  event_default_require_password?: boolean;
  event_default_feedback_enabled?: boolean;
  // Uploader names (#1561)
  event_default_guest_name_mode?: 'off' | 'optional' | 'required';
  event_default_show_credits_to_guests?: boolean;
  // Per-type feedback defaults (#1044) — seed the create form's feedback panel.
  event_default_allow_ratings?: boolean;
  event_default_allow_likes?: boolean;
  event_default_allow_favorites?: boolean;
  event_default_allow_comments?: boolean;
  event_default_allow_reactions?: boolean;
  event_default_allow_color_labels?: boolean;
  event_default_allow_decisions?: boolean;
  event_default_allow_favorite_lists?: boolean;
  event_default_keybind_mode?: 'colors' | 'lightroom';
  event_default_notify_marks_changed?: boolean;
  event_default_notify_marks_delay_seconds?: number;
  // Download limit default (issue 1560). null = unlimited.
  event_default_download_limit?: number | null;
  event_default_photo_sort?: string;
  gallery_show_filter_bar?: boolean;
  // Maximum lightbox zoom in percent of the original's pixels (issue 2281), 100–1000.
  gallery_lightbox_max_zoom_percent?: number;
  event_phone_field_enabled?: boolean;
  // SEO meta tags (consumed by RobotsMetaTags)
  seo_meta_noindex?: boolean;
  seo_meta_nofollow?: boolean;
  seo_meta_noai?: boolean;
  /** Event codes are switched on (issue 2495; opt-in, default off). */
  general_event_codes_enabled?: boolean;
  /** The site root leads to the event-code page /code (issue 2495); only true while event codes are on. */
  general_root_event_code_page?: boolean;
  // OIDC SSO (#798) — drives the "Sign in with SSO" button on /admin/login.
  oidc_enabled?: boolean;
  oidc_button_label?: string;
  /** Effective flag (phase 2): the API refuses password logins right now. */
  oidc_local_login_disabled?: boolean;
  /**
   * Passkey login (issue 1733): the origin passkeys are bound to, or null when
   * the login page should not offer one. Compare with window.location.origin.
   */
  passkey_origin?: string | null;
  /**
   * The public address guests reach this install on (issue 2630): FRONTEND_URL
   * or the Site URL setting, or null when neither is configured (or loopback).
   * Read it through usePublicBaseUrl().
   */
  public_site_url?: string | null;
}

export const publicSettingsService = {
  // Get public settings (no authentication required)
  async getPublicSettings(): Promise<PublicSettings> {
    const response = await api.get<PublicSettings>('/public/settings');
    return response.data;
  }
};
