import React, { useState } from 'react';
import { Navigate, useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Key, Mail, Lock, Eye, EyeOff, AlertCircle, ArrowLeft, ArrowRight, Copy, Check, ExternalLink, Bug, Lightbulb, Star, Coffee } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { toast } from 'react-toastify';
import { useTranslation } from 'react-i18next';

import { LanguageSelector } from '../components/common/LanguageSelector';
import { Button, Input, Card, Loading } from '../components/common';
import { useAdminAuth } from '../contexts';
import { setupService } from '../services/setup.service';
import { settingsService } from '../services/settings.service';
import { featureFlagsService, type FeatureFlags, type FeatureKey } from '../services/featureFlags.service';
import { FEATURE_FLAGS_QUERY_KEY } from '../contexts/FeatureFlagsContext';
import { productUsageService } from '../services/productUsage.service';
import { ProductUsageConsentDialog } from '../features/settings/components/ProductUsageConsentDialog';
import { PicpeakRestoreCard } from '../components/admin/PicpeakBackupCard';
import { SetupConfigStep } from '../components/admin/SetupConfigStep';
import { SetupEventTypesStep } from '../components/admin/SetupEventTypesStep';
import { UsageReportingPoints } from '../components/admin/UsageReportingPitch';
import { resolveLoginLogoClasses } from '../utils/loginLogoSize';
import type { AdminUser } from '../types';

// Where the first-run setup is documented, for the case where the server logs
// have already rotated away and the admin can no longer grep the token out.
const SETUP_DOCS_URL =
  'https://github.com/PicPeak/picpeak/blob/main/README.md#first-run--create-your-admin-account';

// Final "own your data" thank-you step (#732). Link cards shown once, on
// first-run only, before entering the app. Every link is optional and opens
// in a new tab; nothing here makes an external call.
const COMMUNITY_LINKS: {
  key: string;
  href: string;
  icon: LucideIcon;
}[] = [
  { key: 'bug', href: 'https://github.com/PicPeak/picpeak/issues/new?template=bug_report.md', icon: Bug },
  { key: 'feature', href: 'https://github.com/PicPeak/picpeak/issues/new?template=feature_request.md', icon: Lightbulb },
  { key: 'star', href: 'https://github.com/PicPeak/picpeak', icon: Star },
  { key: 'support', href: 'https://www.buymeacoffee.com/theluap', icon: Coffee },
];

// "How will you use PicPeak?" — the opt-in feature groups shown after the admin
// account is created. galleries/analytics/userManagement are always on and not
// listed. Labels/descriptions reuse the existing Settings→Features i18n keys
// (`settings.features.<key>.title/description`) so translations stay in sync.
// Server-side applyDependencyRules resolves dependencies (e.g. Invoices pulls in
// Accounting) when we PUT the selection, so we only send the raw ticks.
const USAGE_GROUPS: { id: string; titleKey: string; features: FeatureKey[] }[] = [
  { id: 'crm', titleKey: 'setup.usageGroupCrm', features: ['quotes', 'contracts', 'bills', 'hoursLogging', 'customerPortal', 'calendar'] },
  { id: 'accounting', titleKey: 'setup.usageGroupAccounting', features: ['taxReport', 'incomingInvoices', 'expenses', 'financialStatistics'] },
  { id: 'automation', titleKey: 'setup.usageGroupAutomation', features: ['reminderEmails', 'slideshow', 'workflows', 'whatsapp', 'incomingMail'] },
  // The public website (issue 2618): a global feature, off unless chosen.
  { id: 'website', titleKey: 'setup.usageGroupWebsite', features: ['websiteBuilder'] },
];
const ALL_USAGE_FEATURES: FeatureKey[] = USAGE_GROUPS.flatMap((g) => g.features);

// First-run screen. Reached on a fresh instance where no admin account exists
// yet — creates the first (super_admin) account from the browser using the
// one-time setup token printed to the server logs. Once an admin exists the
// endpoints self-close and this page redirects to the login.
//
// Split into two steps so the token-recovery guidance gets the space it needs:
//   1. paste the one-time setup token (with the `docker compose logs` recovery
//      command shown prominently right under the field)
//   2. choose the admin email + password
export const SetupPage: React.FC = () => {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { login } = useAdminAuth();
  const queryClient = useQueryClient();

  const { data: status, isLoading: statusLoading, isError: statusError } = useQuery({
    queryKey: ['setup-status'],
    queryFn: setupService.getSetupStatus,
    retry: false,
    staleTime: Infinity,
  });

  const [step, setStep] = useState<'token' | 'account' | 'usage' | 'eventTypes' | 'restore' | 'config' | 'usageReporting' | 'community'>('token');
  const [form, setForm] = useState({ token: '', email: '', password: '', confirm: '' });
  const [showPassword, setShowPassword] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isVerifyingToken, setIsVerifyingToken] = useState(false);
  const [copied, setCopied] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [selectedFeatures, setSelectedFeatures] = useState<Set<FeatureKey>>(new Set());
  const [isSavingFeatures, setIsSavingFeatures] = useState(false);
  const [showUsageConsent, setShowUsageConsent] = useState(false);
  const [isEnablingUsageReporting, setIsEnablingUsageReporting] = useState(false);
  // Features this build does not offer (beta-only on a stable build) are not
  // offered here either. Read once the admin exists (the endpoint needs them).
  // Nothing is offered until the answer is in (a stable build never flashes
  // them), and nothing if it failed: assuming everything is available would
  // offer a feature the server then refuses, losing the whole selection.
  const {
    data: flagsResponse, isSuccess: flagsKnown, isError: flagsFailed, refetch: refetchFlags, isFetching: flagsFetching,
  } = useQuery({
    queryKey: FEATURE_FLAGS_QUERY_KEY,
    queryFn: () => featureFlagsService.get(),
    enabled: step === 'usage',
    retry: false,
  });
  const unavailableFeatures = flagsResponse?.unavailable ?? [];
  const usageGroups = !flagsKnown ? [] : USAGE_GROUPS
    .map((group) => ({ ...group, features: group.features.filter((key) => !unavailableFeatures.includes(key)) }))
    .filter((group) => group.features.length > 0);
  const { data: usageStatus, isError: usageStatusError } = useQuery({
    queryKey: ['productUsage'],
    queryFn: productUsageService.status,
    enabled: step === 'usageReporting',
    retry: false,
  });

  if (statusLoading) {
    return <Loading fullScreen />;
  }
  // Setup already done, OR the status couldn't be read (e.g. a transient 500) →
  // go to login rather than flashing the create-admin form on a configured
  // instance. Only render the wizard when we know an admin is genuinely missing.
  if (statusError || !status?.needsAdmin) {
    return <Navigate to="/admin/login" replace />;
  }

  const setField = (field: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) => {
    setForm((prev) => ({ ...prev, [field]: e.target.value }));
    if (errors[field]) setErrors((prev) => ({ ...prev, [field]: '' }));
  };

  const recoveryCommand = 'docker compose exec backend cat /app/data/SETUP_TOKEN';

  const copyRecoveryCommand = async () => {
    try {
      await navigator.clipboard.writeText(recoveryCommand);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard unavailable (e.g. non-secure context) — the command is still
      // visible for the user to copy by hand, so fail quietly.
    }
  };

  const validateToken = (): boolean => {
    const next: Record<string, string> = {};
    if (!form.token.trim()) next.token = t('setup.tokenRequired');
    setErrors(next);
    return Object.keys(next).length === 0;
  };

  const validateAccount = (): boolean => {
    const next: Record<string, string> = {};
    if (!form.email) next.email = t('setup.emailRequired');
    else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.email)) next.email = t('setup.invalidEmail');
    if (!form.password) next.password = t('setup.passwordRequired');
    // Mirror the server's rule (validatePassword): >=8 chars with upper, lower
    // and a digit — so the user isn't bounced by the server after a green client.
    else if (!/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d).{8,}$/.test(form.password)) next.password = t('setup.passwordRequirements');
    if (form.confirm !== form.password) next.confirm = t('setup.passwordMismatch');
    setErrors(next);
    return Object.keys(next).length === 0;
  };

  const handleTokenContinue = async (e: React.FormEvent) => {
    e.preventDefault();
    toast.dismiss();
    if (!validateToken()) return;
    // Verify the token server-side before advancing — a wrong token is caught
    // here at "Continue" rather than after the user has filled in the account
    // step. The token is checked, not consumed; createInitialAdmin still burns
    // it atomically on final submit.
    setIsVerifyingToken(true);
    setErrors({});
    try {
      await setupService.verifyToken(form.token.trim());
      setStep('account');
    } catch (error: any) {
      const httpStatus = error.response?.status;
      if (httpStatus === 429) {
        toast.error(t('setup.tooManyAttempts'));
      } else if (httpStatus === 409) {
        // Someone else finished setup first — send to login.
        navigate('/admin/login', { replace: true });
      } else {
        setErrors({ token: t('setup.invalidToken') });
      }
    } finally {
      setIsVerifyingToken(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    toast.dismiss();
    if (!validateAccount()) return;

    setIsSubmitting(true);
    setErrors({});
    try {
      const { user } = await setupService.createInitialAdmin({
        token: form.token.trim(),
        email: form.email.trim(),
        password: form.password,
      });
      // Cookie is set by the backend; register the session and enter the app.
      const adminUser: AdminUser = {
        id: user.id,
        username: user.username,
        email: user.email,
        mustChangePassword: false,
        role: { name: user.role.name, displayName: user.role.displayName ?? user.role.name },
      };
      login(adminUser);
      // Persist the origin the admin is standing on as the public site URL
      // (#705). Doing it HERE, not in the optional config step, means an
      // install that skips the rest of the wizard still has a usable origin
      // for background jobs (reminder emails, QR codes) that have no request
      // to derive one from. Best-effort: never block entering the app, and
      // never overwrite a value the environment already pins.
      try {
        const existing = await settingsService.getSettingsByType('general');
        if (!existing?.general_site_url_env_pinned && !existing?.general_site_url) {
          await settingsService.updateSettings({
            general_site_url: window.location.origin.replace(/\/+$/, ''),
          });
        }
      } catch { /* the config step offers the field again */ }
      toast.success(t('setup.success'));
      // Admin now exists and we're logged in (cookie set) — advance to the
      // opt-in "How will you use PicPeak?" step rather than jumping straight to
      // the dashboard. Authenticated calls (feature flags) work from here.
      setStep('usage');
    } catch (error: any) {
      const httpStatus = error.response?.status;
      const data = error.response?.data;
      // Map the server's field back to a translated message instead of
      // rendering its raw English error verbatim.
      const fieldKey: Record<string, string> = {
        token: 'setup.invalidToken',
        email: 'setup.invalidEmail',
        password: 'setup.passwordRequirements',
      };
      // A rejected token belongs to step 1 — send the user back there to fix it
      // rather than showing the error on a field the account step doesn't render.
      const bounceToTokenStep = (field: string) => {
        if (field === 'token') setStep('token');
      };
      if (httpStatus === 429) {
        toast.error(t('setup.tooManyAttempts'));
      } else if (httpStatus === 409) {
        // Someone else finished setup first — send to login.
        navigate('/admin/login', { replace: true });
      } else if (data?.field && fieldKey[data.field]) {
        setErrors({ [data.field]: t(fieldKey[data.field]) });
        bounceToTokenStep(data.field);
      } else if (Array.isArray(data?.errors) && data.errors.length) {
        const p = data.errors[0]?.path || data.errors[0]?.param;
        if (p && fieldKey[p]) {
          setErrors({ [p]: t(fieldKey[p]) });
          bounceToTokenStep(p);
        } else {
          setErrors({ form: t('setup.genericError') });
        }
      } else {
        setErrors({ form: t('setup.genericError') });
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const toggleFeature = (key: FeatureKey) => {
    setSelectedFeatures((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  // Persist the feature selection, then enter the app. Saving is best-effort —
  // if it fails the admin can still flip features later in Settings, so we don't
  // trap them on the setup screen.
  const finishSetup = async () => {
    setIsSavingFeatures(true);
    try {
      // Without the availability nothing was offered, so there is nothing to save.
      if (flagsKnown) {
        const flags: Partial<FeatureFlags> = {};
        for (const key of ALL_USAGE_FEATURES) {
          if (!unavailableFeatures.includes(key)) flags[key] = selectedFeatures.has(key);
        }
        // The app's FeatureFlagsProvider reads this cache entry: hand it what
        // was saved, or it shows the pre-setup flags until they go stale.
        queryClient.setQueryData(FEATURE_FLAGS_QUERY_KEY, await featureFlagsService.update(flags));
      }
    } catch {
      toast.warn(t('setup.featuresSaveFailed'));
    } finally {
      setIsSavingFeatures(false);
      // Event types come next (#800) — the wizard is the one window in which
      // the seeded defaults can be freely renamed or deleted, because nothing
      // (events, quotes, reminder mails) references them yet.
      setStep('eventTypes');
    }
  };

  // Always visit the config step (#705). It used to be skipped unless a
  // feature the wizard can configure (invoicing, email) was selected, which
  // meant a gallery-only install never saw the two things EVERY install needs:
  // the public address its client links are built from, and the SMTP settings
  // that send them. Both sections are feature-independent; the invoicing block
  // is still conditional inside the step.
  const continueAfterEventTypes = () => {
    setStep('config');
  };

  // Best-effort, same as the feature-flag save above: a collector hiccup on a
  // fresh install must not trap the admin here. They can always opt in later
  // from Settings → Product usage, where the full disclosure lives.
  const enableUsageReporting = async () => {
    setIsEnablingUsageReporting(true);
    try {
      queryClient.setQueryData(['productUsage'], await productUsageService.enable());
      toast.success(t('setup.usageReporting.enabled'));
    } catch {
      toast.warn(t('setup.usageReporting.enableFailed'));
    } finally {
      setIsEnablingUsageReporting(false);
      setStep('community');
    }
  };

  // Declining here still counts as having been asked (#1360): without this,
  // the one-time post-update prompt would immediately re-ask the same admin
  // the same question seconds later on their first dashboard visit.
  const skipUsageReporting = async () => {
    try {
      queryClient.setQueryData(['productUsage'], await productUsageService.promptSeen());
    } catch { /* best-effort — worst case the dashboard asks once more */ }
    setStep('community');
  };

  const stepNumber = step === 'token' ? 1 : step === 'account' ? 2 : 3;

  return (
    <div className="min-h-screen flex items-center justify-center p-4 bg-canvas">
      <div className="w-full max-w-md">
        <div className="flex justify-end mb-3"><LanguageSelector /></div>
        <div className="text-center mb-8">
          {/* On a fresh instance there are no branding settings yet, so use the
              bundled PicPeak logo — the same default the login page falls back
              to — on the cream brand plate. Size matches the login default
              (`medium`) so the two screens read identically. */}
          {(() => {
            const cls = resolveLoginLogoClasses(undefined);
            return (
              <div className={`${cls.frameOuter} mx-auto mb-6 rounded-2xl flex items-center justify-center`} style={{ backgroundColor: '#eee6d2' }}>
                <img src="/picpeak-logo-transparent.png" alt="PicPeak" className={`${cls.frameInner} object-contain`} />
              </div>
            );
          })()}
          <h1 className="text-3xl font-bold text-heading">{t('setup.title')}</h1>
          <p className="mt-2 text-heading opacity-70">
            {step === 'token'
              ? t('setup.tokenStepSubtitle')
              : step === 'account'
                ? t('setup.accountStepSubtitle')
                : step === 'eventTypes'
                  ? t('setup.eventTypes.subtitle')
                  : step === 'restore'
                    ? t('setup.restoreStepSubtitle')
                    : step === 'config'
                      ? t('setup.config.subtitle')
                      : step === 'usageReporting'
                        ? t('setup.usageReporting.subtitle')
                        : step === 'community'
                          ? t('setup.community.subtitle')
                          : t('setup.usageSubtitle')}
          </p>
          {(step === 'token' || step === 'account' || step === 'usage') && (
            <p className="mt-3 text-xs font-medium tracking-wide uppercase text-heading opacity-50">
              {t('setup.stepOf', { current: stepNumber, total: 3 })}
            </p>
          )}
        </div>

        <Card padding="lg">
          {errors.form && (
            <div className="mb-6 bg-danger-soft border border-danger-line rounded-lg p-4 flex items-start gap-3">
              <AlertCircle className="w-5 h-5 text-danger-text flex-shrink-0 mt-0.5" />
              <p className="text-sm text-danger-text">{errors.form}</p>
            </div>
          )}

          {step === 'token' ? (
            <form onSubmit={handleTokenContinue} className="space-y-6">
              <div>
                <label htmlFor="setup-token" className="block text-sm font-medium text-body mb-1">
                  {t('setup.tokenLabel')}
                </label>
                <Input
                  id="setup-token"
                  type="text"
                  value={form.token}
                  onChange={setField('token')}
                  error={errors.token}
                  placeholder={t('setup.tokenPlaceholder')}
                  leftIcon={<Key className="w-5 h-5" />}
                  autoFocus
                />
                <p className="mt-1 text-xs text-muted">{t('setup.tokenHint')}</p>

                {/* Recovery guidance sits directly under the field it explains. */}
                <div className="mt-4 rounded-lg border border-line bg-subtle p-3">
                  <p className="text-xs font-medium text-soft">{t('setup.tokenCommandLabel')}</p>
                  <div className="mt-2 flex items-center gap-2">
                    <code dir="ltr" className="min-w-0 flex-1 whitespace-pre-wrap break-words text-left rounded bg-neutral-900 px-3 py-2 font-mono text-xs text-neutral-100">
                      {recoveryCommand}
                    </code>
                    <button
                      type="button"
                      onClick={copyRecoveryCommand}
                      className="flex-shrink-0 rounded-md border border-line bg-panel p-2 text-muted hover:text-body transition-colors"
                      aria-label={t('setup.copyCommand')}
                      title={t('setup.copyCommand')}
                    >
                      {copied ? <Check className="w-4 h-4 text-success-text" /> : <Copy className="w-4 h-4" />}
                    </button>
                  </div>
                  <a
                    href={SETUP_DOCS_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="mt-2 inline-flex items-center gap-1 text-xs hover:underline text-accent-dark"
                  >
                    {t('setup.tokenRotatedLink')}
                    <ExternalLink className="w-3 h-3" />
                  </a>
                </div>
              </div>

              <Button type="submit" variant="primary" size="lg" isLoading={isVerifyingToken} className="w-full" rightIcon={<ArrowRight className="w-4 h-4" />}>
                {t('setup.continue')}
              </Button>
            </form>
          ) : step === 'account' ? (
            <form onSubmit={handleSubmit} className="space-y-6">
              <div>
                <label htmlFor="setup-email" className="block text-sm font-medium text-body mb-1">
                  {t('setup.emailLabel')}
                </label>
                <Input
                  id="setup-email"
                  type="email"
                  value={form.email}
                  onChange={setField('email')}
                  error={errors.email}
                  placeholder={t('setup.emailPlaceholder')}
                  leftIcon={<Mail className="w-5 h-5" />}
                  autoComplete="email"
                  autoFocus
                />
              </div>

              <div>
                <label htmlFor="setup-password" className="block text-sm font-medium text-body mb-1">
                  {t('setup.passwordLabel')}
                </label>
                <div className="relative">
                  <Input
                    id="setup-password"
                    type={showPassword ? 'text' : 'password'}
                    value={form.password}
                    onChange={setField('password')}
                    error={errors.password}
                    placeholder={t('setup.passwordPlaceholder')}
                    leftIcon={<Lock className="w-5 h-5" />}
                    autoComplete="new-password"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword(!showPassword)}
                    className="absolute right-3 top-3 text-faint hover:text-soft transition-colors"
                    tabIndex={-1}
                  >
                    {showPassword ? <EyeOff className="w-5 h-5" /> : <Eye className="w-5 h-5" />}
                  </button>
                </div>
              </div>

              <div>
                <label htmlFor="setup-confirm" className="block text-sm font-medium text-body mb-1">
                  {t('setup.confirmLabel')}
                </label>
                <Input
                  id="setup-confirm"
                  type={showPassword ? 'text' : 'password'}
                  value={form.confirm}
                  onChange={setField('confirm')}
                  error={errors.confirm}
                  placeholder={t('setup.confirmPlaceholder')}
                  leftIcon={<Lock className="w-5 h-5" />}
                  autoComplete="new-password"
                />
              </div>

              {/* Stacked full-width (not a side-by-side flex row): the primary
                  label + loading spinner exceeded the card width when squeezed
                  next to Back, so the button overflowed the card outline while
                  submitting (#730). Full-width also keeps longer translations
                  (e.g. German) inside the button. Matches every other step. */}
              <div className="space-y-3">
                <Button type="submit" variant="primary" size="lg" isLoading={isSubmitting} className="w-full">
                  {t('setup.submit')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="lg"
                  onClick={() => { toast.dismiss(); setErrors({}); setStep('token'); }}
                  disabled={isSubmitting}
                  leftIcon={<ArrowLeft className="w-4 h-4" />}
                  className="w-full"
                >
                  {t('setup.back')}
                </Button>
              </div>
            </form>
          ) : step === 'usage' ? (
            <div className="space-y-6">
              <p className="rounded-lg bg-subtle border border-line px-3 py-2 text-xs text-soft">
                {t('setup.usageAlwaysOn')}
              </p>

              <button
                type="button"
                onClick={() => setStep('restore')}
                className="w-full rounded-lg border border-dashed border-line-strong p-3 text-left hover:bg-hover-soft transition-colors"
              >
                <span className="block text-sm font-medium text-heading">{t('setup.restoreEntry')}</span>
                <span className="block text-xs text-muted">{t('setup.restoreEntryHint')}</span>
              </button>

              {flagsFailed && (
                <div role="alert" className="flex items-center justify-between gap-3 rounded-lg border border-line bg-subtle px-3 py-2 text-xs text-body">
                  <span>{t('setup.featuresLoadFailed')}</span>
                  <button
                    type="button"
                    onClick={() => { void refetchFlags(); }}
                    disabled={flagsFetching}
                    className="shrink-0 rounded-md border border-line-strong px-2 py-1 font-medium text-heading hover:bg-hover-soft disabled:opacity-50"
                  >
                    {t('common.retry')}
                  </button>
                </div>
              )}

              {usageGroups.map((group) => (
                <div key={group.id}>
                  <h3 className="text-sm font-semibold text-heading mb-2">{t(group.titleKey)}</h3>
                  <div className="space-y-2">
                    {group.features.map((key) => (
                      <label
                        key={key}
                        className="flex items-start gap-3 rounded-lg border border-line p-3 cursor-pointer hover:bg-hover-soft transition-colors"
                      >
                        <input
                          type="checkbox"
                          className="mt-0.5 h-4 w-4 rounded border-line-strong"
                          checked={selectedFeatures.has(key)}
                          onChange={() => toggleFeature(key)}
                        />
                        <span className="min-w-0">
                          <span className="block text-sm font-medium text-heading">
                            {t(`settings.features.${key}.title`)}
                          </span>
                          <span className="block text-xs text-muted">
                            {t(`settings.features.${key}.description`)}
                          </span>
                        </span>
                      </label>
                    ))}
                  </div>
                </div>
              ))}

              {selectedFeatures.has('bills') && !selectedFeatures.has('taxReport') && (
                <p className="text-xs text-muted">{t('setup.usageDepsNote')}</p>
              )}

              <Button
                type="button"
                variant="primary"
                size="lg"
                isLoading={isSavingFeatures}
                className="w-full"
                onClick={finishSetup}
              >
                {selectedFeatures.size > 0 ? t('setup.finish') : t('setup.usageSkip')}
              </Button>
            </div>
          ) : step === 'restore' ? (
            <div className="space-y-6">
              <p className="text-sm text-soft">{t('setup.restoreIntro')}</p>
              <PicpeakRestoreCard />
              <Button
                type="button"
                variant="outline"
                size="lg"
                onClick={() => setStep('usage')}
                leftIcon={<ArrowLeft className="w-4 h-4" />}
              >
                {t('setup.back')}
              </Button>
            </div>
          ) : step === 'eventTypes' ? (
            <SetupEventTypesStep onDone={continueAfterEventTypes} />
          ) : step === 'config' ? (
            <SetupConfigStep
              selectedFeatures={selectedFeatures}
              onDone={() => setStep('usageReporting')}
            />
          ) : step === 'usageReporting' ? (
            <div className="space-y-6">
              <p className="text-sm text-body">{t('setup.usageReporting.intro')}</p>

              <UsageReportingPoints />

              {(usageStatusError || usageStatus?.collector_error) && (
                <p role="alert" className="text-sm text-body">{t('setup.usageReporting.enableFailed')}</p>
              )}

              <div className="space-y-3">
                <Button
                  type="button"
                  variant="primary"
                  size="lg"
                  className="w-full"
                  isLoading={isEnablingUsageReporting}
                  disabled={!usageStatus?.collector_url}
                  onClick={() => setShowUsageConsent(true)}
                >
                  {t('productUsage.review')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="lg"
                  className="w-full"
                  disabled={isEnablingUsageReporting}
                  onClick={skipUsageReporting}
                >
                  {t('setup.usageReporting.skip')}
                </Button>
              </div>
              {showUsageConsent && usageStatus?.collector_url && (
                <ProductUsageConsentDialog
                  collector={usageStatus.collector_url}
                  busy={isEnablingUsageReporting}
                  close={() => setShowUsageConsent(false)}
                  enable={enableUsageReporting}
                />
              )}
            </div>
          ) : (
            <div className="space-y-6">
              <p className="text-sm text-body">{t('setup.community.mission')}</p>

              <div className="space-y-3">
                {COMMUNITY_LINKS.map(({ key, href, icon: Icon }) => (
                  <a
                    key={key}
                    href={href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex items-start gap-3 rounded-lg border border-line p-3 hover:bg-hover-soft transition-colors"
                  >
                    <Icon className="w-5 h-5 flex-shrink-0 mt-0.5 text-accent-dark" />
                    <span className="min-w-0">
                      <span className="block text-sm font-medium text-heading">
                        {t(`setup.community.${key}Title`)}
                      </span>
                      <span className="block text-xs text-muted">
                        {t(`setup.community.${key}Desc`)}
                      </span>
                    </span>
                    <ExternalLink className="w-4 h-4 flex-shrink-0 text-faint self-center" aria-hidden="true" />
                  </a>
                ))}
              </div>

              <Button
                type="button"
                variant="primary"
                size="lg"
                className="w-full"
                onClick={async () => {
                  // One-way marker: re-locks the seeded system event types
                  // (#800). Best-effort — a failure must not trap the user on
                  // the thank-you screen, and the flag re-arms nothing risky
                  // (the delete window also requires zero usage server-side).
                  try { await setupService.completeSetup(); } catch { /* best-effort */ }
                  navigate('/admin/dashboard', { replace: true });
                }}
                rightIcon={<ArrowRight className="w-4 h-4" />}
              >
                {t('setup.community.finish')}
              </Button>
            </div>
          )}
        </Card>
      </div>
    </div>
  );
};

SetupPage.displayName = 'SetupPage';
