import React, { useState, useRef, useEffect, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { 
  Calendar,
  Mail,
  Lock,
  Clock,
  Palette,
  ArrowUpDown,
  Eye,
  EyeOff,
  Image,
  Key,
  Download,
  Shield,
  FolderOpen
} from 'lucide-react';
import { addDays } from 'date-fns';
import { toast } from 'react-toastify';

import { Button, Input, Card, Notice, PasswordGenerator, LocalizedDateInput, TimeField } from '../../components/common';
import { ExpiryPresets, EXPIRY_PRESET_DAYS } from '../../components/admin/ExpiryPresets';
import { ThemeCustomizerEnhanced, GalleryPreview, WelcomeMessageEditor, FeedbackSettings } from '../../components/admin';
import { CustomerAccountPicker } from '../../components/admin/CustomerAccountPicker';
import { SectionPageHeader } from '../../components/admin/SectionPageHeader';
import { TeamMemberPicker } from '../../components/admin/TeamMemberPicker';
import { GalleryRecipientsList } from '../../components/admin/GalleryRecipientsList';
import { useFeatureEnabled } from '../../contexts/FeatureFlagsContext';
import { accountName, galleryRecipients } from '../../utils/galleryRecipients';
import { UploaderNameSettings } from '../../components/admin/UploaderNameSettings';
import type { AssignedAdmin, GuestNameMode } from '../../types';
import { useMutation, useQuery } from '@tanstack/react-query';
import { eventsService } from '../../services/events.service';
import { useLocalizedDate } from '../../hooks/useLocalizedDate';
import { categoriesService } from '../../services/categories.service';
import { settingsService } from '../../services/settings.service';
import { usePublicSettings } from '../../hooks/usePublicSettings';
import { cssTemplatesService } from '../../services/cssTemplates.service';
import { eventTypesService } from '../../services/eventTypes.service';
import { userManagementService } from '../../services/userManagement.service';
import { useAdminAuth } from '../../contexts/AdminAuthContext';
import { useTranslation } from 'react-i18next';
import { ThemeConfig, GALLERY_THEME_PRESETS, matchThemePreset } from '../../types/theme.types';
import { DEFAULT_PHOTO_SORT_OPTIONS } from '../../constants/photoSort';
import { usePermission } from '../../hooks/usePermission';
import { ExternalFolderPicker } from './event-details/ExternalFolderPicker';
import { ThemeDisplay } from '../../components/admin';
import { Code } from 'lucide-react';
import { todayIsoDate } from '../../utils/localDate';
import { radioGroupKeyDown } from '../../utils/ariaKeyboard';
import { useProjectPrefill } from './projects/useProjectPrefill';
import { projectsService } from '../../services/projects.service';
import { PhotographerPresetPicker } from '../../components/admin/PhotographerPresetPicker';
import {
  applyPhotographerPreset,
  capturePresetSnapshot,
  restorePresetSnapshot,
  VALID_PROTECTION_LEVELS,
  type PrePresetSnapshot,
  type PhotographerPreset,
  type PhotographerPresetFieldKey,
  type PhotographerPresetId,
  type ProtectionLevel,
} from '../../constants/photographerPresets';

interface FormData {
  event_type: string;
  event_name: string;
  event_date: string;
  // Migration 137 — calendar time fields. Defaults to full-day so the
  // existing UX is unchanged for admins who never touch the toggle.
  // When `is_full_day` is true, the time fields are ignored by the
  // backend regardless of their value.
  event_time_start: string;
  event_time_end: string;
  is_full_day: boolean;
  customer_name: string;
  customer_email: string;
  customer_phone: string;
  admin_email: string;
  require_password: boolean;
  password: string;
  confirm_password: string;
  welcome_message: string;
  theme_preset: string;
  theme_config: ThemeConfig;
  expires_in_days: number;
  allow_user_uploads: boolean;
  upload_category_id: number | null;
  // Uploader names (#1561), seeded from Settings → Event Defaults.
  guest_name_mode: GuestNameMode;
  show_credits_to_guests: boolean;
  css_template_id: number | null;
  // Off: the gallery follows the global Branding theme (and any later change
  // to it); on: theme_config / css_template_id are this gallery's own.
  custom_theme_enabled: boolean;
  // Photo source: upload, or an external folder imported right away.
  source_mode: 'managed' | 'reference';
  external_path: string;
  external_watch: boolean;
  import_now: boolean;
  photo_cap: number;
  // Download limit (issue 1560). 0 = unlimited.
  download_limit: number;
  allow_downloads: boolean;
  watermark_downloads: boolean;
  watermark_text: string;
  protection_level: ProtectionLevel;
  disable_right_click: boolean;
  is_priced: boolean;
  free_photo_count: number;
  photo_price: number;
  purchase_access_days: number;
  feedback_settings: {
    feedback_enabled: boolean;
    allow_ratings: boolean;
    allow_likes: boolean;
    allow_comments: boolean;
    allow_favorites: boolean;
    allow_reactions: boolean;
    allow_color_labels: boolean;
    allow_decisions?: boolean;
    allow_favorite_lists?: boolean;
    allow_selection_submit?: boolean;
    allow_annotations?: boolean;
    // Optional, mirroring the shared FeedbackSettings contract — the
    // <FeedbackSettings> editor's onChange emits that shape.
    keybind_mode?: 'colors' | 'lightroom';
    require_name_email: boolean;
    moderate_comments: boolean;
    show_feedback_to_guests: boolean;
    identity_mode?: 'simple' | 'guest' | 'shared';
    // Guest identity before downloading (issue 2503).
    require_guest_for_download?: boolean;
    guest_privacy_text?: string | null;
    notify_marks_changed?: boolean;
    notify_marks_delay_seconds?: number;
  };
  // Client access (#172)
  client_access_enabled: boolean;
  client_password: string;
  // Default photo sort
  default_photo_sort: string;
  // Customer accounts assigned to this event (#354). The state holds
  // the full picker selection so chips render without an extra fetch;
  // only the ids are sent to the backend on submit.
  customer_accounts: Array<{ id: number; email: string; displayName: string | null }>;
  // Team members (issue 743) and whether their uploads wait for review.
  assigned_admins: AssignedAdmin[];
  review_contributor_uploads: boolean;
}

// Fallback event types (used when API is unavailable)
const FALLBACK_EVENT_TYPES = [
  { value: 'wedding', name: 'Wedding', emoji: '💒', theme_preset: 'elegantWedding' },
  { value: 'birthday', name: 'Birthday', emoji: '🎂', theme_preset: 'birthdayFun' },
  { value: 'corporate', name: 'Corporate', emoji: '🏢', theme_preset: 'corporateTimeline' },
  { value: 'other', name: 'Other', emoji: '📸', theme_preset: 'default' },
];

export const CreateEventPage: React.FC = () => {
  const navigate = useNavigate();
  const { t } = useTranslation();
  const { format } = useLocalizedDate();
  const isMountedRef = useRef(true);
  // Re-entrancy guard for the create submit. The Button's
  // `disabled={createMutation.isPending}` covers the ordinary double-click, but
  // not a submission that never touches the button (implicit form submission,
  // a programmatic requestSubmit) — those raced two POSTs onto the same slug,
  // one of which 500'd on `events_slug_unique` (QA 7.03).
  const isSubmittingRef = useRef(false);
  const [showThemeCustomizer, setShowThemeCustomizer] = useState(false);
  
  // Re-arm on every effect run so React Strict Mode's mount→cleanup→mount
  // cycle does not leave the ref permanently false (no toast / redirect, and
  // a second click creates a duplicate event — fork survey A6 / #1563).
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);
  
  const [formData, setFormData] = useState<FormData>({
    event_type: 'wedding',
    event_name: '',
    event_date: todayIsoDate(),
    event_time_start: '',
    event_time_end: '',
    is_full_day: true,
    customer_name: '',
    customer_email: '',
    customer_phone: '',
    admin_email: '',
    require_password: true,
    password: '',
    confirm_password: '',
    welcome_message: '',
    theme_preset: 'elegantWedding',
    theme_config: GALLERY_THEME_PRESETS.elegantWedding.config,
    expires_in_days: 30,
    allow_user_uploads: false,
    upload_category_id: null,
    guest_name_mode: 'off',
    show_credits_to_guests: false,
    css_template_id: null,
    custom_theme_enabled: false,
    source_mode: 'managed',
    external_path: '',
    external_watch: true,
    import_now: true,
    photo_cap: 0,
    download_limit: 0,
    allow_downloads: true,
    watermark_downloads: false,
    watermark_text: '',
    protection_level: 'standard',
    disable_right_click: false,
    is_priced: false,
    free_photo_count: 0,
    photo_price: 0,
    purchase_access_days: 30,
    feedback_settings: {
      feedback_enabled: false,
      allow_ratings: true,
      allow_likes: true,
      allow_comments: true,
      allow_favorites: true,
      allow_reactions: true,
      allow_color_labels: false,
      allow_decisions: false,
      allow_favorite_lists: false,
      allow_selection_submit: false,
      keybind_mode: 'colors',
      require_name_email: false,
      moderate_comments: true,
      show_feedback_to_guests: true,
      identity_mode: 'simple',
      notify_marks_changed: false,
      notify_marks_delay_seconds: 120,
    },
    client_access_enabled: false,
    client_password: '',
    default_photo_sort: 'upload_date_desc',
    customer_accounts: [],
    assigned_admins: [],
    review_contributor_uploads: false,
  });

  const [selectedPresetId, setSelectedPresetId] = useState<PhotographerPresetId | null>(null);
  const [dirtyPresetFields, setDirtyPresetFields] = useState<Set<PhotographerPresetFieldKey>>(() => new Set());
  const [preservedPresetFields, setPreservedPresetFields] = useState<PhotographerPresetFieldKey[]>([]);
  // Refs read by async settings/branding effects so late-arriving queries or
  // window-focus refetches never overwrite an applied preset or manual edits.
  const presetAppliedRef = useRef(false);
  const presetOwnsThemeRef = useRef(false);
  const prePresetSnapshotRef = useRef<PrePresetSnapshot | null>(null);
  const dirtyPresetFieldsRef = useRef<Set<PhotographerPresetFieldKey>>(new Set());

  const markPresetFieldDirty = (field: PhotographerPresetFieldKey) => {
    dirtyPresetFieldsRef.current.add(field);
    setDirtyPresetFields((prev) => {
      if (prev.has(field)) return prev;
      const next = new Set(prev);
      next.add(field);
      return next;
    });
  };

  const [errors, setErrors] = useState<Partial<Record<keyof FormData, string>>>({});
  const [showPassword, setShowPassword] = useState(false);

  // Fetch categories for user upload selection
  const { data: categories } = useQuery({
    queryKey: ['categories', 'global'],
    queryFn: () => categoriesService.getGlobalCategories()
  });

  // Fetch enabled CSS templates
  const { data: cssTemplates } = useQuery({
    queryKey: ['css-templates', 'enabled'],
    queryFn: () => cssTemplatesService.getEnabledTemplates()
  });

  // Fetch event types
  const { data: eventTypes } = useQuery({
    queryKey: ['event-types', 'active'],
    queryFn: () => eventTypesService.getActiveEventTypes()
  });

  // Compute event types to use (API data or fallback). Memoised so its
  // identity is stable across renders — otherwise the "Update theme when
  // event type changes" effect below re-runs on every render and silently
  // overwrites the user's Theme Preset selection (#317).
  const availableEventTypes = useMemo(
    () => (eventTypes?.length
      ? eventTypes.map(et => ({
          value: et.slug_prefix,
          name: et.name,
          emoji: et.emoji,
          theme_preset: et.theme_preset
        }))
      : FALLBACK_EVENT_TYPES),
    [eventTypes]
  );

  // The hardcoded initial form value ('wedding') may not exist in the live
  // catalog — the setup wizard can rename or delete the defaults (#800), and
  // the backend now rejects unknown slugs. Snap to the first active type; a
  // user-picked value is always in the list, so this never fights the user.
  useEffect(() => {
    if (!availableEventTypes.length) return;
    if (!availableEventTypes.some(t => t.value === formData.event_type)) {
      setFormData(prev => ({ ...prev, event_type: availableEventTypes[0].value }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [availableEventTypes, formData.event_type]);

  // Fetch default settings
  const { data: settings } = useQuery({
    queryKey: ['admin-settings'],
    queryFn: () => settingsService.getAllSettings()
  });

  const { data: publicSettings } = usePublicSettings();
  // Watching a folder or importing it makes the server import on this admin's
  // behalf, which needs photos.upload (the backend checks it too).
  const canImport = usePermission('photos.upload');

  // Current logged-in admin (used to prefill the admin email field)
  const { user: currentAdmin } = useAdminAuth();

  // Optional: list of admin users — used to populate the email picker when
  // there are multiple admins. Falls back to an empty list silently if the
  // current user lacks `users.view` permission, so basic admins still get
  // the auto-prefill from `currentAdmin` without errors surfacing.
  const { data: adminUsers } = useQuery({
    queryKey: ['admin-users-list'],
    queryFn: async () => {
      try {
        return await userManagementService.getUsers();
      } catch {
        return [];
      }
    },
    staleTime: 5 * 60 * 1000,
    retry: false
  });

  const activeAdmins = useMemo(
    () => (adminUsers || []).filter(u => u.isActive !== false && !!u.email),
    [adminUsers]
  );

  // Auto-prefill admin email with the current user's email exactly once,
  // and only if the field is still empty (don't clobber typed input).
  const didPrefillAdminEmailRef = useRef(false);
  useEffect(() => {
    if (didPrefillAdminEmailRef.current) return;
    if (!currentAdmin?.email) return;
    didPrefillAdminEmailRef.current = true;
    setFormData(prev => (prev.admin_email ? prev : { ...prev, admin_email: currentAdmin.email }));
  }, [currentAdmin?.email]);

  // Get field requirements (default to true if not set)
  const requireCustomerName = publicSettings?.event_require_customer_name !== false;
  // Customer accounts (#354) the portal email can reach are recipients too:
  // with one picked, the inline customer email is optional even where the
  // setting requires it. Same rule as the backend (eventCreationService):
  // customers.events, and active accounts that can sign in.
  const portalEnabled = useFeatureEnabled('customerPortal');
  const canAnnounceToAccounts = usePermission('customers.events');
  // The team picker lists admin accounts, which needs events.edit.
  const canPickTeam = usePermission('events.edit');
  const recipients = galleryRecipients(formData.customer_email, formData.customer_accounts, {
    portalEnabled,
    includeAccounts: canAnnounceToAccounts,
    prefersGalleryEmail: !!formData.welcome_message?.trim() || formData.client_access_enabled,
  });
  const picksAccounts = recipients.accounts.length > 0;
  const requireCustomerEmail = publicSettings?.event_require_customer_email !== false && !picksAccounts;
  // Announced only through the customer portal, which opens the gallery
  // without its password — so the backend generates one that just keeps the
  // share link locked, and the admin has nothing to type.
  const portalOnly = picksAccounts && !formData.customer_email.trim();
  const phoneFieldEnabled = publicSettings?.event_phone_field_enabled === true;
  const requireAdminEmail = publicSettings?.event_require_admin_email !== false;
  const requireEventDate = publicSettings?.event_require_event_date !== false;
  const requireExpiration = publicSettings?.event_require_expiration !== false;

  // Update default expiration days and image protection level when settings are loaded
  useEffect(() => {
    if (!settings) return;
    const defaultExp = settings.general_default_expiration_days;
    const rawProt = settings.default_protection_level;
    const defaultProt = typeof rawProt === 'string' && VALID_PROTECTION_LEVELS.includes(rawProt as ProtectionLevel)
      ? (rawProt as ProtectionLevel)
      : null;

    if (presetAppliedRef.current) {
      if (prePresetSnapshotRef.current) {
        if (defaultExp && !dirtyPresetFieldsRef.current.has('expires_in_days')) {
          prePresetSnapshotRef.current = {
            ...prePresetSnapshotRef.current,
            expires_in_days: defaultExp,
          };
        }
        if (defaultProt && !dirtyPresetFieldsRef.current.has('protection_level')) {
          prePresetSnapshotRef.current = {
            ...prePresetSnapshotRef.current,
            protection_level: defaultProt,
          };
        }
      }
      return;
    }

    setFormData(prev => {
      let next = prev;
      if (defaultExp && !dirtyPresetFieldsRef.current.has('expires_in_days') && prev.expires_in_days !== defaultExp) {
        next = { ...next, expires_in_days: defaultExp };
      }
      if (defaultProt && !dirtyPresetFieldsRef.current.has('protection_level') && prev.protection_level !== defaultProt) {
        next = { ...next, protection_level: defaultProt };
      }
      return next;
    });
  }, [settings]);

  // Settings defaults for a new gallery, applied once when public settings
  // first load, before the user has interacted. The form sends every one of
  // these fields explicitly, so seeding them here is what makes the Settings
  // defaults reach a gallery created through the UI; the server-side
  // fallbacks only cover callers that omit them (the v1 API).
  // - require_password: "Require password by default" (#317)
  // - download_limit: Settings > Events (issue 1560)
  // - default_photo_sort: Settings > Events
  // - uploader names (#1561)
  // - guest feedback: the master toggle (#520) and the per-type ones (#1044),
  //   see feedbackDefaults.js
  // Each key is applied once, the first time it is defined: /public/settings
  // always sends all of them, but tests mock partial settings.
  const settingsDefaultsApplied = useRef(new Set<string>());
  // The photo order follows the setting until the admin picks one: a cached
  // settings payload can arrive before the refetch after a save, and the
  // fresh default must still win then.
  const photoSortChosen = useRef(false);
  const defaultPhotoSort = publicSettings?.event_default_photo_sort;
  useEffect(() => {
    if (!defaultPhotoSort || photoSortChosen.current) return;
    setFormData(prev => (prev.default_photo_sort === defaultPhotoSort ? prev : { ...prev, default_photo_sort: defaultPhotoSort }));
  }, [defaultPhotoSort]);
  useEffect(() => {
    if (!publicSettings) return;
    const applied = settingsDefaultsApplied.current;
    const take = (key: keyof typeof publicSettings) => {
      if (applied.has(key) || publicSettings[key] === undefined) return false;
      applied.add(key);
      return true;
    };
    const requirePassword = take('event_default_require_password');
    const downloadLimit = take('event_default_download_limit');
    const guestNameMode = take('event_default_guest_name_mode');
    const feedbackEnabled = take('event_default_feedback_enabled');
    const notifyMarksChangedDefault = take('event_default_notify_marks_changed');
    const notifyMarksDelayDefault = take('event_default_notify_marks_delay_seconds');
    if (!requirePassword && !downloadLimit && !guestNameMode && !feedbackEnabled && !notifyMarksChangedDefault && !notifyMarksDelayDefault) return;
    const presetActive = presetAppliedRef.current;
    const dirty = dirtyPresetFieldsRef.current;
    if (presetActive && prePresetSnapshotRef.current) {
      const snap = { ...prePresetSnapshotRef.current };
      if (requirePassword && !dirty.has('require_password')) {
        snap.require_password = publicSettings.event_default_require_password !== false;
      }
      if (downloadLimit && !dirty.has('download_limit')) {
        snap.download_limit = publicSettings.event_default_download_limit || 0;
      }
      if ((feedbackEnabled || notifyMarksChangedDefault || notifyMarksDelayDefault) && !dirty.has('feedback_settings')) {
        snap.feedback_settings = {
          ...snap.feedback_settings,
          ...(feedbackEnabled ? {
            feedback_enabled: publicSettings.event_default_feedback_enabled === true,
            allow_ratings: publicSettings.event_default_allow_ratings !== false,
            allow_likes: publicSettings.event_default_allow_likes !== false,
            allow_favorites: publicSettings.event_default_allow_favorites !== false,
            allow_comments: publicSettings.event_default_allow_comments !== false,
            allow_reactions: publicSettings.event_default_allow_reactions !== false,
            allow_color_labels: publicSettings.event_default_allow_color_labels === true,
            allow_decisions: publicSettings.event_default_allow_decisions === true,
            allow_favorite_lists: publicSettings.event_default_allow_favorite_lists === true,
            keybind_mode: publicSettings.event_default_keybind_mode === 'lightroom' ? 'lightroom' : 'colors',
          } : {}),
          ...(notifyMarksChangedDefault ? {
            notify_marks_changed: publicSettings.event_default_notify_marks_changed === true,
          } : {}),
          ...(notifyMarksDelayDefault ? {
            notify_marks_delay_seconds: typeof publicSettings.event_default_notify_marks_delay_seconds === 'number'
              ? publicSettings.event_default_notify_marks_delay_seconds
              : 120,
          } : {}),
        };
      }
      prePresetSnapshotRef.current = snap;
    }
    setFormData(prev => {
      const next = { ...prev };
      if (requirePassword && !presetActive && !dirty.has('require_password')) {
        next.require_password = publicSettings.event_default_require_password !== false;
      }
      if (downloadLimit && !presetActive && !dirty.has('download_limit')) {
        next.download_limit = publicSettings.event_default_download_limit || 0;
      }
      if (guestNameMode) {
        next.guest_name_mode = publicSettings.event_default_guest_name_mode || 'off';
        next.show_credits_to_guests = publicSettings.event_default_show_credits_to_guests === true;
      }
      if ((feedbackEnabled || notifyMarksChangedDefault || notifyMarksDelayDefault) && !presetActive && !dirty.has('feedback_settings')) {
        next.feedback_settings = {
          ...prev.feedback_settings,
          ...(feedbackEnabled ? {
            feedback_enabled: publicSettings.event_default_feedback_enabled === true,
            allow_ratings: publicSettings.event_default_allow_ratings !== false,
            allow_likes: publicSettings.event_default_allow_likes !== false,
            allow_favorites: publicSettings.event_default_allow_favorites !== false,
            allow_comments: publicSettings.event_default_allow_comments !== false,
            allow_reactions: publicSettings.event_default_allow_reactions !== false,
            allow_color_labels: publicSettings.event_default_allow_color_labels === true,
            allow_decisions: publicSettings.event_default_allow_decisions === true,
            allow_favorite_lists: publicSettings.event_default_allow_favorite_lists === true,
            keybind_mode: publicSettings.event_default_keybind_mode === 'lightroom' ? 'lightroom' : 'colors',
          } : {}),
          ...(notifyMarksChangedDefault ? {
            notify_marks_changed: publicSettings.event_default_notify_marks_changed === true,
          } : {}),
          ...(notifyMarksDelayDefault ? {
            notify_marks_delay_seconds: typeof publicSettings.event_default_notify_marks_delay_seconds === 'number'
              ? publicSettings.event_default_notify_marks_delay_seconds
              : 120,
          } : {}),
        };
      }
      return next;
    });
  }, [publicSettings]);

  // Apply the global Branding default theme on first load so admins who set a
  // site-wide default in Branding actually see it on new events (#323).
  // This is the "always inherit colours from Branding" guarantee — every new
  // gallery starts with the site palette unless the admin then picks a preset
  // or hits Sync from Branding inside the customizer to re-pull it later.
  //
  // Track the last theme_config we applied as a stringified hash rather than
  // a boolean ref. React Query can hand us cached (stale) settings on first
  // observer render and then push fresh data once the network call resolves;
  // a boolean ref locks in the stale theme and ignores the fresh one (#323-B
  // / smoke spec 07). With a hash, we re-apply when the source actually
  // changes — including the stale → fresh transition — but skip when nothing
  // new has arrived.
  const lastAppliedThemeHashRef = useRef<string | null>(null);
  useEffect(() => {
    if (dirtyPresetFieldsRef.current.has('theme_preset')) return;
    const brandingTheme = settings?.theme_config as ThemeConfig | undefined;
    if (!brandingTheme || Object.keys(brandingTheme).length === 0) return;
    const hash = JSON.stringify(brandingTheme);
    if (lastAppliedThemeHashRef.current === hash) return;
    lastAppliedThemeHashRef.current = hash;

    // Identify which preset (if any) the Branding theme matches.
    const matchedPreset = matchThemePreset(brandingTheme) ?? 'custom';

    if (presetAppliedRef.current) {
      if (prePresetSnapshotRef.current) {
        prePresetSnapshotRef.current = {
          ...prePresetSnapshotRef.current,
          theme_preset: matchedPreset,
          theme_config: { ...brandingTheme },
        };
      }
      return;
    }

    setFormData(prev => ({
      ...prev,
      theme_preset: matchedPreset,
      theme_config: brandingTheme
    }));
  }, [settings]);

  // Update theme when the user actively changes the event type — but only
  // when the new type has an explicit recommended preset. Skips both the
  // generic 'default' (so types like "Other" don't clobber the global
  // Branding theme with Classic Grid) and the very first render (so the
  // wedding default doesn't out-race the Branding-default effect above
  // when eventTypes resolves AFTER settings — #323-B / smoke spec 07).
  const prevEventTypeRef = useRef<string | null>(null);
  // The admin flipped "Custom gallery styling" themselves; a type change then
  // leaves the switch alone.
  const customThemeChosenRef = useRef(false);
  useEffect(() => {
    const prev = prevEventTypeRef.current;
    prevEventTypeRef.current = formData.event_type;
    // First render: just record the initial value and let the
    // Branding-default effect own the theme. Without this guard the
    // initial-mount fire of this effect (and any later eventTypes
    // refetch that swaps `availableEventTypes` identity) would
    // overwrite the Branding theme with the wedding preset.
    if (prev === null || prev === formData.event_type) return;
    // While a photographer preset owns the theme choice, changing event_type
    // must not silently overwrite the preset's layout/styling.
    if (presetOwnsThemeRef.current) return;

    const selectedType = availableEventTypes.find(t => t.value === formData.event_type);
    const recommendedPreset = selectedType?.theme_preset;

    if (!(recommendedPreset && recommendedPreset !== 'default' && GALLERY_THEME_PRESETS[recommendedPreset])) {
      // A type without its own look goes back to Branding, unless the admin
      // switched custom styling on by hand.
      if (!customThemeChosenRef.current) {
        setFormData(prev => ({ ...prev, custom_theme_enabled: false }));
      }
      return;
    }
    // A gallery type with its own look is custom styling for this gallery.
    setFormData(prev => ({
      ...prev,
      custom_theme_enabled: true,
      theme_preset: recommendedPreset,
      theme_config: GALLERY_THEME_PRESETS[recommendedPreset].config
    }));
  }, [formData.event_type, availableEventTypes]);

  // Opened from a project's "Create gallery" (`?projectId=`): start from the
  // project's name, occasion, date and customer, and attach the new gallery
  // to the project once it exists (POST /projects/:id/events, which checks
  // ownership and that the customers match).
  const projectId = useProjectPrefill((project) => {
    if (project.eventType) {
      markPresetFieldDirty('event_type');
    }
    setFormData((prev) => ({
      ...prev,
      event_name: prev.event_name || project.name,
      event_type: project.eventType || prev.event_type,
      event_date: project.eventDate || prev.event_date,
      customer_accounts: prev.customer_accounts.length || !project.customerAccountId || !project.customerEmail
        || !portalEnabled || !canAnnounceToAccounts
        ? prev.customer_accounts
        : [{ id: project.customerAccountId, email: project.customerEmail, displayName: null }],
    }));
  });

  const createMutation = useMutation({
    mutationFn: eventsService.createEvent,
    onSuccess: async (data) => {
      if (projectId) {
        try {
          await projectsService.assignEvent(projectId, data.id);
        } catch {
          toast.error(t('projects.events.attachAfterCreateFailed', 'The gallery was created but could not be attached to the project. Attach it on the project page.'));
        }
      }
      if (isMountedRef.current) {
        toast.success(t('toast.eventCreated'));
        // An import started with the gallery is followed on the Photos tab.
        navigate(data.import_started ? `/admin/events/${data.id}?tab=photos` : `/admin/events/${data.id}`);
      }
    },
    onError: (error: any) => {
      const errorMessage = error.response?.data?.error || error.message || t('errors.eventCreationFailed');
      
      // If validation errors exist, show them
      if (error.response?.data?.errors) {
        const validationErrors = error.response.data.errors;
        validationErrors.forEach((err: any) => {
          toast.error(`${err.param}: ${err.msg}`);
        });
      } else {
        toast.error(errorMessage);
      }
    },
    onSettled: () => {
      isSubmittingRef.current = false;
    },
  });

  const isEmail = (value: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);

  const validateForm = (): boolean => {
    const newErrors: Partial<Record<keyof FormData, string>> = {};

    if (!formData.event_name) {
      newErrors.event_name = t('validation.eventNameRequired');
    }

    if (requireEventDate && !formData.event_date) {
      newErrors.event_date = t('validation.eventDateRequired');
    }

    // Conditional validation based on settings
    if (requireCustomerName && !formData.customer_name) {
      newErrors.customer_name = t('validation.hostNameRequired');
    }

    if (requireCustomerEmail) {
      if (!formData.customer_email) {
        newErrors.customer_email = t('validation.hostEmailRequired');
      } else if (!isEmail(formData.customer_email)) {
        newErrors.customer_email = t('validation.invalidEmailFormat');
      }
    } else if (formData.customer_email && !isEmail(formData.customer_email)) {
      // Still validate format if value is provided, even if optional
      newErrors.customer_email = t('validation.invalidEmailFormat');
    }

    if (requireAdminEmail) {
      if (!formData.admin_email) {
        newErrors.admin_email = t('validation.adminEmailRequired');
      } else if (!isEmail(formData.admin_email)) {
        newErrors.admin_email = t('validation.invalidEmailFormat');
      }
    } else if (formData.admin_email && !isEmail(formData.admin_email)) {
      // Still validate format if value is provided, even if optional
      newErrors.admin_email = t('validation.invalidEmailFormat');
    }

    if (formData.require_password && !portalOnly) {
      if (!formData.password) {
        newErrors.password = t('validation.passwordRequired');
      } else if (formData.password.length < 6) {
        newErrors.password = t('validation.passwordMinLength');
      } else if (/^\d{1,6}$/.test(formData.password)) {
        // Prevent simple numeric passwords like "123456"
        newErrors.password = t('validation.passwordTooSimple', 'Password cannot be just numbers. Consider using a date format like "04.07.2025"');
      }

      if (formData.password !== formData.confirm_password) {
        newErrors.confirm_password = t('validation.passwordsDoNotMatch');
      }
    }

    if (formData.source_mode === 'reference' && !formData.external_path.trim()) {
      newErrors.external_path = t('events.externalFolderRequired', 'Please select an external folder before saving.');
      toast.error(newErrors.external_path);
    }

    if (requireExpiration && (formData.expires_in_days < 1 || formData.expires_in_days > 365)) {
      newErrors.expires_in_days = t('validation.expirationRange');
    }

    setErrors(newErrors);
    return Object.keys(newErrors).length === 0;
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();

    if (isSubmittingRef.current) {
      return;
    }

    if (!validateForm()) {
      return;
    }

    const feedbackSettings = formData.feedback_settings;

    const payload = {
      event_type: formData.event_type,
      event_name: formData.event_name,
      event_date: formData.event_date || undefined,
      // Migration 137 — calendar time fields. Backend normalises the
      // triple: when is_full_day is true the times are nulled out
      // regardless of value, so it's safe to always send them.
      event_time_start: formData.is_full_day ? undefined : formData.event_time_start,
      event_time_end: formData.is_full_day ? undefined : formData.event_time_end,
      is_full_day: formData.is_full_day,
      customer_name: formData.customer_name,
      customer_email: formData.customer_email,
      ...(phoneFieldEnabled && formData.customer_phone ? { customer_phone: formData.customer_phone.trim() } : {}),
      admin_email: formData.admin_email,
      require_password: formData.require_password,
      password: formData.require_password && !portalOnly ? formData.password : undefined,
      welcome_message: formData.welcome_message || '',
      // Only a gallery with custom styling stores a theme; the rest follow
      // Branding (backend services/galleryTheme).
      custom_theme_enabled: formData.custom_theme_enabled,
      ...(formData.custom_theme_enabled ? {
        color_theme: JSON.stringify(formData.theme_config),
        header_style: formData.theme_config.headerStyle || 'standard',
        hero_divider_style: formData.theme_config.heroDividerStyle || 'wave',
        css_template_id: formData.css_template_id,
      } : {}),
      source_mode: formData.source_mode,
      ...(formData.source_mode === 'reference' ? {
        external_path: formData.external_path.trim(),
        external_watch: canImport && formData.external_watch,
        import_now: canImport && formData.import_now,
      } : {}),
      expiration_days: requireExpiration ? formData.expires_in_days : undefined,
      allow_user_uploads: formData.allow_user_uploads,
      upload_category_id: formData.upload_category_id,
      guest_name_mode: formData.guest_name_mode,
      show_credits_to_guests: formData.show_credits_to_guests,
      photo_cap: formData.photo_cap > 0 ? formData.photo_cap : null,
      download_limit: formData.download_limit > 0 ? formData.download_limit : null,
      allow_downloads: formData.allow_downloads,
      watermark_downloads: formData.watermark_downloads,
      watermark_text: formData.watermark_downloads ? formData.watermark_text.trim() : '',
      // Only send protection_level when explicitly set by a preset or user edit
      // so omitting it continues to inherit Settings → Image security (#1296).
      ...(presetAppliedRef.current || dirtyPresetFields.has('protection_level')
        ? { protection_level: formData.protection_level }
        : {}),
      disable_right_click: formData.disable_right_click,
      is_priced: formData.is_priced,
      free_photo_count: formData.is_priced ? Math.max(0, Number(formData.free_photo_count || 0)) : 0,
      photo_price: formData.is_priced ? Number(formData.photo_price || 0) : null,
      purchase_access_days: formData.is_priced ? Math.max(1, Number(formData.purchase_access_days || 30)) : 30,
      feedback_enabled: feedbackSettings.feedback_enabled,
      allow_ratings: feedbackSettings.allow_ratings,
      allow_likes: feedbackSettings.allow_likes,
      allow_comments: feedbackSettings.allow_comments,
      allow_favorites: feedbackSettings.allow_favorites,
      allow_reactions: feedbackSettings.allow_reactions,
      allow_color_labels: feedbackSettings.allow_color_labels,
      allow_decisions: feedbackSettings.allow_decisions,
      allow_favorite_lists: feedbackSettings.allow_favorite_lists,
      allow_selection_submit: feedbackSettings.allow_selection_submit,
      allow_annotations: feedbackSettings.allow_annotations,
      keybind_mode: feedbackSettings.keybind_mode,
      require_name_email: feedbackSettings.require_name_email,
      moderate_comments: feedbackSettings.moderate_comments,
      show_feedback_to_guests: feedbackSettings.show_feedback_to_guests,
      // The chooser has always been on this form; the value was never sent, so
      // the gallery came out in the default mode whatever was picked (#1197).
      identity_mode: feedbackSettings.identity_mode,
      // Guest identity before downloading (issue 2503). The editor offers it
      // in guest identity mode only, so only that mode sends it.
      ...(feedbackSettings.identity_mode === 'guest' ? {
        require_guest_for_download: !!feedbackSettings.require_guest_for_download,
        guest_privacy_text: feedbackSettings.guest_privacy_text || null,
      } : {}),
      notify_marks_changed: !!feedbackSettings.notify_marks_changed,
      notify_marks_delay_seconds: feedbackSettings.notify_marks_delay_seconds ?? 120,
      // Client access (#172)
      client_access_enabled: formData.client_access_enabled,
      client_password: formData.client_access_enabled ? formData.client_password : undefined,
      // Default photo sort
      // Only an order the admin picked or the loaded default: without either
      // (settings not loaded) the server applies Settings > Events itself.
      default_photo_sort: photoSortChosen.current || defaultPhotoSort ? formData.default_photo_sort : undefined,
      // Customer accounts assigned to this event (#354). Sent as a flat
      // array of ids; the backend service diffs against the existing
      // assignments and applies adds/removes inside one transaction.
      customer_account_ids: formData.customer_accounts.map((c) => c.id),
      // Team members (issue 743). The creator owns the gallery.
      ...(canPickTeam ? {
        assigned_admin_ids: formData.assigned_admins.map((a) => a.id),
        review_contributor_uploads: formData.review_contributor_uploads,
      } : {}),
    };

    isSubmittingRef.current = true;
    createMutation.mutate(payload);
  };

  const handleInputChange = (field: keyof FormData) => (
    e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>
  ) => {
    setFormData({ ...formData, [field]: e.target.value });
    setErrors({ ...errors, [field]: undefined });
  };

  const handleThemeChange = (newTheme: ThemeConfig) => {
    presetOwnsThemeRef.current = false;
    markPresetFieldDirty('theme_preset');
    setFormData(prev => ({
      ...prev,
      theme_config: newTheme
    }));
  };

  const handlePresetChange = (presetName: string) => {
    const preset = GALLERY_THEME_PRESETS[presetName];
    if (preset) {
      presetOwnsThemeRef.current = false;
      markPresetFieldDirty('theme_preset');
      setFormData(prev => ({
        ...prev,
        theme_preset: presetName,
        theme_config: preset.config
      }));
    }
  };

  const applySelectedPreset = (preset: PhotographerPreset, forceOverwrite: boolean) => {
    // Capture the untouched pre-preset values once before the first preset is applied
    // so "Deselect preset" can cleanly restore them.
    if (!presetAppliedRef.current) {
      prePresetSnapshotRef.current = capturePresetSnapshot(formData);
    }
    const { nextForm, appliedFields, preservedFields } = applyPhotographerPreset(
      formData,
      preset,
      dirtyPresetFields,
      {
        forceOverwrite,
        availableEventTypes,
        resolveWelcomeMessage: (p) => t(p.welcome_message_key, p.default_welcome_message),
        installDefaultRequirePassword: publicSettings?.event_default_require_password,
      },
    );
    // Keep the event_type -> theme effect from overwriting the preset's theme choice.
    prevEventTypeRef.current = nextForm.event_type;
    if (appliedFields.includes('theme_preset')) {
      presetOwnsThemeRef.current = true;
    }
    if (nextForm.custom_theme_enabled !== formData.custom_theme_enabled) {
      customThemeChosenRef.current = true;
    }
    presetAppliedRef.current = true;
    setSelectedPresetId(preset.id);
    if (forceOverwrite) {
      dirtyPresetFieldsRef.current = new Set();
      setDirtyPresetFields(new Set());
      setPreservedPresetFields([]);
    } else {
      setPreservedPresetFields(preservedFields);
    }
    setFormData(nextForm);
  };

  const handleSelectPhotographerPreset = (preset: PhotographerPreset) => {
    applySelectedPreset(preset, false);
  };

  const handleForceApplyPhotographerPreset = (preset: PhotographerPreset) => {
    applySelectedPreset(preset, true);
  };

  const handleClearPhotographerPreset = () => {
    const snapshot = prePresetSnapshotRef.current;
    presetAppliedRef.current = false;
    presetOwnsThemeRef.current = false;
    prePresetSnapshotRef.current = null;
    setSelectedPresetId(null);
    setPreservedPresetFields([]);
    if (snapshot) {
      setFormData((prev) => {
        const restored = restorePresetSnapshot(prev, snapshot, dirtyPresetFieldsRef.current);
        prevEventTypeRef.current = restored.event_type;
        return restored;
      });
    }
  };

  const handlePasswordGenerated = (password: string) => {
    setFormData(prev => ({ 
      ...prev, 
      password: password,
      confirm_password: password 
    }));
    
    // Clear password errors since we generated a valid one
    if (errors.password || errors.confirm_password) {
      setErrors(prev => ({ 
        ...prev, 
        password: undefined,
        confirm_password: undefined 
      }));
    }
  };

  return (
    <div className="max-w-4xl mx-auto">
      <SectionPageHeader
        icon={Calendar}
        title={t('events.create')}
        actions={(
          <Button
            type="button"
            variant="outline"
            onClick={() => navigate('/admin/events')}
          >
            {t('common.cancel')}
          </Button>
        )}
      />

      <form onSubmit={handleSubmit} className="space-y-6">
        {/* Photographer Presets */}
        <PhotographerPresetPicker
          selectedPresetId={selectedPresetId}
          preservedFields={preservedPresetFields}
          onSelectPreset={handleSelectPhotographerPreset}
          onForceApplyPreset={handleForceApplyPhotographerPreset}
          onClearPreset={handleClearPhotographerPreset}
        />

        {/* Event Details */}
        <Card>
          <div className="p-6 space-y-6">
            <h2 className="text-lg font-semibold text-heading flex items-center gap-2">
              <Calendar className="w-5 h-5" />
              {t('events.eventDetails')}
            </h2>

            <div>
              <label className="block text-sm font-medium text-body mb-2">
                {t('events.eventType')}
              </label>
              <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                {availableEventTypes.map((type) => (
                  <button
                    key={type.value}
                    type="button"
                    onClick={() => {
                      markPresetFieldDirty('event_type');
                      setFormData({ ...formData, event_type: type.value });
                    }}
                    className={`p-4 rounded-lg border-2 transition-all ${
                      formData.event_type === type.value
                        ? 'tile-selected'
                        : 'border-line hover:border-line-strong'
                    }`}
                  >
                    <div className="text-2xl mb-1">{type.emoji}</div>
                    <div className="text-sm font-medium text-heading">{type.name}</div>
                  </button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <Input
                label={t('events.eventName')}
                placeholder={t('events.eventNamePlaceholder')}
                value={formData.event_name}
                onChange={handleInputChange('event_name')}
                error={errors.event_name}
                leftIcon={<Calendar className="w-5 h-5" />}
              />

              <LocalizedDateInput
                label={requireEventDate ? t('events.eventDate') : `${t('events.eventDate')} (${t('common.optional')})`}
                value={formData.event_date}
                onChange={(iso) => setFormData(prev => ({ ...prev, event_date: iso }))}
                error={errors.event_date}
              />
            </div>

            {/* Migration 137 — calendar time fields. Full-day events stay
                full-day; admins who unchecks "Full day" get two HH:MM
                inputs that flow into the events row's event_time_start /
                event_time_end columns and drive how the admin calendar
                renders the event (block vs all-day banner). 15-minute
                snap matches the calendar's drag-create grid. */}
            <div className="mt-3 space-y-2">
              <label className="inline-flex items-center gap-2 text-sm text-body">
                <input
                  type="checkbox"
                  checked={formData.is_full_day}
                  onChange={(e) => setFormData({ ...formData, is_full_day: e.target.checked })}
                  className="rounded border-line-strong"
                />
                {t('events.fullDay', 'Full day')}
              </label>
              {!formData.is_full_day && (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <TimeField
                    label={t('events.eventTimeStart', 'Start time') as string}
                    value={formData.event_time_start}
                    onChange={(v) => setFormData(prev => ({ ...prev, event_time_start: v }))}
                  />
                  <TimeField
                    label={t('events.eventTimeEnd', 'End time') as string}
                    value={formData.event_time_end}
                    onChange={(v) => setFormData(prev => ({ ...prev, event_time_end: v }))}
                  />
                </div>
              )}
            </div>

            <div>
              <label className="block text-sm font-medium text-body mb-2">
                {t('events.welcomeMessage')}
              </label>
              <WelcomeMessageEditor
                value={formData.welcome_message}
                onChange={(value) => {
                  markPresetFieldDirty('welcome_message');
                  setFormData(prev => ({ ...prev, welcome_message: value }));
                }}
                placeholder={t('events.welcomeMessagePlaceholder')}
                rows={4}
              />
            </div>
          </div>
        </Card>

        <Card>
          <div className="p-6 space-y-6">
            <h2 className="text-lg font-semibold text-heading flex items-center gap-2">
              <Shield className="w-5 h-5" />
              {t('photoSales.sectionTitle', 'Photo sales')}
            </h2>

            <label className="inline-flex items-center gap-3 text-sm font-medium text-body">
              <input
                type="checkbox"
                checked={formData.is_priced}
                onChange={(e) => setFormData(prev => ({ ...prev, is_priced: e.target.checked }))}
                className="rounded border-line-strong"
              />
              {t('photoSales.pricedGallery', 'Priced gallery')}
            </label>

            {formData.is_priced && (
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <Input
                  label={t('photoSales.freePhotos', 'Free photos')}
                  type="number"
                  min={0}
                  value={formData.free_photo_count}
                  onChange={(e) => setFormData(prev => ({ ...prev, free_photo_count: Math.max(0, Number(e.target.value || 0)) }))}
                />
                <Input
                  label={t('photoSales.pricePerPhoto', 'Price per extra photo')}
                  type="number"
                  min={0}
                  step="0.01"
                  value={formData.photo_price}
                  onChange={(e) => setFormData(prev => ({ ...prev, photo_price: Number(e.target.value || 0) }))}
                />
                <Input
                  label={t('photoSales.accessDays', 'Access days')}
                  type="number"
                  min={1}
                  value={formData.purchase_access_days}
                  onChange={(e) => setFormData(prev => ({ ...prev, purchase_access_days: Math.max(1, Number(e.target.value || 30)) }))}
                />
              </div>
            )}
          </div>
        </Card>

{/* Photo source: upload, or an external folder imported right away,
            so a gallery is ready from this form alone. */}

        <Card>
          <div className="p-6 space-y-4">
            <h2 className="text-lg font-semibold text-heading flex items-center gap-2">
              <FolderOpen className="w-5 h-5" />
              {t('events.settingsTab.source', 'Photo source')}
            </h2>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3" role="radiogroup" aria-label={t('events.sourceMode', 'Source Mode')} onKeyDown={radioGroupKeyDown}>
              {(['managed', 'reference'] as const).map((sourceMode) => (
                <button
                  key={sourceMode}
                  type="button"
                  role="radio"
                  aria-checked={formData.source_mode === sourceMode}
                  tabIndex={formData.source_mode === sourceMode ? 0 : -1}
                  onClick={() => setFormData(prev => ({ ...prev, source_mode: sourceMode }))}
                  className={`flex flex-col items-start gap-1 text-left p-4 rounded-lg border-2 transition-all ${
                    formData.source_mode === sourceMode ? 'tile-selected' : 'border-line hover:border-line-strong'
                  }`}
                >
                  <span className="text-sm font-semibold text-heading">
                    {sourceMode === 'managed'
                      ? t('events.sourceModeManaged', 'Managed (upload to PicPeak)')
                      : t('events.sourceModeReference', 'Reference external folder')}
                  </span>
                  <span className="text-xs text-soft">
                    {sourceMode === 'managed'
                      ? t('events.createSource.managedHelp', 'Upload on the Photos tab after creating.')
                      : t('events.settingsTab.sourceReferenceHelp', 'Photos stay in your folder; PicPeak links to them.')}
                  </span>
                </button>
              ))}
            </div>
            {formData.source_mode === 'reference' && (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                <div>
                  <span className="block text-sm font-medium text-body mb-2">{t('events.externalFolder', 'External Folder')}</span>
                  <ExternalFolderPicker
                    value={formData.external_path}
                    onChange={(folder) => setFormData(prev => ({ ...prev, external_path: folder }))}
                  />
                  {errors.external_path && <p className="text-xs text-danger-text mt-1">{errors.external_path}</p>}
                </div>
                <div className="space-y-4">
                  <label className={`flex items-start gap-2 ${canImport ? 'cursor-pointer' : 'opacity-60 cursor-not-allowed'}`}>
                    <input
                      type="checkbox"
                      className="mt-0.5 rounded border-line-strong text-accent focus:ring-accent"
                      checked={canImport && formData.import_now}
                      disabled={!canImport}
                      onChange={(e) => setFormData(prev => ({ ...prev, import_now: e.target.checked }))}
                    />
                    <span className="text-sm">
                      <span className="font-medium text-heading">{t('events.createSource.importNow', 'Import right after creating')}</span>
                      <span className="block text-xs text-muted mt-0.5">{t('events.createSource.importNowHelp', 'Runs in the background; you land on the Photos tab.')}</span>
                    </span>
                  </label>
                  <label className={`flex items-start gap-2 ${canImport ? 'cursor-pointer' : 'opacity-60 cursor-not-allowed'}`}>
                    <input
                      type="checkbox"
                      className="mt-0.5 rounded border-line-strong text-accent focus:ring-accent"
                      checked={canImport && formData.external_watch}
                      disabled={!canImport}
                      onChange={(e) => setFormData(prev => ({ ...prev, external_watch: e.target.checked }))}
                    />
                    <span className="text-sm">
                      <span className="font-medium text-heading">{t('events.externalWatch', 'Watch folder for new files')}</span>
                      <span className="block text-xs text-muted mt-0.5">{t('events.createSource.watchHelp', 'New photos copied into the folder show up by themselves.')}</span>
                    </span>
                  </label>
                  {!canImport && (
                    <p className="text-xs text-muted">{t('events.externalWatchNoPermission', 'Requires the permission to upload photos.')}</p>
                  )}
                </div>
              </div>
            )}
          </div>
        </Card>

        {/* Access & Security */}
        <Card>
          <div className="p-6 space-y-6">
            <h2 className="text-lg font-semibold text-heading flex items-center gap-2">
              <Lock className="w-5 h-5" />
              {t('events.accessAndSecurity')}
            </h2>

            <div className="space-y-4">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <Input
                  label={requireCustomerName ? t('events.hostName') : `${t('events.hostName')} (${t('common.optional')})`}
                  placeholder={t('events.hostNamePlaceholder')}
                  value={formData.customer_name}
                  onChange={handleInputChange('customer_name')}
                  error={errors.customer_name}
                  leftIcon={<Calendar className="w-5 h-5" />}
                />

                <Input
                  type="email"
                  label={requireCustomerEmail ? t('events.hostEmail') : `${t('events.hostEmail')} (${t('common.optional')})`}
                  placeholder={t('events.hostEmailPlaceholder')}
                  value={formData.customer_email}
                  onChange={handleInputChange('customer_email')}
                  error={errors.customer_email}
                  leftIcon={<Mail className="w-5 h-5" />}
                />
              </div>

              {phoneFieldEnabled && (
                <Input
                  type="tel"
                  label={`${t('events.customerPhone', 'Customer Phone')} (${t('common.optional')})`}
                  placeholder={t('events.customerPhonePlaceholder', '+1 555 555 1234')}
                  value={formData.customer_phone}
                  onChange={handleInputChange('customer_phone')}
                />
              )}

              {/* Customer accounts (#354). The picker is decoupled from
                  the freeform customer_name / customer_email fields above
                  — those stay as the event's primary contact while
                  customer_account_ids drives login-level access. */}
              <CustomerAccountPicker
                value={formData.customer_accounts}
                onChange={(next) => setFormData((prev) => ({ ...prev, customer_accounts: next }))}
              />

              {(recipients.inlineEmail || recipients.accounts.length > 0 || (!canAnnounceToAccounts && formData.customer_accounts.length > 0)) && (
                <div>
                  <p className="text-xs text-soft mb-1">
                    {t('events.recipients.previewTitle', 'Notified when you publish the gallery:')}
                  </p>
                  <GalleryRecipientsList
                    inlineEmail={recipients.inlineEmail}
                    accountNames={recipients.accounts.map(accountName)}
                    skippedAccountCount={canAnnounceToAccounts ? 0 : galleryRecipients(formData.customer_email, formData.customer_accounts, { portalEnabled }).accounts.length}
                  />
                </div>
              )}

              {/* Team members (issue 743) */}
              {canPickTeam && (
                <>
                  <TeamMemberPicker
                    value={formData.assigned_admins}
                    onChange={(next) => setFormData((prev) => ({ ...prev, assigned_admins: next }))}
                    ownerId={currentAdmin?.id ?? null}
                  />
                  <div>
                    <label className="flex items-center">
                      <input
                        type="checkbox"
                        checked={formData.review_contributor_uploads}
                        onChange={(e) => setFormData((prev) => ({ ...prev, review_contributor_uploads: e.target.checked }))}
                        className="w-4 h-4 text-accent border-line-strong rounded focus:ring-accent"
                      />
                      <span className="ml-2 text-sm text-body">
                        {t('events.team.reviewUploads', 'Review team members\' uploads before they are published')}
                      </span>
                    </label>
                    <p className="text-xs text-muted mt-1 ml-6">
                      {t('events.team.reviewUploadsHelp', 'Holds uploads from team members whose role lacks the “Review Team Uploads” permission: they stay hidden from guests and clients until you or a reviewer approve them on the Photos tab. The Admin, Editor and Solo Photographer roles hold that permission by default, so their uploads are never held.')}
                    </p>
                  </div>
                </>
              )}

              <Input
                type="email"
                label={requireAdminEmail ? t('events.adminEmail') : `${t('events.adminEmail')} (${t('common.optional')})`}
                placeholder={t('events.adminEmailPlaceholder')}
                value={formData.admin_email}
                onChange={handleInputChange('admin_email')}
                error={errors.admin_email}
                leftIcon={<Mail className="w-5 h-5" />}
              />
              {activeAdmins.length > 1 && (
                <div className="flex items-center gap-2 -mt-1">
                  <label htmlFor="admin-email-picker" className="text-xs text-soft whitespace-nowrap">
                    {t('events.adminEmailPickFromAdmins', 'Pick from admins:')}
                  </label>
                  <select
                    id="admin-email-picker"
                    value={activeAdmins.some(a => a.email === formData.admin_email) ? formData.admin_email : ''}
                    onChange={(e) => {
                      const email = e.target.value;
                      if (email) {
                        setFormData(prev => ({ ...prev, admin_email: email }));
                      }
                    }}
                    className="text-xs px-2 py-1 border border-line-strong bg-panel text-heading rounded focus:ring-2 focus:ring-accent focus:border-accent-dark"
                  >
                    <option value="">{t('events.adminEmailCustom', 'Custom email')}</option>
                    {activeAdmins.map(a => (
                      <option key={a.id} value={a.email}>
                        {a.username} ({a.email})
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </div>

            <div className="space-y-3">
              <label className="flex items-start gap-2">
                <input
                  type="checkbox"
                  className="mt-1 w-4 h-4 text-accent border-line-strong rounded focus:ring-accent"
                  checked={formData.require_password}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    markPresetFieldDirty('require_password');
                    setFormData(prev => ({
                      ...prev,
                      require_password: checked,
                      password: checked ? prev.password : '',
                      confirm_password: checked ? prev.confirm_password : '',
                    }));
                    if (!checked) {
                      setErrors(prev => ({ ...prev, password: undefined, confirm_password: undefined }));
                    }
                  }}
                />
                <div>
                  <span className="text-sm font-medium text-body">
                    {t('events.requirePasswordToggle')}
                  </span>
                  <p className="text-xs text-muted mt-1">
                    {t('events.requirePasswordToggleHelp', 'Disable this if you want to share the gallery without a password. Anyone with the link will be able to view the photos.')}
                  </p>
                </div>
              </label>

              {!formData.require_password && (
                <Notice tone="warning" size="sm">
                  {t('events.publicGalleryWarning', 'Public galleries are accessible to anyone with the link. Consider enabling download watermarks and monitoring activity.')}
                </Notice>
              )}
            </div>

            {formData.require_password && portalOnly && (
              <Notice tone="neutral" icon={<Key className="w-4 h-4" />}>
                <span>
                  {t('events.recipients.generatedPasswordNote', 'Customers sign in through their customer portal, so no gallery password is needed. A strong one is generated to keep the gallery link locked. If you add a customer email later, you set a password then.')}
                </span>
              </Notice>
            )}

            {formData.require_password && !portalOnly && (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <Input
                    type={showPassword ? 'text' : 'password'}
                    label={t('events.galleryPassword')}
                    placeholder={t('events.passwordPlaceholder')}
                    value={formData.password}
                    onChange={handleInputChange('password')}
                    error={errors.password}
                    helperText={t('events.passwordHelperText', 'You can use dates like "04.07.2025" or any text with 6+ characters')}
                    leftIcon={<Lock className="w-5 h-5" />}
                    rightIcon={
                      <button
                        type="button"
                        onClick={() => setShowPassword(!showPassword)}
                        className="p-1"
                      >
                        {showPassword ? <EyeOff className="w-5 h-5" /> : <Eye className="w-5 h-5" />}
                      </button>
                    }
                  />
                  
                  {/* Password Generator */}
                  <div className="mt-2">
                    <PasswordGenerator
                      eventName={formData.event_name}
                      eventDate={formData.event_date}
                      eventType={formData.event_type}
                      onPasswordGenerated={handlePasswordGenerated}
                      passwordComplexity="moderate"
                      className="w-full"
                    />
                  </div>
                </div>

                <Input
                  type={showPassword ? 'text' : 'password'}
                  label={t('events.confirmPassword')}
                  placeholder={t('events.confirmPasswordPlaceholder')}
                  value={formData.confirm_password}
                  onChange={handleInputChange('confirm_password')}
                  error={errors.confirm_password}
                  leftIcon={<Lock className="w-5 h-5" />}
                />
              </div>
            )}

            {/* Client Access (#172). Sits directly under the gallery password
                because the two are the same kind of thing: the credentials
                someone needs to get in. It used to sit further down, with no
                heading, between "Default Photo Sort" and the upload toggle —
                present, but invisible enough that it read as missing and sent
                photographers to the edit screen to set it up. The heading and
                icon are the edit screen's, so the same control is recognisable
                in both places. */}
            <div className="pt-4 border-t border-line">
              <h3 className="text-sm font-semibold text-heading mb-3 flex items-center gap-2">
                <Shield className="w-4 h-4 text-accent" />
                {t('clientAccess.adminTitle')}
              </h3>

              <label className="flex items-start gap-2">
                <input
                  type="checkbox"
                  className="mt-1 w-4 h-4 text-accent border-line-strong rounded focus:ring-accent"
                  checked={formData.client_access_enabled}
                  onChange={(e) => setFormData(prev => ({
                    ...prev,
                    client_access_enabled: e.target.checked,
                    client_password: e.target.checked ? prev.client_password : '',
                  }))}
                />
                <div>
                  <span className="text-sm font-medium text-body">
                    {t('clientAccess.enableToggle')}
                  </span>
                  <p className="text-xs text-muted mt-1">
                    {t('clientAccess.enableDescription')}
                  </p>
                </div>
              </label>

              {formData.client_access_enabled && (
                <div className="mt-3 space-y-2">
                  <Input
                    type="text"
                    label={t('clientAccess.pinLabel')}
                    placeholder={t('clientAccess.pinPlaceholder')}
                    value={formData.client_password}
                    onChange={handleInputChange('client_password')}
                    minLength={6}
                    leftIcon={<Key className="w-5 h-5" />}
                    helperText={t('clientAccess.pinHelperText')}
                  />
                  {/* The link cannot exist yet: client_share_token is minted
                      with the event. Saying so here stops the next person
                      hunting this screen for a link that only appears once
                      the event is saved. */}
                  <p className="text-xs text-muted">
                    {t('clientAccess.linkAfterCreate')}
                  </p>
                </div>
              )}
            </div>

            {requireExpiration ? (
              <div>
                <label className="block text-sm font-medium text-body mb-2">
                  {t('events.galleryExpiration')}
                </label>
                <div className="flex items-center gap-2">
                  <div className="w-32">
                    <Input
                      type="number"
                      value={formData.expires_in_days}
                      onChange={(e) => {
                        markPresetFieldDirty('expires_in_days');
                        handleInputChange('expires_in_days')(e);
                      }}
                      error={errors.expires_in_days}
                      min={1}
                      max={365}
                      leftIcon={<Clock className="w-5 h-5" />}
                    />
                  </div>
                  <span className="text-sm text-soft">{t('events.daysAfterEvent')}</span>
                </div>
                <div className="mt-2">
                  <ExpiryPresets
                    selected={EXPIRY_PRESET_DAYS.find((days) => days === Number(formData.expires_in_days)) ?? null}
                    onSelect={(days) => {
                      if (days === 'never') return;
                      markPresetFieldDirty('expires_in_days');
                      setFormData(prev => ({ ...prev, expires_in_days: days }));
                      setErrors(prev => ({ ...prev, expires_in_days: undefined }));
                    }}
                  />
                </div>
                {formData.event_date && (
                  <p className="mt-2 text-sm text-muted">
                    {/* Coerce to Number — handleInputChange stores the
                        <input type="number"> value as a string, and date-fns
                        addDays does `_date.setDate(_date.getDate() + amount)`
                        which string-concatenates (25 + "120" = "25120") and
                        ends up ~68 years in the future. */}
                    {t('events.expiresOn')}: {format(addDays(new Date(formData.event_date), Number(formData.expires_in_days)))}
                  </p>
                )}
              </div>
            ) : (
              <Notice tone="info" icon={<Clock className="w-5 h-5" />} title={t('events.noExpiration', 'No Expiration')}>
                {t('events.noExpirationHelp', 'This gallery will remain active until manually archived.')}
              </Notice>
            )}

            {/* Photo Cap */}
            <div className="pt-4 border-t border-line">
              <label className="block text-sm font-medium text-body mb-2">
                {t('events.photoCap', 'Photo Limit')}
              </label>
              <div className="flex items-center gap-2">
                <div className="w-32">
                  {/* `max` is required, not cosmetic: without it Blink
                      reports the spin button's range as unbounded and the
                      a11y tree exposes aria-valuemax="0" (QA warning), and
                      an out-of-range value only fails at INSERT time. The
                      ceiling is the events.photo_cap column's own — a
                      signed 32-bit integer (migration 074). */}
                  <Input
                    type="number"
                    value={formData.photo_cap}
                    onChange={(e) => setFormData({ ...formData, photo_cap: parseInt(e.target.value) || 0 })}
                    min={0}
                    max={2147483647}
                    leftIcon={<Image className="w-5 h-5" />}
                  />
                </div>
                <span className="text-sm text-soft">
                  {t('events.photoCapHelp', 'Maximum number of photos allowed. 0 = unlimited')}
                </span>
              </div>
            </div>

            {/* User Upload Settings */}
            <div className="pt-4 border-t border-line">
              <label className="flex items-center gap-3">
                <input
                  type="checkbox"
                  checked={formData.allow_user_uploads}
                  onChange={(e) => setFormData({ ...formData, allow_user_uploads: e.target.checked })}
                  className="rounded border-line-strong text-accent focus:ring-accent"
                />
                <div>
                  <span className="text-sm font-medium text-body">
                    {t('events.allowUserUploads')}
                  </span>
                  <p className="text-xs text-muted mt-0.5">
                    {t('events.allowUserUploadsDescription')}
                  </p>
                </div>
              </label>

              {formData.allow_user_uploads && categories && categories.length > 0 && (
                <div className="mt-4 ml-7">
                  <label className="block text-sm font-medium text-body mb-2">
                    {t('events.uploadCategory')}
                  </label>
                  <select
                    value={formData.upload_category_id || ''}
                    onChange={(e) => setFormData({
                      ...formData,
                      upload_category_id: e.target.value ? Number(e.target.value) : null
                    })}
                    className="w-full px-3 py-2 border border-line-strong rounded-lg focus:ring-2 focus:ring-accent bg-panel text-heading"
                  >
                    <option value="">{t('events.selectCategory')}</option>
                    {categories.map(category => (
                      <option key={category.id} value={category.id}>
                        {category.name}
                      </option>
                    ))}
                  </select>
                  <p className="mt-1 text-xs text-muted">
                    {t('events.uploadCategoryHelp')}
                  </p>
                </div>
              )}

              <UploaderNameSettings
                className="mt-4 ml-7"
                idPrefix="create-uploader-names"
                mode={formData.guest_name_mode}
                onModeChange={(guest_name_mode) => setFormData(prev => ({ ...prev, guest_name_mode }))}
                showToGuests={formData.show_credits_to_guests}
                onShowToGuestsChange={(show_credits_to_guests) => setFormData(prev => ({ ...prev, show_credits_to_guests }))}
              />
            </div>
          </div>
        </Card>

        {/* Downloads & Image Protection */}
        <Card>
          <div className="p-6 space-y-5">
            <h2 className="text-lg font-semibold text-heading flex items-center gap-2">
              <Download className="w-5 h-5" />
              {t('events.protection.sectionTitle', 'Downloads & Image Protection')}
            </h2>

            <div className="space-y-4">
              <label className="flex items-start gap-3">
                <input
                  type="checkbox"
                  checked={formData.allow_downloads}
                  onChange={(e) => {
                    markPresetFieldDirty('allow_downloads');
                    setFormData(prev => ({ ...prev, allow_downloads: e.target.checked }));
                  }}
                  className="w-4 h-4 mt-1 rounded border-line-strong text-accent focus:ring-accent"
                />
                <div>
                  <span className="text-sm font-medium text-body">
                    {t('events.protection.allowDownloads', 'Allow photo downloads')}
                  </span>
                  <p className="text-xs text-muted mt-0.5">
                    {t('events.protection.allowDownloadsHelp', 'Let guests download individual photos or gallery ZIP archives.')}
                  </p>
                </div>
              </label>

              {formData.allow_downloads && (
                <div className="ml-7 space-y-4">
                  <div>
                    <label htmlFor="create-download-limit" className="block text-sm font-medium text-body mb-2">
                      {t('events.downloadLimit', 'Download Limit')}
                    </label>
                    <div className="flex items-center gap-2">
                      <div className="w-32">
                        {/* Same 32-bit ceiling as photo_cap (migration 231). */}
                        <Input
                          id="create-download-limit"
                          type="number"
                          value={formData.download_limit}
                          onChange={(e) => {
                            markPresetFieldDirty('download_limit');
                            setFormData(prev => ({ ...prev, download_limit: parseInt(e.target.value, 10) || 0 }));
                          }}
                          min={0}
                          max={2147483647}
                          leftIcon={<Download className="w-5 h-5" />}
                        />
                      </div>
                      <span className="text-sm text-soft">
                        {t('events.downloadLimitHelp', 'Maximum number of photos the client can download. 0 = unlimited')}
                      </span>
                    </div>
                  </div>
                </div>
              )}

              <div className="space-y-3 pt-4 border-t border-line">
                <label className="flex items-start gap-3">
                  <input
                    type="checkbox"
                    checked={formData.watermark_downloads}
                    onChange={(e) => {
                      markPresetFieldDirty('watermark_downloads');
                      setFormData(prev => ({ ...prev, watermark_downloads: e.target.checked }));
                    }}
                    className="w-4 h-4 mt-1 rounded border-line-strong text-accent focus:ring-accent"
                  />
                  <div>
                    <span className="text-sm font-medium text-body">
                      {t('events.protection.watermarkDownloads', 'Watermark downloaded photos')}
                    </span>
                    <p className="text-xs text-muted mt-0.5">
                      {t('events.protection.watermarkDownloadsHelp', 'Apply a text watermark overlay to downloaded copies (useful for proofing galleries).')}
                    </p>
                  </div>
                </label>

                {formData.watermark_downloads && (
                  <div className="max-w-sm ml-7">
                    <Input
                      label={t('events.protection.watermarkText', 'Watermark text')}
                      placeholder={t('events.protection.watermarkTextPlaceholder', 'e.g. PROOF or Studio Name')}
                      value={formData.watermark_text}
                      onChange={(e) => {
                        markPresetFieldDirty('watermark_text');
                        setFormData(prev => ({ ...prev, watermark_text: e.target.value }));
                      }}
                    />
                  </div>
                )}
              </div>

              <div className="pt-4 border-t border-line grid grid-cols-1 md:grid-cols-2 gap-4 items-start">
                <div>
                  <label htmlFor="create-protection-level" className="block text-sm font-medium text-body mb-2">
                    {t('events.protection.levelLabel', 'Image protection level')}
                  </label>
                  <select
                    id="create-protection-level"
                    value={formData.protection_level}
                    onChange={(e) => {
                      markPresetFieldDirty('protection_level');
                      setFormData(prev => ({ ...prev, protection_level: e.target.value as ProtectionLevel }));
                    }}
                    className="w-full px-3 py-2 border border-line-strong bg-panel text-heading rounded-lg focus:ring-2 focus:ring-accent focus:border-accent-dark"
                  >
                    {VALID_PROTECTION_LEVELS.map((level) => (
                      <option key={level} value={level}>
                        {t(`events.protection.levels.${level}`, level.charAt(0).toUpperCase() + level.slice(1))}
                      </option>
                    ))}
                  </select>
                  <p className="mt-1 text-xs text-muted">
                    {t('events.protection.levelHelp', 'Higher levels add stronger anti-scraping and canvas/preview protections.')}
                  </p>
                </div>

                <label className="flex items-start gap-3 md:mt-7">
                  <input
                    type="checkbox"
                    checked={formData.disable_right_click}
                    onChange={(e) => {
                      markPresetFieldDirty('disable_right_click');
                      setFormData(prev => ({ ...prev, disable_right_click: e.target.checked }));
                    }}
                    className="w-4 h-4 mt-1 rounded border-line-strong text-accent focus:ring-accent"
                  />
                  <div>
                    <span className="text-sm font-medium text-body">
                      {t('events.protection.disableRightClick', 'Disable right-click context menu')}
                    </span>
                    <p className="text-xs text-muted mt-0.5">
                      {t('events.protection.disableRightClickHelp', 'Discourages casual saving of preview images from the browser.')}
                    </p>
                  </div>
                </label>
              </div>
            </div>
          </div>
        </Card>

        {/* Photo order: a presentation setting, kept apart from the
            download limits. Pre-filled from Settings > Events. */}
        <Card>
          <div className="p-6 space-y-3">
            <h2 className="text-lg font-semibold text-heading flex items-center gap-2">
              <ArrowUpDown className="w-5 h-5" />
              {t('photoSort.sectionTitle', 'Photo order')}
            </h2>
            <div className="max-w-md">
              <label className="block text-sm font-medium text-body mb-2" htmlFor="create-default-photo-sort">
                {t('photoSort.defaultSort', 'Default Photo Sort')}
              </label>
              <select
                id="create-default-photo-sort"
                value={formData.default_photo_sort}
                onChange={(e) => { photoSortChosen.current = true; setFormData({ ...formData, default_photo_sort: e.target.value }); }}
                className="w-full px-3 py-2 border border-line-strong bg-panel text-heading rounded-lg focus:ring-2 focus:ring-accent focus:border-accent-dark"
              >
                {DEFAULT_PHOTO_SORT_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>{t(o.labelKey, o.fallback)}</option>
                ))}
              </select>
            </div>
          </div>
        </Card>

        {/* Theme Selection */}
        <Card>
          <div className="p-6 space-y-6">
            <div className="flex items-start justify-between gap-4">
              <div>
                <h2 className="text-lg font-semibold text-heading flex items-center gap-2">
                  <Palette className="w-5 h-5" />
                  {t('events.settingsTab.customStyling', 'Custom gallery styling')}
                </h2>
                <p className="text-sm text-soft mt-1">
                  {t('events.settingsTab.customStylingHelp', 'Off: this gallery uses the global theme from Branding and follows every change made there. On: override the layout, header, controls, colours, fonts, CSS template and custom CSS for this gallery only.')}
                </p>
              </div>
              <label className="inline-flex items-center gap-2 cursor-pointer shrink-0">
                <input
                  type="checkbox"
                  role="switch"
                  className="w-4 h-4 text-accent border-line-strong rounded focus:ring-accent"
                  checked={formData.custom_theme_enabled}
                  onChange={(e) => {
                    customThemeChosenRef.current = true;
                    markPresetFieldDirty('theme_preset');
                    setFormData(prev => ({ ...prev, custom_theme_enabled: e.target.checked }));
                  }}
                  aria-label={t('events.settingsTab.customStyling', 'Custom gallery styling')}
                />
                <span className="text-sm font-medium text-body">
                  {formData.custom_theme_enabled ? t('common.on', 'on') : t('common.off', 'off')}
                </span>
              </label>
            </div>

            {!formData.custom_theme_enabled && (
              <div className="rounded-lg border border-line bg-subtle p-4">
                <p className="text-sm font-semibold text-heading mb-3">{t('events.settingsTab.globalTheme', 'Global theme (Branding)')}</p>
                <ThemeDisplay theme={(settings?.theme_config as ThemeConfig | undefined) ?? GALLERY_THEME_PRESETS.default.config} showDetails={true} />
              </div>
            )}

            {formData.custom_theme_enabled && (
              <div className="flex justify-end">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setShowThemeCustomizer(!showThemeCustomizer)}
                  leftIcon={showThemeCustomizer ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                >
                  {showThemeCustomizer ? t('common.hide') : t('common.customize')}
                </Button>
              </div>
            )}

            {/* Quick Theme Preview */}
            {formData.custom_theme_enabled && !showThemeCustomizer && (
              <div className="p-4 rounded-lg border border-line bg-subtle">
                <div className="flex items-center justify-between mb-2">
                  <h3 className="font-semibold text-heading" style={{ fontFamily: formData.theme_config.fontFamily }}>
                    {GALLERY_THEME_PRESETS[formData.theme_preset]?.name || 'Custom Theme'}
                  </h3>
                  <div className="flex gap-2">
                    <div 
                      className="w-6 h-6 rounded-full border-2 border-white shadow-sm"
                      style={{ backgroundColor: formData.theme_config.primaryColor }}
                    />
                    <div 
                      className="w-6 h-6 rounded-full border-2 border-white shadow-sm"
                      style={{ backgroundColor: formData.theme_config.accentColor }}
                    />
                  </div>
                </div>
                <p className="text-sm text-soft">
                  {t('branding.galleryLayout', 'Gallery Layout')}: <span className="font-medium">{t(`branding.layoutNames.${formData.theme_config.galleryLayout || 'grid'}`, formData.theme_config.galleryLayout || 'grid')}</span>
                </p>
              </div>
            )}

            {/* Theme Customizer */}
            {formData.custom_theme_enabled && showThemeCustomizer && (
              <div className="space-y-6">
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                  {/* Theme Customizer */}
                  <ThemeCustomizerEnhanced
                    value={formData.theme_config}
                    onChange={handleThemeChange}
                    presetName={formData.theme_preset}
                    onPresetChange={handlePresetChange}
                    forceColorMode={publicSettings?.branding_force_color_mode ?? null}
                    onSyncFromBranding={() => {
                      // Pull the 8 colour tokens (+ legacy primary alias) from
                      // the global Branding theme into the current event theme.
                      // Layout / header / typography are kept untouched so an
                      // admin who has already arranged structure can refresh
                      // just the palette.
                      const branding = settings?.theme_config as ThemeConfig | undefined;
                      if (!branding) {
                        toast.error(t('toast.brandingThemeMissing', 'No branding theme has been saved yet.'));
                        return;
                      }
                      setFormData(prev => ({
                        ...prev,
                        theme_preset: 'custom',
                        theme_config: {
                          ...prev.theme_config,
                          primaryColor: branding.primaryColor,
                          accentColor: branding.accentColor,
                          accentDarkColor: branding.accentDarkColor,
                          backgroundColor: branding.backgroundColor,
                          surfaceColor: branding.surfaceColor,
                          elevatedColor: branding.elevatedColor,
                          surfaceBorderColor: branding.surfaceBorderColor,
                          textColor: branding.textColor,
                          mutedTextColor: branding.mutedTextColor,
                          colorMode: branding.colorMode ?? prev.theme_config.colorMode,
                        },
                      }));
                      toast.success(t('toast.brandingPaletteSynced', 'Palette synced from Branding.'));
                    }}
                  />
                  
                  {/* Gallery Preview */}
                  <div className="lg:sticky lg:top-4 lg:h-fit">
                    <GalleryPreview 
                      theme={formData.theme_config} 
                      className="shadow-lg" 
                    />
                  </div>
                </div>
              </div>
            )}

            {/* Custom CSS Template Selection */}
            {formData.custom_theme_enabled && cssTemplates && cssTemplates.length > 0 && (
              <div className="pt-6 border-t border-line">
                <h3 className="text-md font-semibold text-heading mb-3 flex items-center gap-2">
                  <Code className="w-4 h-4" />
                  {t('events.customCssTemplate', 'Custom CSS Template')}
                </h3>
                <p className="text-sm text-soft mb-4">
                  {t('events.customCssTemplateDesc', 'Apply a custom CSS template to style the gallery with unique visual effects.')}
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                  {/* No template option */}
                  <button
                    type="button"
                    onClick={() => setFormData({ ...formData, css_template_id: null })}
                    className={`p-4 rounded-lg border-2 transition-all text-left ${
                      formData.css_template_id === null
                        ? 'tile-selected'
                        : 'border-line hover:border-line-strong'
                    }`}
                  >
                    <div className="font-medium text-sm text-heading">{t('events.noTemplate', 'No Template')}</div>
                    <div className="text-xs text-muted mt-1">
                      {t('events.useThemeOnly', 'Use theme preset only')}
                    </div>
                  </button>

                  {/* Available templates */}
                  {cssTemplates.map(template => (
                    <button
                      key={template.id}
                      type="button"
                      onClick={() => setFormData({ ...formData, css_template_id: template.id })}
                      className={`p-4 rounded-lg border-2 transition-all text-left ${
                        formData.css_template_id === template.id
                          ? 'tile-selected'
                          : 'border-line hover:border-line-strong'
                      }`}
                    >
                      <div className="font-medium text-sm text-heading">{template.name}</div>
                      <div className="text-xs text-muted mt-1">
                        {t('events.customTemplate', 'Custom Template')} {template.slot_number}
                      </div>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        </Card>

        {/* Feedback Settings */}
        <FeedbackSettings
          settings={formData.feedback_settings}
          onChange={(settings) => {
            markPresetFieldDirty('feedback_settings');
            setFormData(prev => ({ ...prev, feedback_settings: settings }));
          }}
        />

        {/* Form Actions */}
        <div className="flex items-center justify-end gap-3">
          <Button
            type="button"
            variant="outline"
            onClick={() => navigate('/admin/events')}
          >
            {t('common.cancel')}
          </Button>
          <Button
            type="submit"
            variant="primary"
            isLoading={createMutation.isPending}
            disabled={createMutation.isPending}
          >
            {t('events.createEvent')}
          </Button>
        </div>
      </form>
    </div>
  );
};
