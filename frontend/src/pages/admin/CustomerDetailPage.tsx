/**
 * Admin → Customer detail / edit (#354).
 *
 * Mounted at /admin/customers/:id. Editable view of every field on the
 * customer_accounts table — name, salutation, address, billing, notes —
 * so an admin can keep the record current for future quotes/invoicing
 * features. Also lists the events the customer is currently assigned to
 * (linked to the event detail page; assignments themselves are managed
 * from the event form, not here).
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { toast } from 'react-toastify';
import {
  Mail, MapPin, Phone, Building2, Trash2,
  CheckCircle2, X, FileText, Calendar, KeyRound, ToggleLeft, Settings as SettingsIcon, Megaphone, MailX,
} from 'lucide-react';

import { Badge, Button, Card, CountrySelect, ErrorState, Input, Loading, Switch, useConfirm } from '../../components/common';
import { FeatureStatusBadge } from '../../features/featureStatus';
import { SUPPORTED_LANGUAGES } from '../../components/common/LanguageSelector';
import { DecimalInput } from '../../components/common/DecimalInput';
import { AssignedEventsDialog } from '../../components/admin/AssignedEventsDialog';
import { CustomerGroupsCard } from '../../components/admin/CustomerGroupsCard';
import { CustomerGiftsCard } from '../../components/admin/CustomerGiftsCard';
import { CustomerContactsCard } from '../../components/admin/CustomerContactsCard';
import { CustomerWhatsAppConsentCard } from '../../components/admin/CustomerWhatsAppConsentCard';
import { usePermissions } from '../../contexts/PermissionsContext';
import {
  customerAdminService,
  type CustomerAccountDetail,
} from '../../services/customerAdmin.service';
import { businessProfileService } from '../../services/businessProfile.service';
import { useUkBusiness } from '../../hooks/useUkBusiness';
import { CustomerCrmPanels } from '../../components/admin/CustomerCrmPanels';
import { HoursSection } from '../../components/admin/HoursSection';
import { CustomerDocumentsCard } from '../../components/admin/CustomerDocumentsCard';
import { CustomerActivityCard } from '../../components/admin/CustomerActivityCard';
import { PermissionGate } from '../../components/admin/PermissionGate';
import { SettingsSaveBar } from '../../components/admin/SettingsSaveBar';
import { useLeaveGuard } from '../../contexts/UnsavedChangesContext';
import { formatMoneyMinor } from '../../utils/money';
import { useLocalizedDate } from '../../hooks/useLocalizedDate';
import { useMutationWithToast, useModal } from '../../hooks';
import { useFeatureFlags } from '../../contexts/FeatureFlagsContext';
import { CustomerBriefCard } from '../../features/briefs/CustomerBriefCard';

type EditableFields =
  | 'email' | 'salutation' | 'firstName' | 'lastName' | 'displayName'
  | 'phone' | 'companyName' | 'billingEmail' | 'vatId' | 'customerKind'
  | 'addressLine1' | 'addressLine2' | 'postalCode' | 'city' | 'state'
  | 'countryCode' | 'countryName' | 'preferredLanguage' | 'notes'
  | 'featureCalendar' | 'featureQuotes' | 'featureBills' | 'featureHoursLogging' | 'featureContracts'
  | 'featureDocuments'
  | 'hourlyRateMinor' | 'dayRateMinor' | 'billingCadence' | 'billingCycleDay' | 'skontoDisabled' | 'rebillAttachProof'
  | 'marketingOptOut' | 'noAdminEmails' | 'whatsappOptIn';

// `fmtDate` (from useLocalizedDate, below) is the single canonical date
// formatter. It honors the admin's `general_date_format` setting AND
// the active i18next locale. Per memory:
//   `feedback_respect_general_format_settings.md` — every displayed
//   date must route through useLocalizedDate(). Previously this file
//   had a local `formatDate(iso)` using date-fns 'PP' that ignored
//   both settings and locale — two rows on the same customer page
//   were rendering dates in two different formats.

/**
 * The editable slice of a customer record, as the form holds it. Used to
 * hydrate the form, as the saved state the save bar compares against, and
 * for Discard.
 */
const toForm = (customer: CustomerAccountDetail): Partial<Pick<CustomerAccountDetail, EditableFields>> => ({
  email: customer.email,
  salutation: customer.salutation,
  firstName: customer.firstName,
  lastName: customer.lastName,
  displayName: customer.displayName,
  phone: customer.phone,
  companyName: customer.companyName,
  billingEmail: customer.billingEmail,
  vatId: customer.vatId,
  customerKind: customer.customerKind ?? null,
  addressLine1: customer.addressLine1,
  addressLine2: customer.addressLine2,
  postalCode: customer.postalCode,
  city: customer.city,
  state: customer.state,
  countryCode: customer.countryCode,
  countryName: customer.countryName,
  preferredLanguage: customer.preferredLanguage,
  notes: customer.notes,
  featureCalendar: customer.featureCalendar ?? false,
  featureQuotes:   customer.featureQuotes   ?? false,
  featureBills:    customer.featureBills    ?? false,
  featureHoursLogging: customer.featureHoursLogging ?? false,
  // Contracts is opt-OUT (default on) — preserve the tab for customers
  // saved before the per-customer override existed.
  featureContracts: customer.featureContracts ?? true,
  featureDocuments: customer.featureDocuments ?? true,
  hourlyRateMinor: customer.hourlyRateMinor ?? null,
  dayRateMinor: customer.dayRateMinor ?? null,
  billingCadence: customer.billingCadence ?? 'per_event',
  billingCycleDay: customer.billingCycleDay ?? 1,
  skontoDisabled: customer.skontoDisabled ?? false,
  // Tri-state (null = inherit global). Kept as-is so the select can show
  // "Inherit" distinctly from an explicit on/off (#866).
  rebillAttachProof: customer.rebillAttachProof ?? null,
  // Newsletter consent (#1264). Opt-OUT, so the default is false.
  marketingOptOut: customer.marketingOptOut ?? false,
  noAdminEmails: customer.noAdminEmails ?? false,
  // WhatsApp consent (migration 394). Opt-IN, so the default is false.
  whatsappOptIn: customer.whatsappOptIn ?? false,
});

/**
 * Inputs write '' where the record has null, and selects write strings
 * where it has numbers; neither is an edit.
 */
const sameFieldValue = (a: unknown, b: unknown) => {
  const norm = (v: unknown) => (v === null || v === undefined || v === '' ? '' : String(v));
  return norm(a) === norm(b);
};

export const CustomerDetailPage: React.FC = () => {
  const { t } = useTranslation();
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const customerId = Number(id);
  // Master "Hours logging" flag (Settings → Features). When off, the
  // per-customer toggle in the features card is hidden and the
  // HoursSection card never renders, regardless of customer state.
  const { flags } = useFeatureFlags();
  const { hasPermission } = usePermissions();
  // The routes refuse without these; the controls stay visible but can't
  // be clicked, instead of answering with a 403 toast.
  const canEdit = hasPermission('customers.edit');
  const canChangeStatus = hasPermission('customers.delete');

  const { data: customer, isLoading, error, isRefetching, refetch } = useQuery({
    queryKey: ['admin-customer', customerId],
    queryFn: () => customerAdminService.get(customerId),
    enabled: Number.isFinite(customerId) && customerId > 0,
  });

  // Open monthly draft preview (migration 128). Powers the
  // "Pending in this month's bill" list shown between the cadence
  // controls and the Trigger button. null until the first invoice
  // line is appended; refetched on every trigger / invoice mutation.
  const { format: fmtDate, formatExpiry: fmtExpiry } = useLocalizedDate();
  const { data: monthlyDraftRes } = useQuery({
    queryKey: ['admin-customer-monthly-draft', customerId],
    queryFn: () => customerAdminService.getMonthlyDraft(customerId),
    enabled: Number.isFinite(customerId) && customerId > 0
      && (customer?.billingCadence === 'monthly' || customer?.billingCadence === 'manual'),
  });
  // One open draft per currency and VAT rate (migration 375); an older
  // backend answers with `draft` only.
  const monthlyDrafts = (monthlyDraftRes?.drafts
    ?? (monthlyDraftRes?.draft ? [monthlyDraftRes.draft] : []))
    .filter((d) => d.lineItems.length > 0);

  // Business-profile default locale powers the "Preferred language"
  // dropdown's helper hint — admins see which language a brand-new
  // customer would inherit and decide whether to override it.
  const { data: profileSnapshot } = useQuery({
    queryKey: ['business-profile-snapshot'],
    queryFn: () => businessProfileService.get(),
    staleTime: 5 * 60 * 1000,
  });
  const profileDefaultLocale = profileSnapshot?.profile?.defaultLocale || 'en';
  // #3 — the hourly-rate hint used to hardcode "CHF" in its example.
  // Pull the configured default currency so installs running EUR /
  // USD / GBP get a meaningful example instead of one referencing a
  // currency they don't use.
  const profileDefaultCurrency = profileSnapshot?.profile?.defaultCurrency || 'CHF';
  // UK consumer law and the B2B late-payment notice turn on whether the
  // customer is a business (issue 2439); other businesses never use it.
  const ukBusiness = useUkBusiness();
  const LOCALE_LABELS: Record<string, string> = {
    en: 'English', de: 'Deutsch', fr: 'Français',
    nl: 'Nederlands', pt: 'Português', ru: 'Русский', pl: 'Polski',
  };

  const [form, setForm] = useState<Partial<Pick<CustomerAccountDetail, EditableFields>>>({});
  const confirm = useConfirm();
  // Drives the "Manage galleries" modal launched from the Assigned
  // events card. We hold open-state here (rather than inside the
  // dialog) so the parent decides when to mount/unmount and the
  // dialog can hard-reset its internal state per open.
  const assignedDialog = useModal();

  // The form follows the record per field (UX.md › Settings vs actions): a
  // refetch brings in changes made elsewhere, and a field the admin has
  // edited keeps the edit. Without it such a change would read as an unsaved
  // edit here, and the next save would undo it. Another customer starts over.
  const baseRef = useRef<{ id: number; form: ReturnType<typeof toForm> } | null>(null);
  useEffect(() => {
    if (!customer) return;
    const server = toForm(customer);
    const prev = baseRef.current?.id === customer.id ? baseRef.current.form : null;
    baseRef.current = { id: customer.id, form: server };
    setForm((current) => {
      if (!prev) return server;
      const edited = (Object.keys(server) as EditableFields[])
        .filter((k) => !sameFieldValue(current[k], prev[k]));
      return { ...server, ...Object.fromEntries(edited.map((k) => [k, current[k]])) };
    });
  }, [customer]);

  // The saved state follows the record: a save writes the response into
  // the query cache and the form, so the bar settles back to clean.
  const saved = useMemo(() => (customer ? toForm(customer) : null), [customer]);
  const editedFields = saved && Object.keys(form).length > 0
    ? (Object.keys(saved) as EditableFields[]).filter((k) => !sameFieldValue(form[k], saved[k]))
    : [];
  const isDirty = editedFields.length > 0;
  const discardEdits = () => { if (customer) setForm(toForm(customer)); };
  const { isAnyDirty, unguarded } = useLeaveGuard();
  // Deactivate and erase leave the page on success, taking unsaved edits
  // with them; their confirm says so instead of a second leave prompt.
  // isAnyDirty, not isDirty: the brief card holds a draft of its own.
  const withDiscardNote = (message: string) => (isAnyDirty
    ? `${message} ${t('customers.detail.unsavedDiscarded', 'Your unsaved changes on this page will be discarded.')}`
    : message);

  // The confirm already said unsaved edits go; don't ask again. Not when the
  // admin has moved on meanwhile: the next page may hold edits of its own.
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const leaveForList = () => {
    if (mountedRef.current) unguarded(() => navigate('/admin/clients/accounts'));
  };

  const toggleFeature = (key: 'featureCalendar' | 'featureQuotes' | 'featureBills' | 'featureHoursLogging' | 'featureContracts' | 'featureDocuments') => {
    setForm((prev) => ({ ...prev, [key]: !prev[key] }) as any);
  };

  const setField = (key: EditableFields) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) =>
    setForm((prev) => ({ ...prev, [key]: e.target.value }));

  const saveMutation = useMutation({
    // Only what changed: a full form would write back values that moved in
    // the meantime, such as a newsletter opt-out the customer just made.
    mutationFn: (sent: typeof form) => customerAdminService.update(customerId, sent),
    onSuccess: (updated, sent) => {
      // The save response carries no groups; keep the loaded ones, or the
      // groups card would read empty and save that.
      queryClient.setQueryData<CustomerAccountDetail>(['admin-customer', updated.id], (old) => (
        { ...updated, groups: updated.groups ?? old?.groups }));
      if (baseRef.current?.id === updated.id) {
        // The server normalises some fields (email lowercased, country code
        // uppercased): take its value, except where the admin typed on
        // while the save was running.
        const server = toForm(updated);
        const base = baseRef.current.form;
        baseRef.current = { id: updated.id, form: server };
        setForm((current) => {
          const typedOn = (Object.keys(server) as EditableFields[])
            .filter((k) => !sameFieldValue(current[k], k in sent ? sent[k] : base[k]));
          return { ...server, ...Object.fromEntries(typedOn.map((k) => [k, current[k]])) };
        });
      }
      queryClient.invalidateQueries({ queryKey: ['admin-customers'] });
      toast.success(t('customers.detail.saved', 'Customer saved'));
    },
    onError: (e: any) => {
      // Surface field-level validation errors so admin can see WHICH
      // field failed instead of a generic "Validation failed" toast.
      // The backend returns details: [{ field, message }] via the
      // ValidationError class in routeHelpers.js.
      const details = e?.response?.data?.details;
      let msg: string;
      if (e?.response?.status === 409) {
        msg = t('customers.detail.emailConflict', 'That email is already in use by another customer.');
      } else if (Array.isArray(details) && details.length > 0) {
        msg = `${e.response.data.error || 'Validation failed'}: ${details.map((d: any) => `${d.field} (${d.message})`).join(', ')}`;
      } else {
        msg = e?.response?.data?.error || t('customers.detail.saveError', 'Could not save changes.');
      }
      toast.error(msg);
    },
  });

  /**
   * Trigger a password-reset email. Reused permission `customers.create`
   * server-side because issuing a reset is the same authority level as
   * issuing an invitation (both put a credential in the customer's mailbox).
   * Confirm dialog ahead of the click is surfaced via the same modal
   * pattern as deactivate.
   */
  const passwordResetMutation = useMutationWithToast({
    mutationFn: () => customerAdminService.sendPasswordReset(customerId),
    successMessage: t('customers.detail.passwordReset.success', 'Password reset email sent'),
    errorMessage: () => t('customers.detail.passwordReset.error', 'Could not send password reset'),
  });

  // Promote a passive customer to active by firing the standard
  // portal-invitation email. On success we invalidate the customer
  // query so the badge + the "Has portal access" copy update once
  // the customer actually claims the invite (next reload).
  const sendInviteMutation = useMutation({
    mutationFn: () => customerAdminService.sendInvite(customerId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['admin-customer', customerId] });
      toast.success(t('customers.passive.sendInviteToast', 'Portal invitation sent.'));
    },
    onError: (err: any) => {
      if (err?.response?.data?.code === 'CUSTOMER_ALREADY_ACTIVE') {
        toast.error(t('customers.passive.alreadyActive',
          'Customer already has portal access — no invitation needed.'));
      } else {
        toast.error(err?.response?.data?.error || err?.message || t('common.error', 'Something went wrong.'));
      }
    },
  });

  // Admin override — issue the customer's running monthly draft NOW
  // instead of waiting for the cadence-day scheduler tick. Used when
  // the customer asks for an out-of-cycle bill or a project wraps
  // before the configured day. Surfaces backend errors verbatim so
  // admin sees "No pending monthly bill" / "Draft is empty" when the
  // queue isn't ready.
  const triggerMonthlyBillMutation = useMutationWithToast({
    mutationFn: () => customerAdminService.triggerMonthlyBill(customerId),
    invalidateKeys: [
      ['admin-customer', customerId],
      ['admin-customer-hour-entries', customerId],
      // Clear the draft preview so the list collapses to empty
      // immediately after the trigger ships — a new draft is minted
      // on the next createInvoice / hour-entry append.
      ['admin-customer-monthly-draft', customerId],
    ],
    successMessage: (result) =>
      t('customers.billing.triggered',
        'Monthly bill issued: {{number}}',
        { number: result.invoices?.length
          ? result.invoices.map((i) => i.invoiceNumber).join(', ')
          : result.invoiceNumber }),
    errorMessage: t('customers.billing.triggerError', 'Could not trigger the monthly bill.'),
  });

  const deactivateMutation = useMutation({
    mutationFn: () => customerAdminService.deactivate(customerId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['admin-customer', customerId] });
      queryClient.invalidateQueries({ queryKey: ['admin-customers'] });
      toast.success(t('customers.deactivate.success', 'Customer deactivated'));
      leaveForList();
    },
    onError: () => toast.error(t('customers.deactivate.error', 'Could not deactivate customer')),
  });

  /** Re-enable login for a deactivated customer. */
  const reactivateMutation = useMutationWithToast({
    mutationFn: () => customerAdminService.reactivate(customerId),
    invalidateKeys: [['admin-customer', customerId], ['admin-customers']],
    successMessage: t('customers.reactivate.success', 'Customer reactivated'),
    errorMessage: () => t('customers.reactivate.error', 'Could not reactivate customer'),
  });

  /**
   * Anonymize-in-place erasure. Two-step UX: requires the customer to be
   * deactivated first, then a separate confirm modal. Hard delete is
   * deliberately NOT exposed — see service notes for why.
   */
  const eraseMutation = useMutation({
    mutationFn: () => customerAdminService.erase(customerId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['admin-customer', customerId] });
      queryClient.invalidateQueries({ queryKey: ['admin-customers'] });
      toast.success(t('customers.erase.success', 'Customer erased'));
      leaveForList();
    },
    onError: () => toast.error(t('customers.erase.error', 'Could not erase customer')),
  });

  if (isLoading) {
    return <div className="flex justify-center py-16"><Loading /></div>;
  }
  if (error || !customer) {
    return (
      <ErrorState
        title={t('customers.detail.loadError', 'Could not load customer')}
        onRetry={() => refetch()}
        retrying={isRefetching}
      />
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-2xl font-bold text-heading truncate">
            {customer.displayName || customer.email}
          </h1>
          <p className="text-sm text-muted truncate">{customer.email}</p>
        </div>
        <div className="flex flex-col items-end gap-1">
          {customer.isActive ? (
            <Badge tone="success" icon={<CheckCircle2 />}>
              {t('customers.status.active', 'Active')}
            </Badge>
          ) : (
            <Badge tone="danger" icon={<X />}>
              {t('customers.status.inactive', 'Deactivated')}
            </Badge>
          )}
          {customer.isPassive ? (
            <Badge
              title={t(
                'customers.passive.detailHint',
                'This customer has no portal access (admin-only record). Click "Send portal invitation" below to email them a sign-up link.',
              ) as string}
            >
              {t('customers.passive.badge', 'Passive — admin only')}
            </Badge>
          ) : (
            <span className="text-[11px] text-muted">
              {t('customers.passive.activeLabel', 'Has portal access')}
            </span>
          )}
          {/* No administrative emails (migration 300): visible without opening the switch. */}
          {customer.noAdminEmails && (
            <Badge tone="warning" icon={<MailX />}>
              {t('customers.field.noAdminEmails', 'No administrative emails')}
            </Badge>
          )}
        </div>
      </div>

      {/* Account section */}
      <Card padding="lg">
        <h2 className="text-lg font-semibold text-heading mb-4 flex items-center gap-2">
          <Mail className="w-5 h-5" /> {t('customers.detail.accountSection', 'Account')}
        </h2>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <label className="block text-sm font-medium text-heading mb-1">{t('customers.detail.email', 'Email')}</label>
            <Input type="email" value={form.email || ''} onChange={setField('email')} />
          </div>
          <div>
            <label className="block text-sm font-medium text-heading mb-1">{t('customers.detail.preferredLanguage', 'Preferred language')}</label>
            <select
              value={form.preferredLanguage || profileDefaultLocale}
              onChange={setField('preferredLanguage')}
              className="input"
            >
              {/* Drive the option list from SUPPORTED_LANGUAGES so adding a
                  locale (#510 added es; fr was already missing here) only
                  needs to touch LanguageSelector. */}
              {SUPPORTED_LANGUAGES.map((lang) => (
                <option key={lang.code} value={lang.code}>{lang.name}</option>
              ))}
            </select>
            <p className="text-xs text-muted mt-1">
              {t('customers.detail.preferredLanguageHint',
                'Drives portal UI, quote/invoice PDFs, and billing emails (reminders/dunning). New customers default to the business-profile language ({{lang}}); override here per customer.',
                { lang: LOCALE_LABELS[profileDefaultLocale] || profileDefaultLocale.toUpperCase() })}
            </p>
          </div>
        </div>
      </Card>

      {/* Personal section */}
      <Card padding="lg">
        <h2 className="text-lg font-semibold text-heading mb-4">
          {t('customers.detail.personalSection', 'Personal information')}
        </h2>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div>
            <label className="block text-sm font-medium text-heading mb-1">{t('customers.detail.salutation', 'Salutation')}</label>
            {/* Salutation values are stored verbatim in the DB ("Herr",
                "Frau", "Mx", "Dr") — those are the canonical token values
                across locales. Display labels are translated; the value
                attribute stays in the German form so existing rows
                remain valid regardless of which locale the admin is
                viewing the dropdown in. */}
            <select
              value={form.salutation || ''}
              onChange={setField('salutation')}
              className="input"
            >
              <option value="">{t('customer.profile.salutation.none', '— Not specified —')}</option>
              <option value="Herr">{t('customer.profile.salutation.herr', 'Mr.')}</option>
              <option value="Frau">{t('customer.profile.salutation.frau', 'Ms.')}</option>
              <option value="Mx">{t('customer.profile.salutation.mx', 'Mx')}</option>
              <option value="Dr">{t('customer.profile.salutation.dr', 'Dr.')}</option>
            </select>
          </div>
          <div>
            <label className="block text-sm font-medium text-heading mb-1">{t('customers.detail.firstName', 'First name')}</label>
            <Input value={form.firstName || ''} onChange={setField('firstName')} />
          </div>
          <div>
            <label className="block text-sm font-medium text-heading mb-1">{t('customers.detail.lastName', 'Last name')}</label>
            <Input value={form.lastName || ''} onChange={setField('lastName')} />
          </div>
          <div>
            <label className="block text-sm font-medium text-heading mb-1">{t('customers.detail.displayName', 'Display name')}</label>
            <Input value={form.displayName || ''} onChange={setField('displayName')} />
          </div>
          <div>
            <label className="block text-sm font-medium text-heading mb-1 flex items-center gap-1">
              <Phone className="w-4 h-4" /> {t('customers.detail.phone', 'Phone')}
            </label>
            <Input value={form.phone || ''} onChange={setField('phone')} />
          </div>
          <div>
            <label className="block text-sm font-medium text-heading mb-1 flex items-center gap-1">
              <Building2 className="w-4 h-4" /> {t('customers.detail.company', 'Company')}
            </label>
            <Input value={form.companyName || ''} onChange={setField('companyName')} />
          </div>
        </div>
      </Card>

      {/* Section order rationale (follow-up reorder request): the
          customer detail page now flows from "who they are" (Personal)
          → "what we know about them" (Notes) → "what they've worked
          with us on" (Events) → "how to bill them" (Billing) → "what
          they can do in the portal" (Features) → "destructive admin
          actions" (Actions). Notes + Events promoted out from below
          billing/features because they're the surfaces admins glance
          at most when opening a customer record. */}

      {/* Notes (admin-only) */}
      <Card padding="lg">
        <h2 className="text-lg font-semibold text-heading mb-4 flex items-center gap-2">
          <FileText className="w-5 h-5" /> {t('customers.detail.notesSection', 'Internal notes')}
        </h2>
        <p className="text-xs text-muted mb-3">
          {t('customers.detail.notesHint', 'Visible only to admins. Never shown to the customer.')}
        </p>
        <textarea
          value={form.notes || ''}
          onChange={setField('notes') as any}
          rows={4}
          className="input w-full"
        />
      </Card>

      {/* The brief of a job without a project (issue 2678), behind the
          projects flag like the project cockpit. */}
      {flags.projects && (
        <CustomerBriefCard customerId={customer.id} canEdit={hasPermission('customers.edit')} />
      )}

      {/* Groups (#1443) */}
      <CustomerGroupsCard
        customerId={customerId}
        groups={customer.groups}
        canManage={hasPermission('customers.groups.manage')}
      />

      {/* Further logins of this customer (migration 346) */}
      <CustomerContactsCard
        customerId={customerId}
        isPassive={!!customer.isPassive}
        portalEnabled={!!flags.customerPortal}
        canCreate={hasPermission('customers.create')}
        canEdit={hasPermission('customers.edit')}
        canDelete={hasPermission('customers.delete')}
      />

      {/* Assigned events */}
      <Card padding="lg">
        <div className="flex items-center justify-between gap-4 mb-4 flex-wrap">
          <h2 className="text-lg font-semibold text-heading flex items-center gap-2">
            <Calendar className="w-5 h-5" /> {t('customers.detail.eventsSection', 'Assigned galleries')}
          </h2>
          {/* Manage galleries: opens the multi-select dialog that
              replaces the customer's full assignment list. Disabled
              for deactivated customers because their login is off
              anyway — re-enable first if the admin wants to plan
              their access. */}
          <Button
            variant="outline"
            size="sm"
            leftIcon={<SettingsIcon className="w-4 h-4" />}
            onClick={() => assignedDialog.open()}
            disabled={!customer.isActive}
          >
            {t('customers.detail.manageEvents', 'Manage galleries')}
          </Button>
        </div>
        {customer.events.length === 0 ? (
          <p className="text-sm text-muted">
            {t('customers.detail.noEvents', 'Not assigned to any galleries yet. Use "Manage galleries" to add some.')}
          </p>
        ) : (
          <ul className="divide-y divide-line">
            {customer.events.map((ev) => (
              <li key={ev.id} className="py-2 flex items-center justify-between">
                <Link to={`/admin/events/${ev.id}`} className="text-heading hover:underline">
                  {ev.eventName}
                </Link>
                <span className="text-xs text-muted">
                  {ev.eventDate ? fmtDate(ev.eventDate) : ''}
                  {ev.expiresAt ? ` · ${t('customers.detail.expires', 'expires')} ${fmtExpiry(ev.expiresAt)}` : ''}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <AssignedEventsDialog
        customerId={customer.id}
        isOpen={assignedDialog.isOpen}
        initial={customer.events.map((ev) => ({
          id: ev.id,
          eventName: ev.eventName,
          eventDate: ev.eventDate || null,
        }))}
        onClose={() => assignedDialog.close()}
        onSaved={() => {
          // Parent refetch is handled by the dialog's invalidateQueries.
        }}
      />

      {/* Address + billing */}
      <Card padding="lg">
        <h2 className="text-lg font-semibold text-heading mb-4 flex items-center gap-2">
          <MapPin className="w-5 h-5" /> {t('customers.detail.billingSection', 'Address & billing')}
        </h2>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <label className="block text-sm font-medium text-heading mb-1">{t('customers.detail.billingEmail', 'Billing email')}</label>
            <Input type="email" value={form.billingEmail || ''} onChange={setField('billingEmail')} />
          </div>
          <div>
            <label className="block text-sm font-medium text-heading mb-1">{t('customers.detail.vatId', 'VAT / tax ID')}</label>
            <Input value={form.vatId || ''} onChange={setField('vatId')} />
          </div>
          {ukBusiness && (
            <div className="md:col-span-2">
              <label className="block text-sm font-medium text-heading mb-1">{t('customers.detail.customerKind', 'Business or consumer')}</label>
              <select
                value={form.customerKind || ''}
                onChange={(e) => setForm((prev) => ({ ...prev, customerKind: (e.target.value || null) as CustomerAccountDetail['customerKind'] }))}
                className="w-full px-3 py-2 rounded-md border border-line-strong bg-panel text-heading text-sm focus:outline-none focus:ring-2 focus:ring-accent"
              >
                <option value="">
                  {(form.companyName || form.vatId)
                    ? t('customers.detail.customerKindAutoBusiness', 'Automatic (business: has a company name or VAT ID)')
                    : t('customers.detail.customerKindAutoConsumer', 'Automatic (consumer: no company name or VAT ID)')}
                </option>
                <option value="business">{t('customers.detail.customerKindBusiness', 'Business')}</option>
                <option value="consumer">{t('customers.detail.customerKindConsumer', 'Consumer')}</option>
              </select>
              <p className="text-xs text-soft mt-1">
                {t('customers.detail.customerKindHint', 'A consumer\'s contract gets the 14-day cancellation notice; a business\'s invoices can carry the late-payment notice.')}
              </p>
            </div>
          )}
          <div className="md:col-span-2">
            <label className="block text-sm font-medium text-heading mb-1">{t('customers.detail.addressLine1', 'Address line 1')}</label>
            <Input value={form.addressLine1 || ''} onChange={setField('addressLine1')} />
          </div>
          <div className="md:col-span-2">
            <label className="block text-sm font-medium text-heading mb-1">{t('customers.detail.addressLine2', 'Address line 2')}</label>
            <Input value={form.addressLine2 || ''} onChange={setField('addressLine2')} />
          </div>
          <div>
            <label className="block text-sm font-medium text-heading mb-1">{t('customers.detail.postalCode', 'Postal code')}</label>
            <Input value={form.postalCode || ''} onChange={setField('postalCode')} />
          </div>
          <div>
            <label className="block text-sm font-medium text-heading mb-1">{t('customers.detail.city', 'City')}</label>
            <Input value={form.city || ''} onChange={setField('city')} />
          </div>
          <div>
            <label className="block text-sm font-medium text-heading mb-1">{t('customers.detail.state', 'State / region')}</label>
            <Input value={form.state || ''} onChange={setField('state')} />
          </div>
          <div>
            <CountrySelect
              label={t('customers.detail.country', 'Country') as string}
              value={form.countryCode || ''}
              onChange={(code) => setForm((prev) => ({ ...prev, countryCode: code }))}
            />
          </div>
          {/* The free-text "Country (full name)" override (migration 107) was
              removed as redundant — the country picker stores the ISO code and
              the PDF renderer derives the localized full name from it
              (pdfService.countryName). The DB column + the `country_name ||`
              fallback stay, so any legacy override still renders. */}
        </div>
      </Card>

      {/* Quotes + Invoices history (CRM #TBD).
          Each panel renders a compact list scoped to this customer. The
          panels are independently feature-flagged so they vanish for
          installs that haven't turned the master quotes/bills flag on.
          The flag check lives in <CustomerCrmPanels /> so this page
          doesn't need to import useFeatureFlags directly. */}
      <CustomerCrmPanels customerAccountId={customer.id} />

      {/* Customer documents (#1444). Every endpoint behind the card needs
          customers.documents.manage, so the whole card is gated on it; the
          card also keeps its query disabled without it. */}
      {flags.documents && (
        <PermissionGate permission="customers.documents.manage">
          <CustomerDocumentsCard
            customerId={customer.id}
            events={(customer.events || []).map((e) => ({ id: e.id, eventName: e.eventName }))}
          />
        </PermissionGate>
      )}

      {/* Gifts (migration 343). Admin-only, gated on its own view permission. */}
      {flags.customerGifts && (
        <PermissionGate permission="customers.gifts.view">
          <CustomerGiftsCard customerId={customer.id} canManage={hasPermission('customers.gifts.manage')} />
        </PermissionGate>
      )}

      {/* The customer's timeline (#1444): documents, account, groups. */}
      <PermissionGate permission="customers.view">
        <CustomerActivityCard customerId={customer.id} />
      </PermissionGate>

      {/* Per-customer feature flags (#354 follow-up). Sits
          second-to-last by request — admins glance at these least
          often, but they need to live above the destructive
          "Account actions" row so the feature surface and its
          actions read as one unit. */}
      {/* Hide the whole Card when every flag that could surface a
          toggle inside it is OFF — an empty "Customer features" card
          with just a title + hint reads as broken. The Card reappears
          the moment any master flag is re-enabled. */}
      {/* Newsletter consent (migration 199, #1264). Its OWN card, gated
          only by `newsletters`: a consent record is not a per-customer
          feature override, and the features card above hides itself when
          the other CRM flags are off — which would make this unreachable on
          an install that runs newsletters alone. Admin-settable so a
          customer who unsubscribes by phone can be honoured immediately. */}
      {flags.newsletters && (
      <Card padding="lg">
        <h2 className="text-lg font-semibold text-heading mb-4 flex items-center gap-2">
          <Megaphone className="w-5 h-5" />
          {t('customers.detail.marketingSection', 'Newsletter consent')}
        </h2>
        <label className="flex items-start justify-between gap-3 cursor-pointer">
          <span className="text-sm">
            <span className="font-medium text-heading">
              {t('customers.field.marketingOptOut', 'Unsubscribed from newsletters')}
            </span>
            <span className="block text-xs text-muted mt-0.5">
              {t('customers.field.marketingOptOutHelp',
                'When on, this customer is skipped by every newsletter campaign. Emails about their galleries, quotes and invoices are not affected.')}
            </span>
            {form.marketingOptOut && customer?.marketingOptOutAt && (
              <span className="block text-xs text-faint mt-1">
                {t('customers.field.marketingOptOutSince', 'Since {{date}}',
                  { date: fmtDate(customer.marketingOptOutAt) })}
              </span>
            )}
          </span>
          <input
            type="checkbox"
            className="mt-1 h-4 w-4 shrink-0"
            checked={!!form.marketingOptOut}
            onChange={(e) => setForm((prev) => ({
              ...prev, marketingOptOut: e.target.checked,
            } as any))}
          />
        </label>
      </Card>
      )}

      {/* WhatsApp consent (migration 394). Its own card, gated by the
          `whatsapp` flag only, like the newsletter consent above. */}
      {flags.whatsapp && (
        <CustomerWhatsAppConsentCard
          checked={!!form.whatsappOptIn}
          onChange={(next) => setForm((prev) => ({ ...prev, whatsappOptIn: next } as any))}
          since={customer?.whatsappOptInAt}
          phone={form.phone as string | null | undefined}
          formatDate={(value) => fmtDate(value)}
        />
      )}

      {(flags.calendar || flags.quotes || flags.bills || flags.hoursLogging || flags.contracts || flags.documents) && (
      <Card padding="lg">
        <h2 className="text-lg font-semibold text-heading mb-1 flex items-center gap-2">
          <ToggleLeft className="w-5 h-5" />
          {t('customers.detail.featuresSection', 'Customer features')}
        </h2>
        <p className="text-xs text-muted mb-4">
          {t(
            'customers.detail.featuresHint',
            'Per-customer overrides for the customer-surface tabs. The global toggles in Settings → Features are the master switch — when global is OFF nobody sees the tab, regardless of what you set here. Defaults are ON, so flip a switch OFF to hide a tab for this specific customer.'
          )}
        </p>
        <div className="space-y-3">
          {([
            // Each per-customer toggle hides when its master feature
            // flag is OFF — the toggle would do nothing in that state
            // and only confuses the admin. The "feature is disabled
            // globally" signal is conveyed by the row simply not
            // appearing, mirroring the hoursLogging pattern below.
            //
            // `feature` picks the state label from the feature-status
            // registry, the same one Settings → Features shows. The
            // portal calendar tab is its own entry: the admin calendar
            // is built, the customer-facing one is not yet.
            ...(flags.calendar
              ? [{ key: 'featureCalendar' as const, labelKey: 'customer.nav.calendar', fallback: 'Calendar', feature: 'portalCalendar' as const }]
              : []),
            ...(flags.quotes
              ? [{ key: 'featureQuotes' as const,   labelKey: 'customer.nav.quotes',   fallback: 'Quotes',   feature: 'quotes' as const }]
              : []),
            ...(flags.bills
              ? [{ key: 'featureBills' as const,    labelKey: 'customer.nav.bills',    fallback: 'Bills',    feature: 'bills' as const }]
              : []),
            ...(flags.hoursLogging
              ? [{ key: 'featureHoursLogging' as const, labelKey: 'customers.field.featureHoursLogging', fallback: 'Hours logging', feature: 'hoursLogging' as const }]
              : []),
            ...(flags.contracts
              ? [{ key: 'featureContracts' as const, labelKey: 'customer.nav.contracts', fallback: 'Contracts', feature: 'contracts' as const }]
              : []),
            ...(flags.documents
              ? [{ key: 'featureDocuments' as const, labelKey: 'customer.nav.documents', fallback: 'Documents', feature: 'documents' as const }]
              : []),
          ] as const).map(({ key, labelKey, fallback, feature }) => {
            const enabled = !!form[key];
            return (
              <Switch
                key={key}
                checked={enabled}
                onChange={() => toggleFeature(key)}
                label={(
                  <span className="flex items-center gap-2 text-heading">
                    {t(labelKey, fallback)}
                    <FeatureStatusBadge feature={feature} />
                  </span>
                )}
              />
            );
          })}
        </div>

        {/* No administrative emails (migration 300). Documents are still
            issued as usual; only the mail is held back. Customer-document
            mail counts too, hence flags.documents. */}
        {(flags.quotes || flags.bills || flags.contracts || flags.documents) && (
          <div className="mt-4 pt-4 border-t border-line">
            <Switch
              checked={!!form.noAdminEmails}
              onChange={() => setForm((prev) => ({ ...prev, noAdminEmails: !prev.noAdminEmails } as any))}
              label={(
                <span className="text-heading">
                  {t('customers.field.noAdminEmails', 'No administrative emails')}
                </span>
              )}
            />
            <p className="text-xs text-muted mt-1">
              {t('customers.field.noAdminEmailsHint',
                'Quotes, contracts, invoices and reminders are created as usual, but no email about them is sent to this customer. With portal access they see them there; otherwise you hand them over yourself. Held-back emails appear as “Suppressed” in the email log. Gallery emails are not affected. Copies to other recipients of the same document (e.g. an accountant in CC) are held back too. Emails already queued when you turn this on still go out.')}
            </p>
          </div>
        )}

        {/* Default hourly rate (migration 129). Only shown when the
            master `hoursLogging` flag is on AND the per-customer
            toggle is on — admin shouldn't see a rate field for a
            customer who isn't using hours logging. The rate is the
            DEFAULT for new entries; admin can still override on a
            per-entry basis from the standalone Hours logging page. */}
        {/* Quotes price per-hour / per-day lines from these rates too (#1451). */}
        {((flags.hoursLogging && form.featureHoursLogging) || (flags.quotes && form.featureQuotes)) && (
          <div className="mt-4 pt-4 border-t border-line">
            <label className="block text-sm font-medium text-heading mb-1">
              {t('customers.field.hourlyRate', 'Default hourly rate')}
            </label>
            <DecimalInput
              value={form.hourlyRateMinor != null ? form.hourlyRateMinor / 100 : NaN}
              fractionDigits={2}
              onChange={(n) => {
                setForm((prev) => ({
                  ...prev,
                  hourlyRateMinor: Number.isFinite(n) ? Math.max(0, Math.round(n * 100)) : null,
                } as any));
              }}
              placeholder="150.00"
              className="w-40 input"
            />
            <p className="text-xs text-muted mt-1">
              {t('customers.field.hourlyRateHint',
                'Major units (e.g. 150.00 for {{currency}} 150). Leave blank to require a per-entry override on every block.',
                { currency: profileDefaultCurrency })}
            </p>
            {flags.quotes && form.featureQuotes && (
              <div className="mt-3">
                <label className="block text-sm font-medium text-heading mb-1">
                  {t('customers.field.dayRate', 'Default day rate')}
                </label>
                <DecimalInput
                  value={form.dayRateMinor != null ? form.dayRateMinor / 100 : NaN}
                  fractionDigits={2}
                  onChange={(n) => {
                    setForm((prev) => ({
                      ...prev,
                      dayRateMinor: Number.isFinite(n) ? Math.max(0, Math.round(n * 100)) : null,
                    } as any));
                  }}
                  placeholder="1200.00"
                  className="w-40 input"
                />
                <p className="text-xs text-muted mt-1">
                  {t('customers.field.dayRateHint',
                    'Used by per-day quote lines. Major units ({{currency}}). Leave blank to use the default day rate from Settings → Accounting.',
                    { currency: profileDefaultCurrency })}
                </p>
              </div>
            )}
          </div>
        )}

      </Card>
      )}

      {/* Billing cadence (migration 102 + 128). Per-event keeps the
          standard invoice-per-event flow; monthly accumulates all
          invoices issued in a period into one consolidated bill that
          fires on the configured cadence day. Cycle day uses
          positive 1–28 for day-of-month, negative -1..-15 for days
          before month end. Hidden entirely when the bills feature is
          off — admin has nothing to bill, so cadence is moot. */}
      {flags.bills && (
      <Card padding="lg">
        <h2 className="text-lg font-semibold text-heading mb-1 flex items-center gap-2">
          <Calendar className="w-5 h-5" />
          {t('customers.billing.section', 'Billing cadence')}
        </h2>
        <p className="text-xs text-muted mb-4">
          {t('customers.billing.hint',
            'Per-event (default): every invoice is sent on its own schedule. Monthly: all invoices issued in the period accumulate into one bill that fires on the configured day.')}
        </p>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <div>
            <label className="block text-sm font-medium text-heading mb-1">
              {t('customers.billing.cadence', 'Billing cadence')}
            </label>
            <select
              value={form.billingCadence || 'per_event'}
              onChange={(e) => setForm((prev) => ({ ...prev, billingCadence: e.target.value } as any))}
              className="input w-full"
            >
              <option value="per_event">{t('customers.billing.perEvent', 'Per event')}</option>
              <option value="monthly">{t('customers.billing.monthly', 'Monthly')}</option>
              <option value="quarterly">{t('customers.billing.quarterly', 'Quarterly')}</option>
              <option value="manual">{t('customers.billing.manual', 'Manual (trigger only)')}</option>
            </select>
          </div>
          {(form.billingCadence === 'monthly' || form.billingCadence === 'quarterly') && (
            <div>
              <label className="block text-sm font-medium text-heading mb-1">
                {t('customers.billing.cycleDay', 'Cycle day')}
              </label>
              <input
                type="number"
                min={-15}
                max={28}
                value={form.billingCycleDay ?? 1}
                onChange={(e) => setForm((prev) => ({ ...prev, billingCycleDay: Number(e.target.value) } as any))}
                className="input w-full"
              />
              <p className="text-xs text-muted mt-1">
                {t('customers.billing.cycleDayHint',
                  '1..28 = day of month. Use negative -1..-15 for "N days before month end" (so -3 fires on the 28th of a 31-day month).')}
              </p>
            </div>
          )}
        </div>

        {/* Per-customer Skonto opt-out (migration 112). For B2B
            customers who negotiated "no early-payment discount" — set
            once instead of ticking the per-invoice toggle every time. */}
        <label className="mt-4 flex items-start gap-2 text-sm text-heading">
          <input
            type="checkbox"
            checked={!!form.skontoDisabled}
            onChange={(e) => setForm((prev) => ({ ...prev, skontoDisabled: e.target.checked } as any))}
            className="mt-0.5 rounded border-line-strong"
          />
          <span>
            {t('customers.billing.skontoDisabled', 'No Skonto for this customer')}
            <span className="block text-xs text-muted">
              {t('customers.billing.skontoDisabledHint',
                'Disables the early-payment discount on all of this customer’s invoices, regardless of template or global defaults.')}
            </span>
          </span>
        </label>

        {/* Per-customer re-bill proof-attachment override (#866). Tri-state:
            inherit the tenant default, or force on/off for this client. */}
        {flags.incomingInvoices && (
          <div className="mt-4">
            <label className="block text-sm font-medium text-body mb-1">
              {t('customers.billing.rebillAttachProof', 'Attach supplier proof to re-billed invoices')}
            </label>
            <select
              value={form.rebillAttachProof == null ? 'inherit' : (form.rebillAttachProof ? 'on' : 'off')}
              onChange={(e) => {
                const v = e.target.value;
                setForm((prev) => ({ ...prev, rebillAttachProof: v === 'inherit' ? null : v === 'on' } as any));
              }}
              className="w-full max-w-xs rounded-md border border-line-strong bg-panel px-3 py-2 text-sm text-heading"
            >
              <option value="inherit">{t('customers.billing.rebillAttachProofInherit', 'Use tenant default')}</option>
              <option value="on">{t('customers.billing.rebillAttachProofOn', 'Always attach')}</option>
              <option value="off">{t('customers.billing.rebillAttachProofOff', 'Never attach')}</option>
            </select>
            <p className="mt-1 text-xs text-muted">
              {t('customers.billing.rebillAttachProofHint',
                'Overrides the global default for this customer. The Send dialog still lets you pick individual proofs each time an invoice goes out.')}
            </p>
          </div>
        )}

        {/* Preview of the open monthly drafts (migration 128; one per
            currency and VAT rate since 375). Shows
            every line item queued for the customer's current billing
            period so admin sees exactly what "Trigger invoice now"
            would ship. Hidden when no draft exists yet (admin hasn't
            saved anything onto the period). */}
        {(form.billingCadence === 'monthly' || form.billingCadence === 'manual') && monthlyDrafts.map((monthlyDraft) => (
          <div key={monthlyDraft.id} className="mt-4 pt-4 border-t border-line">
            <div className="flex items-center justify-between mb-2">
              <h3 className="text-sm font-semibold text-heading">
                {form.billingCadence === 'manual'
                  ? t('customers.billing.draftPreview.titleManual',
                      'Pending — ships on manual trigger')
                  : t('customers.billing.draftPreview.title',
                      'Pending in this month\'s bill')}
              </h3>
              <span className="text-xs text-muted">
                {monthlyDrafts.length > 1 && (
                  <>
                    {t('customers.billing.draftPreview.key', '{{currency}} · VAT {{rate}} %', {
                      currency: monthlyDraft.currency,
                      rate: Number(monthlyDraft.vatRate ?? 0),
                    })}
                    {' · '}
                  </>
                )}
                {monthlyDraft.periodStart && monthlyDraft.periodEnd
                  ? t('customers.billing.draftPreview.periodRange',
                      '{{number}} · {{from}} – {{to}}',
                      {
                        number: monthlyDraft.invoiceNumber,
                        from: fmtDate(monthlyDraft.periodStart),
                        to: fmtDate(monthlyDraft.periodEnd),
                      })
                  : monthlyDraft.invoiceNumber}
              </span>
            </div>
            <div className="rounded-lg border border-line overflow-hidden">
              <table className="w-full text-sm">
                <thead className="bg-subtle text-body">
                  <tr>
                    <th className="px-3 py-2 text-left w-12">#</th>
                    <th className="px-3 py-2 text-left">
                      {t('crm.lineItems.description', 'Description')}
                    </th>
                    <th className="px-3 py-2 text-right w-20">
                      {t('crm.lineItems.quantity', 'Qty')}
                    </th>
                    <th className="px-3 py-2 text-right w-28">
                      {t('crm.lineItems.unitPrice', 'Unit')}
                    </th>
                    <th className="px-3 py-2 text-right w-28">
                      {t('crm.lineItems.total', 'Total')}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {monthlyDraft.lineItems.map((li) => (
                    <tr key={li.id} className="border-t border-line">
                      <td className="px-3 py-1.5 tabular-nums text-muted">{li.position}</td>
                      <td className="px-3 py-1.5">
                        {li.parentPosition != null && (
                          <span className="text-muted mr-1">↳</span>
                        )}
                        {li.description}
                      </td>
                      <td className="px-3 py-1.5 text-right tabular-nums">{li.quantity}</td>
                      <td className="px-3 py-1.5 text-right tabular-nums">
                        {formatMoneyMinor(Number(li.unitPriceMinor), monthlyDraft.currency)}
                      </td>
                      <td className="px-3 py-1.5 text-right tabular-nums">
                        {formatMoneyMinor(Number(li.lineTotalMinor), monthlyDraft.currency)}
                      </td>
                    </tr>
                  ))}
                </tbody>
                <tfoot className="bg-subtle">
                  {Number(monthlyDraft.shippingAmountMinor || 0) > 0 && (
                    <tr className="border-t border-line">
                      <td colSpan={4} className="px-3 py-1.5 text-right text-body">
                        {t('crm.lineItems.shipping', 'Shipping')}
                      </td>
                      <td className="px-3 py-1.5 text-right tabular-nums">
                        {formatMoneyMinor(Number(monthlyDraft.shippingAmountMinor), monthlyDraft.currency)}
                      </td>
                    </tr>
                  )}
                  <tr className="border-t-2 border-line-strong">
                    <td colSpan={4} className="px-3 py-2 text-right font-medium">
                      {t('crm.lineItems.total', 'Total')}
                    </td>
                    <td className="px-3 py-2 text-right font-semibold tabular-nums">
                      {formatMoneyMinor(Number(monthlyDraft.totalAmountMinor), monthlyDraft.currency)}
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>
          </div>
        ))}

        {/* Manual trigger — issue the running draft NOW. For monthly
            customers this bypasses the cadence-day scheduler tick; for
            manual-cadence customers it's the ONLY way the draft ships
            (the scheduler never auto-flushes a manual draft). Per-event
            has no draft to arm; the equivalent action there is "Bill
            these hours" on the standalone Hours-logging page. */}
        {(form.billingCadence === 'monthly' || form.billingCadence === 'manual') && (
          <div className="mt-4 pt-4 border-t border-line">
            <Button
              variant="outline"
              disabled={triggerMonthlyBillMutation.isPending}
              isLoading={triggerMonthlyBillMutation.isPending}
              onClick={async () => {
                const confirmMsg = form.billingCadence === 'manual'
                  ? t('customers.billing.triggerConfirmManual',
                      'Issue this customer\'s accumulated bill now? The customer receives the email immediately.')
                  : t('customers.billing.triggerConfirm',
                      'Issue this customer\'s monthly bill now? The customer receives the email immediately.');
                const ok = await confirm({
                  message: confirmMsg as string,
                  variant: 'warning',
                  confirmLabel: t('customers.billing.triggerNow', 'Trigger invoice now'),
                });
                if (ok) triggerMonthlyBillMutation.mutate();
              }}
            >
              {t('customers.billing.triggerNow', 'Trigger invoice now')}
            </Button>
            <p className="text-xs text-muted mt-2">
              {form.billingCadence === 'manual'
                ? t('customers.billing.triggerHintManual',
                    'Issues the running draft immediately. Manual-cadence drafts never ship automatically — this is the only way to send them. Refuses when nothing has been queued.')
                : t('customers.billing.triggerHint',
                    'Bypasses the cadence day and issues the running draft immediately. Refuses when nothing has been queued for the current period.')}
            </p>
          </div>
        )}
      </Card>
      )}

      {/* Hours section (migration 129). Only renders when the
          feature_hours_logging toggle above is on. Lives between
          features and account-actions so admins see it right after
          flipping the toggle. */}
      {flags.hoursLogging && form.featureHoursLogging && (
        <HoursSection
          customerId={customerId}
          customerHourlyRateMinor={form.hourlyRateMinor ?? null}
          billingCadence={(form.billingCadence as any) || customer.billingCadence || 'per_event'}
          // compact: history-only + per-event "Bill these hours"
          // button. Logging lives on the standalone
          // /admin/clients/hours surface so admins have ONE place to
          // record new entries; the customer detail page just
          // surfaces what's already on the books.
          compact
        />
      )}

      {/* Account actions: password reset OR portal invitation
          (#354 follow-up + passive-customer flow). Passive customers
          don't have a password to reset — the equivalent action is
          firing the standard portal-invitation email. We show ONE
          card with the right action based on the customer's state. */}
      <Card padding="lg">
        <h2 className="text-lg font-semibold text-heading mb-1 flex items-center gap-2">
          <KeyRound className="w-5 h-5" />
          {t('customers.detail.passwordSection', 'Account actions')}
        </h2>
        {customer.isPassive ? (
          <>
            <p className="text-xs text-muted mb-4">
              {t(
                'customers.passive.detailHint',
                'This customer has no portal access (admin-only record). Click below to email them a portal sign-up link. The customer\'s existing invoices, quotes, and gallery assignments are preserved when they claim the invitation.',
              )}
            </p>
            <Button
              variant="primary"
              leftIcon={<KeyRound className="w-4 h-4" />}
              isLoading={sendInviteMutation.isPending}
              disabled={!customer.isActive || sendInviteMutation.isPending}
              onClick={() => sendInviteMutation.mutate()}
            >
              {t('customers.passive.sendInvite', 'Send portal invitation')}
            </Button>
            {!customer.isActive && (
              <p className="text-xs text-muted mt-2">
                {t('customers.passive.deactivatedHint',
                  'Reactivate the customer before sending the invitation.')}
              </p>
            )}
          </>
        ) : (
          <>
            <p className="text-xs text-muted mb-4">
              {t(
                'customers.detail.passwordHint',
                'Sends a 7-day single-use reset link to the customer\'s email. The customer\'s current password keeps working until they click the link and set a new one.'
              )}
            </p>
            <Button
              variant="outline"
              leftIcon={<KeyRound className="w-4 h-4" />}
              isLoading={passwordResetMutation.isPending}
              disabled={!customer.isActive}
              onClick={() => passwordResetMutation.mutate()}
            >
              {t('customers.detail.passwordReset.button', 'Send password reset email')}
            </Button>
            {!customer.isActive && (
              <p className="text-xs text-muted mt-2">
                {t('customers.detail.passwordReset.inactive', 'Reactivate the customer before sending a reset.')}
              </p>
            )}
          </>
        )}

        {/* Account status. Deactivate / reactivate / erase act at once,
            so they live here rather than next to the save bar's
            Save and Discard. */}
        <div className="mt-6 pt-4 border-t border-line">
          <h3 className="text-sm font-semibold text-heading mb-3">
            {t('customers.detail.statusSection', 'Account status')}
          </h3>
          <div className="flex items-center gap-2 flex-wrap">
            {customer.isActive ? (
              <Button
                variant="outline"
                leftIcon={<Trash2 className="w-4 h-4" />}
                disabled={!canChangeStatus}
                onClick={async () => {
                  const ok = await confirm({
                    title: t('customers.deactivate.title', 'Deactivate customer?'),
                    message: withDiscardNote(t('customers.deactivate.body',
                      'They will no longer be able to log in. You can re-invite them later.')),
                    variant: 'warning',
                    confirmLabel: t('customers.deactivate.button', 'Deactivate'),
                  });
                  if (ok) deactivateMutation.mutate();
                }}
              >
                {t('customers.deactivate.button', 'Deactivate')}
              </Button>
            ) : (
              <>
                <Button
                  variant="outline"
                  leftIcon={<CheckCircle2 className="w-4 h-4" />}
                  isLoading={reactivateMutation.isPending}
                  disabled={!canChangeStatus}
                  onClick={() => reactivateMutation.mutate()}
                >
                  {t('customers.reactivate.button', 'Reactivate')}
                </Button>
                {/* Erase is only offered when the customer is already
                    inactive — forces a deliberate two-step (deactivate
                    → erase) and removes the chance of misclicking through
                    the deactivate button on a live account. */}
                <Button
                  variant="danger"
                  leftIcon={<Trash2 className="w-4 h-4" />}
                  isLoading={eraseMutation.isPending}
                  disabled={!canChangeStatus}
                  onClick={async () => {
                    const ok = await confirm({
                      title: t('customers.erase.title', 'Erase customer data?'),
                      message: withDiscardNote(t('customers.erase.body',
                        'Removes the customer\'s name, email, phone, address, company and credentials. The account row stays so historical gallery-access records and audit logs still reference it. This is irreversible — you cannot restore the data afterwards.')),
                      variant: 'danger',
                      confirmLabel: t('customers.erase.confirm', 'Erase permanently'),
                    });
                    if (ok) eraseMutation.mutate();
                  }}
                >
                  {t('customers.erase.button', 'Erase customer data')}
                </Button>
              </>
            )}
          </div>
        </div>
      </Card>

      <SettingsSaveBar
        isDirty={isDirty}
        isSaving={saveMutation.isPending}
        onSave={() => saveMutation.mutate(Object.fromEntries(editedFields.map((k) => [k, form[k]])))}
        onDiscard={discardEdits}
        canSave={canEdit}
        saveLabel={t('customers.detail.save', 'Save changes')}
      />
    </div>
  );
};

export default CustomerDetailPage;
