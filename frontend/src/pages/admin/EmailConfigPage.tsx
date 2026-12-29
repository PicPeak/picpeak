import React, { useState, useRef } from 'react';
import {
  Mail,
  Send,
  Server,
  Lock,
  User,
  AlertCircle,
  CheckCircle,
  Eye,
  EyeOff,
  ShieldAlert,
  Copy,
} from 'lucide-react';
import { toast } from 'react-toastify';

import { Button, Input, Card, Loading } from '../../components/common';
import { EmailPreviewModal } from '../../components/admin/EmailPreviewModal';
import { EmailTemplateEditor } from '../../components/admin/EmailTemplateEditor';
import { SentEmailsPanel } from '../../components/admin/SentEmailsPanel';
import { ReceivedEmailsPanel } from '../../components/admin/ReceivedEmailsPanel';
import { IncomingMailConfigCard } from '../../components/admin/IncomingMailConfigCard';
import { CustomerMailboxCard } from '../../components/admin/CustomerMailboxCard';
import { useSaveCardHost } from '../../components/admin/saveCard';
import { Palette, RefreshCw, Info, AlertTriangle } from 'lucide-react';
import { Link, useSearchParams } from 'react-router-dom';
import { useQuery, useMutation } from '@tanstack/react-query';
import { useModal, useMutationWithToast } from '../../hooks';
import { SettingsSaveBar } from '../../components/admin/SettingsSaveBar';
import { useConfirm } from '../../components/common/ConfirmDialog';
import { emailService, type EmailConfig, type EmailTemplate, type EmailTemplateTranslation } from '../../services/email.service';
import { settingsService } from '../../services/settings.service';
import { businessProfileService } from '../../services/businessProfile.service';
import { useTranslation } from 'react-i18next';
import { SUPPORTED_LANGUAGES } from "../../components/common/LanguageSelector.tsx";
import { useFeatureFlags, type FeatureKey } from '../../contexts/FeatureFlagsContext';
import { SectionPageHeader } from '../../components/admin/SectionPageHeader';
import { emailColorsFromBranding, lowListPanelContrast } from '../../utils/emailBrandingSync';
import { ColorPickerRow } from '../../components/admin/theme-customizer/ColorPickerRow';
import { mailPolicyError } from '../../utils/mailErrors';

/**
 * Template categorisation (migration 098). Sidebar sections render
 * in this order. Empty categories are hidden automatically. New
 * categories: add the key here, give it an i18n label
 * (email.categories.<key>), set `feature_flag` on templates that
 * should chip out when the matching flag is off. No other UI
 * changes required.
 */
const CATEGORY_ORDER: readonly string[] = [
  'core',
  'customers',
  'calendar',
  'quotes',
  // 'contracts' sits between quotes and billing — matches the
  // quote → contract → invoice document flow + the order of the
  // Admin → Clients sub-nav so admins find the right bucket at a
  // glance. Migration 130 seeds rows with category='contracts';
  // before this entry existed they fell through to 'core' via the
  // unknown-category fallback below.
  'contracts',
  'billing',
  // The website's contact form mails (issue 2618, migration 382).
  'website',
] as const;

/**
 * Sub-categorisation inside `core` (which carries 14 templates and
 * deserves its own internal headers). Order is the render sequence.
 * Templates whose subcategory isn't in this list fall through to a
 * trailing "other" bucket so a forward-compat row never disappears.
 * Other top-level categories are flat (no sub-sections) for now.
 */
const CORE_SUBCATEGORY_ORDER: readonly string[] = [
  'gallery',
  'admin',
  'backup',
  'system',
] as const;

/**
 * Realistic stand-ins for the variables whose *shape* matters in a
 * preview — a date has to read like a date, a link like a link. This is
 * deliberately not a full list of every variable every template declares;
 * `buildPreviewSampleData` below covers the rest.
 */
const PREVIEW_SAMPLE_VALUES: Record<string, string> = {
  sender_name: 'Ada Lovelace',
  sender_email: 'ada@example.com',
  sender_phone: '+41 44 123 45 67',
  page_title: 'Contact',
  page_url: 'https://studio.example.com/contact',
  message: 'Hello! We are getting married in June and would love to hear about your packages.',
  inbox_link: 'https://studio.example.com/admin/messages',
  event_name: 'John & Jane Wedding',
  event_date: 'December 25, 2024',
  expiry_date: 'January 25, 2025',
  gallery_link: 'https://photos.example.com/gallery/john-jane-wedding',
  gallery_password: '••••••••',
  host_name: 'Jane Doe',
  host_email: 'host@example.com',
  admin_email: 'admin@example.com',
  days_remaining: '30',
  welcome_message: 'Thank you for celebrating our special day with us!',
};

/**
 * Build the preview payload from the template's OWN declared `variables`,
 * so the two can no longer drift apart. The previous hand-maintained key
 * list had gone stale and left {{host_name}}, {{gallery_password}} and
 * {{expiry_date}} rendering as raw tokens in the gallery_created preview.
 * Variables without a curated value get a readable stand-in rather than an
 * unsubstituted {{token}}.
 */
export const buildPreviewSampleData = (variables: string[] = []): Record<string, string> =>
  Object.fromEntries(
    variables.map((name) => [name, PREVIEW_SAMPLE_VALUES[name] ?? `[${name}]`])
  );

/**
 * Display name per `template_key`, for the sidebar entry and the read-only
 * "Template name" field. Anything not listed falls back to the raw key.
 *
 * This replaces `defaultTemplateKeys`, which carried a stand-in
 * subject/body/variables triple per template. That payload was dead — only
 * the name was ever read — and it had drifted: its {{password}} and
 * {{expiration_date}} tokens exist in no shipped template (they are
 * {{gallery_password}} and {{expiry_date}}), which is where the stale preview
 * sample keys came from. It also covered four keys, so every other template
 * rendered its raw snake_case key as its name.
 *
 * Keys come from backend/migrations/core/*.js (core, customers, transfers)
 * and backend/src/services/{crm,contract,eventReminder}EmailTemplates.js
 * (quotes, billing, contracts, event reminders).
 */
const TEMPLATE_DISPLAY_NAMES: Record<string, string> = {
  // core / gallery
  gallery_created: 'Gallery Created',
  expiration_warning: 'Expiration Warning',
  gallery_expired: 'Gallery Expired',
  archive_complete: 'Archive Complete (Admin)',
  // two-stage delivery (issue 1562)
  gallery_completed: 'Complete Gallery Ready',
  delivery_due_reminder: 'Full Gallery Due (Admin)',
  download_ready: 'Download Ready',
  // finish selection / approve edited photos (issue 1733)
  selection_submitted: 'Selection Finished / Photos Approved (Admin)',
  // core / admin
  admin_invitation: 'Admin Invitation',
  admin_password_reset: 'Admin Password Reset',
  // core / backup
  backup_completed: 'Backup Completed',
  backup_failed: 'Backup Failed',
  backup_verification_failed: 'Backup Verification Failed',
  database_backup_completed: 'Database Backup Completed',
  database_backup_failed: 'Database Backup Failed',
  restore_completed: 'Restore Completed',
  restore_failed: 'Restore Failed',
  // core / system
  version_update_available: 'Version Update Available',
  version_update_test: 'Version Update (Test)',
  // core / transfers
  transfer_ready: 'Transfer Ready',
  transfer_link_expired: 'Transfer Link Expired',
  // customers
  customer_invitation: 'Customer Invitation',
  customer_invitation_reminder: 'Customer Invitation Reminder',
  customer_password_reset: 'Customer Password Reset',
  customer_gallery_assigned: 'Gallery Assigned to Customer',
  customer_document_shared: 'Document Shared with Customer',
  customer_document_uploaded_admin: 'Customer Uploaded a Document (Admin)',
  customer_document_reviewed: 'Customer Document Not Accepted',
  customer_document_access_alert_admin: 'Unusual Document Access (Admin)',
  customer_document_requested: 'Document Requested from Customer',
  customer_document_request_reminder: 'Document Request Reminder',
  album_shipped: 'Album Shipped',
  project_brief_updated: 'Project Brief Updated',
  website_contact_admin: 'Website Message (to the Studio)',
  website_contact_confirmation: 'Website Message Confirmation (to the Visitor)',
  // quotes
  quote_sent: 'Quote Sent',
  quote_accepted_customer: 'Quote Accepted (Customer)',
  quote_accepted_admin: 'Quote Accepted (Admin)',
  quote_declined_admin: 'Quote Declined (Admin)',
  // contracts
  contract_sent: 'Contract Sent',
  contract_fully_signed: 'Contract Fully Signed',
  contract_signed_admin_notification: 'Contract Signed (Admin)',
  // billing
  invoice_sent: 'Invoice Sent',
  invoice_reminder_first: 'Invoice Reminder (1st)',
  invoice_reminder_second: 'Invoice Reminder (2nd)',
  invoice_paid_receipt: 'Invoice Paid — Receipt',
  invoice_paid_admin_notification: 'Invoice Paid (Admin)',
  goal_reminder: 'Goal Reminder (Admin)',
  invoice_cancelled: 'Invoice Cancelled',
  invoice_payment_check: 'Payment Check (Admin)',
  invoice_collections_handoff: 'Collections Handoff',
  storno_issued: 'Credit Note Issued',
  // event reminders
  event_reminder_default: 'Event Reminder (Default)',
  event_reminder_wedding: 'Event Reminder (Wedding)',
  event_reminder_birthday: 'Event Reminder (Birthday)',
  event_reminder_corporate: 'Event Reminder (Corporate)',
  event_reminder_other: 'Event Reminder (Other)',
};

/**
 * The templates to list: not those of a feature this build does not offer
 * (the website builder's mails on a stable build). A feature that is only
 * switched off keeps its templates, chip-tagged below.
 */
export function availableTemplates<T extends { feature_flag?: string | null }>(
  templates: T[],
  isAvailable: (key: FeatureKey) => boolean,
): T[] {
  return templates.filter((template) => !template.feature_flag || isAvailable(template.feature_flag as FeatureKey));
}

/** ?template=<key> opens the Templates tab on that template (a link from elsewhere). */
export function initialEmailView(params: URLSearchParams): { tab: 'smtp' | 'templates'; templateKey: string } {
  const key = params.get('template') || '';
  return /^[a-z0-9_]{1,80}$/.test(key) ? { tab: 'templates', templateKey: key } : { tab: 'smtp', templateKey: 'gallery_created' };
}

export const EmailConfigPage: React.FC = () => {
  const { t, i18n } = useTranslation();
  const [searchParams] = useSearchParams();
  const [initialView] = useState(() => initialEmailView(searchParams));
  const [activeTab, setActiveTab] = useState<'smtp' | 'templates' | 'sent' | 'received'>(initialView.tab);
  const [selectedTemplateKey, setSelectedTemplateKey] = useState<string>(initialView.templateKey);
  // For callbacks that outlive a render (a save completing after a switch).
  const selectedTemplateKeyRef = useRef(selectedTemplateKey);
  selectedTemplateKeyRef.current = selectedTemplateKey;
  const [editedTemplate, setEditedTemplate] = useState<Partial<EmailTemplate>>({});
  const [editingLang, setEditingLang] = useState<string>('en');
  const [showPassword, setShowPassword] = useState(false);
  const [testEmail, setTestEmail] = useState('');
  const previewModal = useModal();
  const [previewData, setPreviewData] = useState<{ subject: string; htmlContent: string; textContent?: string }>({
    subject: '',
    htmlContent: '',
    textContent: ''
  });
  // 8-token email palette. The first two are the historical settings —
  // upgraded installs keep their saved values. The last six are new and
  // default to the literals previously hard-coded into emailProcessor.js,
  // which means an admin who never opens this card sees emails render
  // exactly as before. Touching any picker enables full email theming.
  // Empty: follows the brand's filled accent (Branding › Colours).
  const [emailPrimaryColor, setEmailPrimaryColor] = useState('');
  const [emailSecondaryColor, setEmailSecondaryColor] = useState('#f9f9f9');
  const [emailBodyBgColor, setEmailBodyBgColor] = useState('#f5f5f5');
  const [emailContainerBgColor, setEmailContainerBgColor] = useState('#ffffff');
  const [emailListBgColor, setEmailListBgColor] = useState('#f9f9f9');
  const [emailBodyTextColor, setEmailBodyTextColor] = useState('#333333');
  const [emailMutedTextColor, setEmailMutedTextColor] = useState('#666666');
  const [emailButtonTextColor, setEmailButtonTextColor] = useState('#ffffff');
  const { flags: featureFlags, isAvailable } = useFeatureFlags();

  // SMTP Configuration state
  const [smtpConfig, setSmtpConfig] = useState<EmailConfig>({
    smtp_host: '',
    smtp_port: 587,
    smtp_secure: false,
    smtp_user: '',
    smtp_pass: '',
    from_email: '',
    from_name: 'Photo Sharing',
    tls_reject_unauthorized: true
  });

  // Migration 198 — whether the global footer signature is on. Read-only
  // here; the toggle itself lives on Settings → Business profile.
  //
  // This tab is reachable with `email.view`, but GET /admin/business-profile
  // requires `settings.view` / `settings.banking`. An email-only role gets a
  // 403, and reporting that as "signature is off" would be stating something
  // false about a mail they are about to send — so an unreadable profile
  // renders nothing at all rather than a guess (#1264 review).
  const { data: businessProfile, isError, isPending } = useQuery({
    queryKey: ['business-profile'],
    queryFn: () => businessProfileService.get(),
    enabled: activeTab === 'smtp',
    retry: false,
  });
  // Pending counts as unknown too. The other queries on this tab are often
  // cached and paint first, so `?? false` announced "signature is off" for
  // as long as this request was in flight — a wrong statement about a mail
  // the admin is about to send, not merely a slow one.
  const signatureUnknown = isError || isPending || !businessProfile;
  const signatureEnabled = businessProfile?.profile?.emailSignatureEnabled ?? false;

  // Fetch SMTP config
  const { isLoading: configLoading } = useQuery({
    queryKey: ['email-config'],
    queryFn: () => emailService.getConfig(),
  });

  // Fetch email branding colors from app settings
  const { data: allSettings } = useQuery({
    queryKey: ['admin-settings'],
    queryFn: () => settingsService.getAllSettings(),
  });

  // Server snapshots for the shared save bar: the bar is dirty when a draft
  // differs from these, and Discard puts the draft back.
  // What an empty Primary follows: the brand's filled accent.
  const brandAccent: string = (allSettings?.theme_config?.accentDarkColor as string | undefined)
    || (allSettings?.theme_config?.primaryColor as string | undefined) || '#5C8762';
  const colorsDraft = {
    primary: emailPrimaryColor, secondary: emailSecondaryColor, bodyBg: emailBodyBgColor,
    containerBg: emailContainerBgColor, listBg: emailListBgColor, bodyText: emailBodyTextColor,
    mutedText: emailMutedTextColor, buttonText: emailButtonTextColor,
  };
  const [loadedColors, setLoadedColors] = useState<typeof colorsDraft | null>(null);
  const applyColors = (c: typeof colorsDraft) => {
    setEmailPrimaryColor(c.primary); setEmailSecondaryColor(c.secondary); setEmailBodyBgColor(c.bodyBg);
    setEmailContainerBgColor(c.containerBg); setEmailListBgColor(c.listBg); setEmailBodyTextColor(c.bodyText);
    setEmailMutedTextColor(c.mutedText); setEmailButtonTextColor(c.buttonText);
  };
  const [loadedSmtp, setLoadedSmtp] = useState<EmailConfig | null>(null);
  const [loadedTemplate, setLoadedTemplate] = useState<Partial<EmailTemplate>>({});

  React.useEffect(() => {
    if (allSettings) {
      const next = {
        primary: allSettings.email_primary_color || '',
        secondary: allSettings.email_secondary_color || '#f9f9f9',
        bodyBg: allSettings.email_body_bg_color || '#f5f5f5',
        containerBg: allSettings.email_container_bg_color || '#ffffff',
        listBg: allSettings.email_list_bg_color || '#f9f9f9',
        bodyText: allSettings.email_body_text_color || '#333333',
        mutedText: allSettings.email_muted_text_color || '#666666',
        buttonText: allSettings.email_button_text_color || '#ffffff',
      };
      applyColors(next);
      setLoadedColors(next);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allSettings]);

  // Fetch email templates
  const { data: templates = [], isLoading: templatesLoading } = useQuery({
    queryKey: ['email-templates'],
    queryFn: () => emailService.getTemplates()
  });

  // Fetch selected template details
  const { data: selectedTemplate } = useQuery({
    queryKey: ['email-template', selectedTemplateKey],
    queryFn: () => emailService.getTemplate(selectedTemplateKey),
    enabled: !!selectedTemplateKey && activeTab === 'templates',
  });

  // Update local state when data is fetched
  React.useEffect(() => {
    const fetchConfig = async () => {
      try {
        const config = await emailService.getConfig();
        setSmtpConfig(config);
        setLoadedSmtp(config);
      } catch (error) {
        // Config might not exist yet
      }
    };
    fetchConfig();
  }, []);

  React.useEffect(() => {
    if (selectedTemplate) {
      setEditedTemplate(selectedTemplate);
      setLoadedTemplate(selectedTemplate);
    }
  }, [selectedTemplate]);

  // Mutations
  // Surface the actual backend error (SMTP auth/connection failure, masked
  // password, private-host rejection, …) instead of a generic toast — for
  // email config these messages are the whole diagnosis.
  const errMsg = (e: any, fallback: string): string =>
    mailPolicyError(e, t)
    || e?.response?.data?.error
    || e?.response?.data?.details
    || e?.message
    || fallback;

  const saveConfigMutation = useMutationWithToast({
    mutationFn: (config: EmailConfig) => emailService.updateConfig(config),
    successMessage: t('toast.emailConfigSaved'),
    invalidateKeys: [['email-config']],
    errorMessage: (e: any) => errMsg(e, t('toast.saveError')),
  });

  const testEmailMutation = useMutationWithToast({
    mutationFn: (email: string) => emailService.testEmail(email),
    successMessage: t('email.testEmailSuccess'),
    errorMessage: (e: any) => errMsg(e, t('toast.saveError')),
  });

  const flushQueueMutation = useMutation({
    mutationFn: () => emailService.flushQueue(),
    onSuccess: (summary) => {
      if (summary.deferred) {
        toast.warning(t('email.flushQueue.deferred', { count: summary.deferred }));
      } else if (summary.processed === 0) {
        toast.info(t('email.flushQueue.empty'));
      } else {
        toast.success(t('email.flushQueue.success', { sent: summary.sent, failed: summary.failed }));
      }
    },
    onError: (e: any) => {
      toast.error(errMsg(e, t('toast.saveError')));
    }
  });

  const saveTemplateMutation = useMutationWithToast({
    mutationFn: ({ key, translations }: { key: string; translations: Record<string, EmailTemplateTranslation> }) =>
      emailService.updateTemplate(key, { translations }),
    successMessage: t('toast.saveSuccess'),
    invalidateKeys: [['email-templates'], ['email-template', selectedTemplateKey]],
    errorMessage: () => t('toast.saveError'),
  });

  const saveEmailColorsMutation = useMutationWithToast({
    mutationFn: (colors: Record<string, string>) =>
      settingsService.updateSettings(colors),
    successMessage: t('toast.saveSuccess'),
    invalidateKeys: [['admin-settings']],
    errorMessage: () => t('toast.saveError'),
  });

  const handleSaveEmailColors = () => {
    const snapshot = colorsDraft;
    void saveEmailColorsMutation.mutateAsync({
      email_primary_color: emailPrimaryColor,
      email_secondary_color: emailSecondaryColor,
      email_body_bg_color: emailBodyBgColor,
      email_container_bg_color: emailContainerBgColor,
      email_list_bg_color: emailListBgColor,
      email_body_text_color: emailBodyTextColor,
      email_muted_text_color: emailMutedTextColor,
      email_button_text_color: emailButtonTextColor,
    }).then(() => setLoadedColors(snapshot)).catch(() => {});
  };

  /**
   * Sync email colours from the active Branding theme so admins can hit one
   * button and have email + site share an identical palette.
   *
   * Mapping (Branding token → email token):
   *   accentDarkColor   → email_primary_color    (header bg, H2, button bg, link)
   *   surfaceColor      → email_secondary_color  (footer bg)
   *   backgroundColor   → email_body_bg_color    (outer wrapper)
   *   surfaceColor      → email_container_bg_color (email card)
   *   elevatedColor     → email_list_bg_color    (info <ul> panel)
   *   textColor         → email_body_text_color
   *   mutedTextColor    → email_muted_text_color
   *   (constant)        → email_button_text_color (#ffffff — no Branding equivalent)
   *
   * Missing tokens fall back to the defaults of the theme's own colour mode
   * (see utils/emailBrandingSync).
   *
   * Just updates local state — admin still has to click Save to persist.
   * That two-step keeps the flow predictable and avoids surprise saves.
   */
  const handleSyncFromBranding = () => {
    const c = emailColorsFromBranding(allSettings?.theme_config);
    // Primary follows Colours on its own once it is empty.
    setEmailPrimaryColor('');
    setEmailSecondaryColor(c.secondary);
    setEmailBodyBgColor(c.bodyBg);
    setEmailContainerBgColor(c.containerBg);
    setEmailListBgColor(c.listBg);
    setEmailBodyTextColor(c.bodyText);
    setEmailMutedTextColor(c.mutedText);
    // Button text stays #ffffff — needs to read on accent-dark fill regardless
    // of branding accent choice. Admins can still override it manually.
    toast.info(t('email.syncedFromBranding', 'Email colours synced from Branding. Click Save to apply.'));
  };

  // ---- Shared save bar: one bar per sub-tab saves whatever is dirty ----
  const confirm = useConfirm();
  const smtpDirty = !!loadedSmtp && JSON.stringify(smtpConfig) !== JSON.stringify(loadedSmtp);
  const colorsDirty = !!loadedColors && JSON.stringify(colorsDraft) !== JSON.stringify(loadedColors);
  const templateDirty = JSON.stringify(editedTemplate.translations ?? null) !== JSON.stringify(loadedTemplate.translations ?? null);
  const incoming = useSaveCardHost();
  const customerMailbox = useSaveCardHost();
  const isDirty = activeTab === 'smtp' ? (smtpDirty || colorsDirty || incoming.dirty || customerMailbox.dirty) : activeTab === 'templates' ? templateDirty : false;
  const discardActive = () => {
    if (activeTab === 'smtp') {
      if (loadedSmtp) setSmtpConfig(loadedSmtp);
      if (loadedColors) applyColors(loadedColors);
      incoming.discard();
      customerMailbox.discard();
    } else if (activeTab === 'templates') {
      setEditedTemplate(loadedTemplate);
    }
  };
  const confirmDiscard = () => confirm({
    title: t('settings.saveBar.leaveTitle', 'Discard unsaved changes?'),
    message: t('settings.saveBar.leaveMessage', 'You have unsaved changes on this page. Leaving now discards them.'),
    confirmLabel: t('settings.saveBar.leaveConfirm', 'Discard and leave'),
    cancelLabel: t('settings.saveBar.leaveCancel', 'Stay'),
    variant: 'warning',
  });
  const switchTab = async (tab: typeof activeTab) => {
    if (tab === activeTab) return;
    if (isDirty && !(await confirmDiscard())) return;
    if (isDirty) discardActive();
    setActiveTab(tab);
  };
  const pickTemplate = async (template: EmailTemplate) => {
    if (template.template_key === selectedTemplateKey) return;
    if (templateDirty && !(await confirmDiscard())) return;
    setSelectedTemplateKey(template.template_key);
    setEditedTemplate(template);
    setLoadedTemplate(template);
  };

  const handleSaveSmtp = () => {
    // Validate SMTP config
    if (!smtpConfig.smtp_host || !smtpConfig.smtp_port || !smtpConfig.from_email) {
      toast.error(t('errors.requiredFields'));
      return;
    }

    void saveConfigMutation.mutateAsync(smtpConfig).then(() => setLoadedSmtp(smtpConfig)).catch(() => {});
  };

  const handleTestEmail = () => {
    if (!testEmail) {
      toast.error(t('errors.enterTestEmail'));
      return;
    }

    testEmailMutation.mutate(testEmail);
  };

  // Get current translation for the editing language
  const currentTranslation = editedTemplate.translations?.[editingLang] || { subject: '', body_html: '', body_text: '' };

  const handleTranslationChange = (field: keyof EmailTemplateTranslation, value: string) => {
    setEditedTemplate(prev => ({
      ...prev,
      translations: {
        ...prev.translations,
        [editingLang]: {
          // Seed the empty translation when this language has none yet,
          // otherwise the first edit stores a partial object missing the
          // other required fields.
          ...(prev.translations?.[editingLang] || { subject: '', body_html: '', body_text: '' }),
          [field]: value,
        },
      },
    }));
  };

  const handleCopyFromLanguage = (sourceLang: string) => {
    const sourceTranslation = editedTemplate.translations?.[sourceLang];
    if (!sourceTranslation) return;

    setEditedTemplate(prev => ({
      ...prev,
      translations: {
        ...prev.translations,
        [editingLang]: { ...sourceTranslation },
      },
    }));
    toast.info(t('email.copiedFromLanguage', { language: SUPPORTED_LANGUAGES.find(l => l.code === sourceLang)?.name || sourceLang }));
  };

  const handleSaveTemplate = () => {
    if (selectedTemplateKey && editedTemplate.translations) {
      const snapshot = editedTemplate;
      const savedKey = selectedTemplateKey;
      void saveTemplateMutation.mutateAsync({
        key: savedKey,
        translations: editedTemplate.translations,
      }).then(() => {
        // Only if this template is still the open one: picking another
        // template while the save was in flight has already loaded that
        // one's snapshot, and this one's must not replace it — Discard
        // would then copy A into B's editor.
        if (selectedTemplateKeyRef.current === savedKey) setLoadedTemplate(snapshot);
      }).catch(() => {});
    }
  };

  const handlePreviewTemplate = async () => {
    if (!selectedTemplateKey || !editedTemplate) return;

    // Sample data is derived from the template's declared variables
    const sampleData = buildPreviewSampleData(editedTemplate.variables);

    try {
      const preview = await emailService.previewTemplate(selectedTemplateKey, sampleData, editingLang);
      setPreviewData({
        subject: preview.subject,
        htmlContent: preview.body_html,
        textContent: preview.body_text
      });
      previewModal.open();
    } catch (error) {
      toast.error(t('toast.saveError'));
    }
  };

  // Count how many languages have translations for a template
  const getTranslationCount = (template: EmailTemplate) => {
    if (!template.translations) return 0;
    return Object.keys(template.translations).filter(
      lang => template.translations[lang]?.subject || template.translations[lang]?.body_html
    ).length;
  };

  // Languages that have content and can be copied from
  const copySourceLanguages = SUPPORTED_LANGUAGES.filter(
    lang => lang.code !== editingLang && editedTemplate.translations?.[lang.code]?.body_html
  );

  if (configLoading || templatesLoading) {
    return (
      <div className="flex items-center justify-center min-h-[400px]">
        <Loading size="lg" text={t('email.loadingSettings')} />
      </div>
    );
  }

  return (
    <div>
      <SectionPageHeader
        icon={Mail}
        title={t('email.title')}
        description={t('email.subtitle')}
      />

      {/* Tab Navigation */}
      <div className="border-b border-line mb-6">
        <nav className="-mb-px flex gap-6">
          <button
            onClick={() => { void switchTab('smtp'); }}
            className={`py-2 px-1 border-b-2 font-medium text-sm transition-colors ${
              activeTab === 'smtp'
                ? 'border-accent text-accent'
                : 'border-transparent text-muted hover:text-body'
            }`}
          >
            {t('email.smtpSettings')}
          </button>
          <button
            onClick={() => { void switchTab('templates'); }}
            className={`py-2 px-1 border-b-2 font-medium text-sm transition-colors ${
              activeTab === 'templates'
                ? 'border-accent text-accent'
                : 'border-transparent text-muted hover:text-body'
            }`}
          >
            {t('email.emailTemplates')}
          </button>
          <button
            onClick={() => { void switchTab('sent'); }}
            className={`py-2 px-1 border-b-2 font-medium text-sm transition-colors ${
              activeTab === 'sent'
                ? 'border-accent text-accent'
                : 'border-transparent text-muted hover:text-body'
            }`}
          >
            {t('email.sentEmails.tab', 'Sent emails')}
          </button>
          {featureFlags.incomingMail && (
            <button
              onClick={() => { void switchTab('received'); }}
              className={`py-2 px-1 border-b-2 font-medium text-sm transition-colors ${
                activeTab === 'received'
                  ? 'border-accent text-accent'
                  : 'border-transparent text-muted hover:text-body'
              }`}
            >
              {t('email.received.tab', 'Received emails')}
            </button>
          )}
        </nav>
      </div>

      {/* Sent emails Tab */}
      {activeTab === 'sent' && <SentEmailsPanel />}

      {/* Received emails Tab */}
      {activeTab === 'received' && <ReceivedEmailsPanel />}

      {/* SMTP Settings Tab */}
      {activeTab === 'smtp' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {/* The footer signature (migration 198) is applied by the email
              wrapper to every send from this page, but it's configured on
              the Business profile — point at it from where the mail is set
              up rather than making the operator hunt for it. */}
          {!signatureUnknown && (
          <div className="lg:col-span-2 flex items-start gap-2 rounded-md border border-line bg-neutral-50 dark:bg-neutral-800/60 p-3 text-sm text-soft">
            <Info className="w-4 h-4 mt-0.5 shrink-0" />
            <span>
              {signatureEnabled
                ? t('email.signatureOn', 'Footer signature is on — your business address is appended to automatic emails. Replies you write in Messages are sent as typed.')
                : t('email.signatureOff', 'Footer signature is off — emails show the logo and company name only.')}
              {' '}
              <Link to="/admin/settings?tab=businessProfile" className="underline hover:no-underline" style={{ color: 'var(--color-accent)' }}>
                {t('email.signatureEdit', 'Edit in Business profile')}
              </Link>
            </span>
          </div>
          )}
          <Card padding="md">
            <h2 className="text-lg font-semibold text-heading mb-4">{t('email.smtpConfiguration')}</h2>
            <p className="text-sm text-soft mb-4">{t('email.networkPolicyHelp')}</p>

            <div className="space-y-4">
              <div>
                <label className="block text-sm font-medium text-body mb-1">
                  {t('email.smtpHost')} <span className="text-danger">*</span>
                </label>
                <Input
                  type="text"
                  value={smtpConfig.smtp_host}
                  onChange={(e) => setSmtpConfig(prev => ({ ...prev, smtp_host: e.target.value }))}
                  placeholder="smtp.gmail.com"
                  leftIcon={<Server className="w-5 h-5 text-faint" />}
                />
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium text-body mb-1">
                    {t('email.port')} <span className="text-danger">*</span>
                  </label>
                  <Input
                    type="number"
                    value={smtpConfig.smtp_port}
                    onChange={(e) => setSmtpConfig(prev => ({ ...prev, smtp_port: parseInt(e.target.value) || 587 }))}
                    placeholder="587"
                  />
                </div>

                <div>
                  <label className="block text-sm font-medium text-body mb-1">
                    {t('email.security')}
                  </label>
                  <select
                    value={smtpConfig.smtp_secure ? 'ssl' : 'tls'}
                    onChange={(e) => setSmtpConfig(prev => ({ ...prev, smtp_secure: e.target.value === 'ssl' }))}
                    className="w-full px-3 py-2 border border-line-strong bg-panel text-heading rounded-lg focus:ring-2 focus:ring-accent focus:border-accent-dark"
                  >
                    <option value="tls">TLS</option>
                    <option value="ssl">SSL</option>
                  </select>
                </div>
              </div>

              {/* Ignore SSL Certificate Errors */}
              <div className="mt-2">
                <label className="flex items-center gap-3 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={!smtpConfig.tls_reject_unauthorized}
                    onChange={(e) => setSmtpConfig(prev => ({ ...prev, tls_reject_unauthorized: !e.target.checked }))}
                    className="w-4 h-4 text-accent border-line-strong rounded focus:ring-accent"
                  />
                  <span className="text-sm font-medium text-body">
                    {t('email.ignoreSslErrors')}
                  </span>
                </label>
                {!smtpConfig.tls_reject_unauthorized && (
                  <div className="mt-2 p-3 bg-warning-soft border border-warning-line rounded-lg">
                    <div className="flex items-start gap-2">
                      <ShieldAlert className="w-4 h-4 text-warning-text flex-shrink-0 mt-0.5" />
                      <p className="text-xs text-warning-text">
                        {t('email.ignoreSslWarning')}
                      </p>
                    </div>
                  </div>
                )}</div>

              <div>
                <label className="block text-sm font-medium text-body mb-1">
                  {t('email.username')}
                </label>
                <Input
                  type="text"
                  value={smtpConfig.smtp_user}
                  onChange={(e) => setSmtpConfig(prev => ({ ...prev, smtp_user: e.target.value }))}
                  placeholder="your-email@gmail.com"
                  leftIcon={<User className="w-5 h-5 text-faint" />}
                />
              </div>

              <div>
                <label className="block text-sm font-medium text-body mb-1">
                  {t('email.password')}
                </label>
                <div className="relative">
                  <Input
                    type={showPassword ? 'text' : 'password'}
                    value={smtpConfig.smtp_pass}
                    onChange={(e) => setSmtpConfig(prev => ({ ...prev, smtp_pass: e.target.value }))}
                    placeholder={t('email.enterPassword')}
                    leftIcon={<Lock className="w-5 h-5 text-faint" />}
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword(!showPassword)}
                    className="absolute right-3 top-3 text-faint hover:text-soft"
                  >
                    {showPassword ? <EyeOff className="w-5 h-5" /> : <Eye className="w-5 h-5" />}
                  </button>
                </div>
              </div>

              <div>
                <label className="block text-sm font-medium text-body mb-1">
                  {t('email.fromEmail')} <span className="text-danger">*</span>
                </label>
                <Input
                  type="email"
                  value={smtpConfig.from_email}
                  onChange={(e) => setSmtpConfig(prev => ({ ...prev, from_email: e.target.value }))}
                  placeholder="noreply@yourdomain.com"
                  leftIcon={<Mail className="w-5 h-5 text-faint" />}
                />
              </div>

              <div>
                <label className="block text-sm font-medium text-body mb-1">
                  {t('email.fromName')}
                </label>
                <Input
                  type="text"
                  value={smtpConfig.from_name}
                  onChange={(e) => setSmtpConfig(prev => ({ ...prev, from_name: e.target.value }))}
                  placeholder={t('email.fromNamePlaceholder', 'Photo Sharing')}
                />
              </div>

            </div>
          </Card>

          <Card padding="md">
            <h2 className="text-lg font-semibold text-heading mb-4">{t('email.testEmailSection')}</h2>

            <div className="mb-4 p-4 bg-warning-soft border border-warning-line rounded-lg">
              <div className="flex items-start gap-3">
                <AlertCircle className="w-5 h-5 text-warning-text flex-shrink-0" />
                <div className="text-sm text-warning-text">
                  <p className="font-medium">{t('email.beforeTesting')}</p>
                  <ul className="list-disc list-inside mt-1">
                    <li>{t('email.saveSmtpFirst')}</li>
                    <li>{t('email.ensureFirewall')}</li>
                    <li>{t('email.gmailAppPassword')}</li>
                  </ul>
                </div>
              </div>
            </div>

            <div className="space-y-4">
              <div>
                <label className="block text-sm font-medium text-body mb-1">
                  {t('email.testEmailAddressLabel')}
                </label>
                <Input
                  type="email"
                  value={testEmail}
                  onChange={(e) => setTestEmail(e.target.value)}
                  placeholder="test@example.com"
                  leftIcon={<Mail className="w-5 h-5 text-faint" />}
                />
              </div>

              <Button
                variant="outline"
                onClick={handleTestEmail}
                isLoading={testEmailMutation.isPending}
                leftIcon={<Send className="w-5 h-5" />}
                className="w-full"
              >
                {t('email.sendTestEmailButton')}
              </Button>
            </div>

            <div className="mt-6 p-4 bg-success-soft border border-success-line rounded-lg">
              <div className="flex items-start gap-3">
                <CheckCircle className="w-5 h-5 text-success-text flex-shrink-0" />
                <div className="text-sm text-success-text">
                  <p className="font-medium">{t('email.commonSmtpSettings')}</p>
                  <ul className="mt-2 space-y-1">
                    <li><strong>Gmail:</strong> smtp.gmail.com:587 (TLS)</li>
                    <li><strong>Outlook:</strong> smtp-mail.outlook.com:587 (TLS)</li>
                    <li><strong>SendGrid:</strong> smtp.sendgrid.net:587 (TLS)</li>
                  </ul>
                </div>
              </div>
            </div>
          </Card>

          <Card padding="md">
            <h2 className="text-lg font-semibold text-heading mb-2">{t('email.flushQueue.title')}</h2>
            <p className="text-sm text-soft mb-4">{t('email.flushQueue.help')}</p>
            <Button
              variant="outline"
              onClick={() => flushQueueMutation.mutate()}
              isLoading={flushQueueMutation.isPending}
              leftIcon={<Send className="w-5 h-5" />}
              className="w-full"
            >
              {t('email.flushQueue.button')}
            </Button>
          </Card>
        </div>
      )}

      {/* Email Branding - below SMTP settings */}
      {activeTab === 'smtp' && (
        <div className="mt-6">
          <Card padding="md">
            <div className="flex items-center justify-between gap-4 mb-4">
              <div className="flex items-center gap-2">
                <Palette className="w-5 h-5 text-muted" />
                <h2 className="text-lg font-semibold text-heading">{t('email.brandingTitle')}</h2>
              </div>
              {/* One-click copy from Branding theme so email + site share an
                  identical palette. Just stages the values — admin still has
                  to click Save to persist (avoids surprise mass-saves). */}
              <Button
                variant="outline"
                size="sm"
                onClick={handleSyncFromBranding}
                leftIcon={<RefreshCw className="w-4 h-4" />}
              >
                {t('email.syncFromBranding', 'Sync from Branding')}
              </Button>
            </div>
            <p className="text-sm text-muted mb-6">{t('email.brandingDescription')}</p>

            {/* 8 email colour pickers. Each row uses the same compact label
                + info-tooltip pattern as the gallery palette in
                ThemeCustomizerEnhanced — keeps the two configurators visually
                consistent without sharing the React component (the email
                state is local to this page and saved through a different
                endpoint, so reuse would be more friction than value). */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-6">
              <ColorPickerRow
                label={t('email.primaryColor', 'Primary Color')}
                help={t('email.primaryColorHelp', 'Header bar, H2 headings, button background, link colour. Maps to Branding → Accent (filled).')}
                value={emailPrimaryColor || brandAccent}
                fallback={brandAccent}
                onChange={setEmailPrimaryColor}
                onReset={() => setEmailPrimaryColor('')}
                resetVisible={!!emailPrimaryColor}
                resetLabel={t('email.followColors', 'Follow Colours')}
                hint={emailPrimaryColor ? undefined : t('email.primaryFollowsColors', 'Follows Branding › Colours')}
              />
              {[

                { label: t('email.secondaryColor', 'Footer background'), help: t('email.secondaryColorHelp', 'Footer bar background. Maps to Branding → Surface.'), value: emailSecondaryColor, setter: setEmailSecondaryColor, fallback: '#f9f9f9' },
                { label: t('email.bodyBgColor', 'Page background'), help: t('email.bodyBgColorHelp', 'The wrapper around the email card — what the recipient sees behind the email itself. Maps to Branding → Background.'), value: emailBodyBgColor, setter: setEmailBodyBgColor, fallback: '#f5f5f5' },
                { label: t('email.containerBgColor', 'Email card'), help: t('email.containerBgColorHelp', 'The white card that holds the email content. Maps to Branding → Surface.'), value: emailContainerBgColor, setter: setEmailContainerBgColor, fallback: '#ffffff' },
                { label: t('email.listBgColor', 'Info panel'), help: t('email.listBgColorHelp', 'Background of the bulleted info panels inside the email body. Maps to Branding → Elevated.'), value: emailListBgColor, setter: setEmailListBgColor, fallback: '#f9f9f9' },
                { label: t('email.bodyTextColor', 'Body text'), help: t('email.bodyTextColorHelp', 'Paragraph and bold text colour. Maps to Branding → Primary text.'), value: emailBodyTextColor, setter: setEmailBodyTextColor, fallback: '#333333' },
                { label: t('email.mutedTextColor', 'Footer text'), help: t('email.mutedTextColorHelp', 'Footer text and copyright line. Maps to Branding → Secondary text.'), value: emailMutedTextColor, setter: setEmailMutedTextColor, fallback: '#666666' },
                { label: t('email.buttonTextColor', 'Button text'), help: t('email.buttonTextColorHelp', 'Text colour on filled buttons. Should contrast cleanly against the Primary colour. No Branding equivalent — usually white.'), value: emailButtonTextColor, setter: setEmailButtonTextColor, fallback: '#ffffff' },
              ].map(({ label, help, value, setter, fallback }) => (
                <ColorPickerRow key={label} label={label} help={help} value={value} fallback={fallback} onChange={setter} />
              ))}
            </div>

            {(() => {
              const ratio = lowListPanelContrast(emailBodyTextColor, emailListBgColor);
              if (ratio === null) return null;
              return (
                <div role="status" className="mt-6 flex items-start gap-2 p-3 text-sm border border-warning-line bg-warning-soft text-warning-text rounded-lg">
                  <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0" />
                  <span>
                    {t('email.listContrastWarning', 'Body text is hard to read on the Info panel (contrast {{ratio}}:1, 4.5:1 recommended). Emails switch the panel text to a readable colour automatically, but matching colours look better.', { ratio: (Math.floor(ratio * 10) / 10).toLocaleString(i18n.language, { minimumFractionDigits: 1, maximumFractionDigits: 1 }) })}
                  </span>
                </div>
              );
            })()}
          </Card>
        </div>
      )}

      {/* Email Templates Tab */}
      {/* Incoming mail (IMAP) — a second block under SMTP, flag-gated. */}
      {activeTab === 'smtp' && featureFlags.incomingMail && <IncomingMailConfigCard {...incoming.card} />}
      {activeTab === 'smtp' && featureFlags.messaging && <CustomerMailboxCard {...customerMailbox.card} />}

      {activeTab === 'templates' && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <Card padding="sm">
            <h3 className="text-lg font-semibold text-heading mb-4">{t('email.templates')}</h3>
            {/* Templates grouped by category (migration 098). Categories
                in CATEGORY_ORDER render in sequence; templates that
                report an unrecognised category fall into 'core' so a
                forward-compat row never disappears from the UI.
                Empty categories are hidden — admins don't see a
                section header with no body. Templates whose
                feature_flag is currently false stay fully visible and
                editable, just chip-tagged so the admin knows the
                feature is dormant. */}
            {(() => {
              // 1. Bucket templates by top-level category (forward-compat:
              //    unknown categories fall into 'core').
              const byCategory: Record<string, EmailTemplate[]> = {};
              for (const template of availableTemplates(templates, isAvailable)) {
                const cat = CATEGORY_ORDER.includes(template.category || 'core')
                  ? (template.category || 'core')
                  : 'core';
                (byCategory[cat] = byCategory[cat] || []).push(template);
              }
              const visibleCategories = CATEGORY_ORDER.filter((c) => byCategory[c]?.length);

              // 2. Renders a single template button. Pulled out so the
              //    flat path and the sub-category path share it.
              const renderTemplate = (template: EmailTemplate) => {
                const templateName = TEMPLATE_DISPLAY_NAMES[template.template_key] || template.template_key;
                const translationCount = getTranslationCount(template);
                const enTranslation = template.translations?.en;
                const featureOff = template.feature_flag
                  ? featureFlags[template.feature_flag as FeatureKey] === false
                  : false;
                return (
                  <button
                    key={template.template_key}
                    onClick={() => { void pickTemplate(template); }}
                    className={`w-full text-left p-3 rounded-lg transition-colors ${
                      selectedTemplateKey === template.template_key
                        ? 'tile-selected'
                        : 'bg-inset border-2 border-transparent hover:bg-hover'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <p className="font-medium text-heading truncate">
                        {templateName}
                      </p>
                      <div className="flex items-center gap-1.5 flex-shrink-0">
                        {featureOff && (
                          <span
                            className="text-[10px] uppercase tracking-wider px-1.5 py-0.5 rounded font-semibold bg-warning-soft text-warning-text"
                            title={t('email.featureOffTooltip', 'The feature this template belongs to is currently disabled. You can still edit the template — it will be used once the feature is re-enabled.')}
                          >
                            {t('email.featureOff', 'Feature off')}
                          </span>
                        )}
                        <span className="text-xs px-2 py-0.5 rounded-full bg-fill text-body">
                          {translationCount}/{SUPPORTED_LANGUAGES.length}
                        </span>
                      </div>
                    </div>
                    <p className="text-sm text-muted mt-1 truncate">
                      {enTranslation?.subject || ''}
                    </p>
                  </button>
                );
              };

              return (
                <div className="space-y-5">
                  {visibleCategories.map((category) => {
                    // Inside 'core' we group templates further by
                    // subcategory so the busy bucket reads cleanly.
                    // Other categories render their templates flat.
                    if (category === 'core') {
                      const bySub: Record<string, EmailTemplate[]> = {};
                      for (const template of byCategory.core) {
                        const sub = CORE_SUBCATEGORY_ORDER.includes(template.subcategory || '')
                          ? (template.subcategory as string)
                          : 'other';
                        (bySub[sub] = bySub[sub] || []).push(template);
                      }
                      const visibleSubs = [
                        ...CORE_SUBCATEGORY_ORDER.filter((s) => bySub[s]?.length),
                        ...(bySub.other?.length ? ['other'] : []),
                      ];
                      return (
                        <div key={category}>
                          <h4 className="px-1 mb-2 text-[11px] font-semibold uppercase tracking-wider text-muted">
                            {t(`email.categories.${category}`, category)}
                          </h4>
                          <div className="space-y-4 pl-1">
                            {visibleSubs.map((sub) => (
                              <div key={sub}>
                                <h5 className="mb-1.5 text-[10px] font-medium uppercase tracking-wider text-faint">
                                  {t(`email.subcategories.${sub}`, sub)}
                                </h5>
                                <div className="space-y-2">
                                  {bySub[sub].map(renderTemplate)}
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>
                      );
                    }
                    return (
                      <div key={category}>
                        <h4 className="px-1 mb-2 text-[11px] font-semibold uppercase tracking-wider text-muted">
                          {t(`email.categories.${category}`, category)}
                        </h4>
                        <div className="space-y-2">
                          {byCategory[category].map(renderTemplate)}
                        </div>
                      </div>
                    );
                  })}
                </div>
              );
            })()}
          </Card>

          <div className="lg:col-span-2">
            <Card padding="md">
              <div className="flex items-center justify-between mb-4">
                <h3 className="text-lg font-semibold text-heading">{t('email.editTemplate')}</h3>
                <div className="flex gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={handlePreviewTemplate}
                    leftIcon={<Eye className="w-4 h-4" />}
                  >
                    {t('email.preview')}
                  </Button>
                </div>
              </div>

              {/* Language tabs */}
              <div className="flex flex-wrap gap-1 mb-4 p-1 bg-inset rounded-lg">
                {SUPPORTED_LANGUAGES.map(lang => {
                  const hasContent = editedTemplate.translations?.[lang.code]?.body_html;
                  return (
                    <button
                      key={lang.code}
                      onClick={() => setEditingLang(lang.code)}
                      className={`px-3 py-1.5 text-sm font-medium rounded-md transition-colors flex items-center gap-1.5 ${
                        editingLang === lang.code
                          ? 'bg-panel text-accent-dark shadow-sm'
                          : 'text-soft hover:text-body'
                      }`}
                    >
                      <lang.Flag/>
                      <span>{lang.name}</span>
                      {!hasContent && lang.code !== 'en' && (
                        <span className="w-1.5 h-1.5 rounded-full bg-warning" title={t('email.noTranslation')} />
                      )}
                    </button>
                  );
                })}
              </div>

              {/* Copy from language */}
              {!currentTranslation.body_html && copySourceLanguages.length > 0 && (
                <div className="mb-4 p-3 bg-info-soft border border-info-line rounded-lg">
                  <p className="text-sm text-info-text mb-2">{t('email.noTranslationYet')}</p>
                  <div className="flex flex-wrap gap-2">
                    {copySourceLanguages.map(lang => (
                      <button
                        key={lang.code}
                        onClick={() => handleCopyFromLanguage(lang.code)}
                        className="inline-flex items-center gap-1.5 px-3 py-1 text-sm bg-panel border border-info-line rounded-md hover:bg-info-soft text-info-text"
                      >
                        <Copy className="w-3.5 h-3.5" />
                        {t('email.copyFrom')} <lang.Flag/> {lang.name}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div className="space-y-4">
                <div>
                  <label className="block text-sm font-medium text-body mb-1">
                    {t('email.templateName')}
                  </label>
                  <Input
                    type="text"
                    value={TEMPLATE_DISPLAY_NAMES[selectedTemplateKey] || selectedTemplateKey}
                    disabled
                    className="bg-inset"
                  />
                </div>

                <div>
                  <label className="block text-sm font-medium text-body mb-1">
                    {t('email.subjectLine')} ({SUPPORTED_LANGUAGES.find(l => l.code === editingLang)?.name || editingLang})
                  </label>
                  <Input
                    type="text"
                    value={currentTranslation.subject || ''}
                    onChange={(e) => handleTranslationChange('subject', e.target.value)}
                    placeholder={t('email.subjectPlaceholder', 'Email subject')}
                  />
                </div>

                <div>
                  <label className="block text-sm font-medium text-body mb-1">
                    {t('email.emailBody')} ({SUPPORTED_LANGUAGES.find(l => l.code === editingLang)?.name || editingLang})
                  </label>
                  <EmailTemplateEditor
                    content={currentTranslation.body_html || ''}
                    onChange={(value) => handleTranslationChange('body_html', value)}
                    variables={editedTemplate.variables || []}
                  />
                </div>
              </div>
            </Card>
          </div>
        </div>
      )}

      {(activeTab === 'smtp' || activeTab === 'templates') && (
        <SettingsSaveBar
          isDirty={isDirty}
          isSaving={saveConfigMutation.isPending || saveEmailColorsMutation.isPending || saveTemplateMutation.isPending || incoming.saving || customerMailbox.saving}
          onSave={() => {
            if (activeTab === 'smtp') {
              if (smtpDirty) handleSaveSmtp();
              if (colorsDirty) handleSaveEmailColors();
              if (incoming.dirty) void incoming.save();
              if (customerMailbox.dirty) void customerMailbox.save();
            } else {
              handleSaveTemplate();
            }
          }}
          onDiscard={discardActive}
        />
      )}

      {/* Email Preview Modal */}
      <EmailPreviewModal
        isOpen={previewModal.isOpen}
        onClose={previewModal.close}
        subject={previewData.subject}
        htmlContent={previewData.htmlContent}
        textContent={previewData.textContent}
      />
    </div>
  );
};
