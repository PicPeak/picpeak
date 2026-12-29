import React, { createContext, useContext, useMemo, useState, useCallback, useEffect } from 'react';
import type { ReactNode } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  featureFlagsService, type FeatureFlags, type FeatureFlagsResponse, type FeatureKey,
} from '../services/featureFlags.service';
import { api } from '../config/api';

export type { FeatureKey, FeatureFlags };

// Spec defaults — used as a non-blocking fallback while the network
// request is in flight, and as the source of truth for any flag the
// server doesn't return (e.g. a brand-new flag added in a release that
// hasn't run its migration yet on this instance).
export const DEFAULT_FLAGS: FeatureFlags = {
  albumProducts: false,
  albumDrafts: false,
  printSales: false,
  printLabApi: false,
  galleries: true,
  // F.3 — these three are placeholders. The UI cards are locked
  // (lockedReason: NOT_YET_AVAILABLE) because the underlying flows
  // aren't implemented yet. Default FALSE so the toggle isn't
  // confusingly "on but locked".
  reminderEmails: false,
  calendar: false,
  calendarBooking: false,
  quotes: false,
  bills: false,
  messaging: false,
  // Incoming mail (migration 128) — IMAP intake. Standalone, default off.
  incomingMail: false,
  analytics: true,
  userManagement: true,
  // Top-level Clients section (#354 follow-up). Migration 097 mirrors
  // the install's current customerPortal value so admins who already
  // had the portal enabled keep seeing the section after upgrade.
  clients: false,
  // Customer portal (#354). Defaults OFF on a fresh install — picpeak
  // ships as a focused gallery delivery tool, recurring-customer
  // logins are opt-in. Migration 095 flips this to TRUE on existing
  // installs (events>0).
  customerPortal: false,
  // CRM developer tools sub-tab. Strictly opt-in.
  crmDevelopment: false,
  // Tax / Steuer report sub-tab. Independent toggle; forced off when
  // `bills` is off (no invoices → nothing to report).
  taxReport: false,
  financialStatistics: false,
  // Hours logging master (migration 129). Off by default — admin
  // enables in Settings → Features once they're ready to surface the
  // per-customer Hours card.
  hoursLogging: false,
  // Contracts (migration 130). Off by default — admin enables in
  // Settings → Features once they've reviewed the seeded block
  // library with their lawyer.
  contracts: false,
  // Accounting (migration 122). Top-level MASTER for the Accounting
  // section (separate from CRM). Sub-features below require it.
  accounting: false,
  // Incoming invoices (migration 124) — external supplier-invoice capture +
  // re-bill. Accounting sub-feature; requires `accounting`.
  incomingInvoices: false,
  // Expenses (migration 127) — internal expenses (mileage / per-diem / cash).
  // Separate Accounting sub-feature; requires `accounting`.
  expenses: false,
  // Projects (migration 120). Admin-only grouping layer above events +
  // the Project Overview cockpit. Off by default — admin opts in under
  // Settings → Features once they want the CRM → Overview area.
  projects: false,
  // WhatsApp Business API delivery channel (migration 136, #640D).
  whatsapp: false,
  // Live Slideshow ("Diashow") — opt-in; gates all slideshow admin UI.
  slideshow: false,
  // PicTransfer — opt-in; gates the Transfers sidebar entry, the
  // /admin/transfers area and the public recipient/upload pages.
  transfers: false,
  // Workflow / automation engine — opt-in; gates the Workflows admin area
  // and the engine runtime (triggers/actions/gates).
  workflows: false,
  // Image usage licences (issue #2349) — strictly opt-in (default off).
  licences: false,
  // #1074 — off by default is the whole "zero behaviour change" guarantee.
  faces: false,
  // Automatic scene tags (issue 1733). Off by default.
  autoTagging: false,
  // Newsletter campaigns (migration 199, #1264). Off by default — an
  // install that never turns this on never gains a nav entry or a way to
  // mass-mail its customers.
  newsletters: false,
  // Customer documents (migration 225, #1444). Off by default.
  documents: false,
  // Customer gifts (migration 343). Off by default.
  customerGifts: false,
  // Backup restore test - verify + restore drill after every backup and
  // weekly. Off by default.
  backupRestoreTest: false,
  // Website embed (migration 363, issue 1112) - opt-in; the backend 404s
  // every embed link while it is off.
  embed: false,
  // Photo editor (migration 380). Off by default.
  photoEditor: false,
  // Website builder (migration 379, issue 2618) - opt-in.
  websiteBuilder: false,
  // Folders apart from filter categories (migration 395, issue 2742). On by default.
  separateFolders: true,
  // Several categories per photo (migration 396, issue 2742). On by default.
  multiCategory: true,
};

export const FEATURE_FLAGS_QUERY_KEY = ['feature-flags'] as const;

interface FeatureFlagsContextValue {
  // Live (saved) flags from the server. Never undefined — falls back to
  // DEFAULT_FLAGS while loading so consumers don't have to handle the
  // loading state for nav rendering.
  flags: FeatureFlags;
  // Staged (unsaved) flags. Same shape; equals `flags` when nothing is
  // pending.
  staged: FeatureFlags;
  isLoading: boolean;
  isSaving: boolean;
  isDirty: boolean;
  // Stage a single change locally. Enforces dependency rules
  // (quotes→bills, calendar→calendarBooking, galleries always true).
  setFlag: (key: FeatureKey, value: boolean) => void;
  // PUT all staged changes to the server.
  save: () => Promise<void>;
  // Revert staged → server-current.
  reset: () => void;
  // Features this build does not offer (beta-only on a stable build). They
  // read off; their cards and settings are not shown.
  unavailable: FeatureKey[];
  // Whether the build's features are known yet. Until then (or when both
  // reads failed) isAvailable answers false: nothing beta-only is offered
  // on a guess.
  availabilityKnown: boolean;
  isAvailable: (key: FeatureKey) => boolean;
}

const FeatureFlagsContext = createContext<FeatureFlagsContextValue | undefined>(undefined);

function applyDependencyRules(flags: FeatureFlags): FeatureFlags {
  const out = { ...flags };
  out.galleries = true;                            // foundation — always on
  if (out.quotes === false) out.bills = false;     // bills depend on quotes
  if (out.calendar === false) out.calendarBooking = false;  // booking depends on calendar
  if (out.quotes === false) out.calendarBooking = false;    // accepting a request drafts a quote (#2440)
  if (out.separateFolders === false) out.multiCategory = false; // several categories build on folders apart (issue 2742)
  // Invoices (Bills) force-enable the Accounting master — invoice VAT config +
  // hourly rate live under Settings → Accounting. Before the accounting→children
  // rule so sub-features keep their own state.
  if (out.bills === true) out.accounting = true;
  // Accounting sub-features require the Accounting master. Tax export is
  // independent of Bills now — it relocated permanently into Accounting.
  if (out.accounting === false) {
    out.taxReport = false;
    out.financialStatistics = false;
    out.incomingInvoices = false;
    out.expenses = false;
  }
  // Clients parent flag is DERIVED from its children. Admins don't
  // toggle it directly — enabling any CRM-area sub-feature
  // (Accounts today; future Calendar / Quotes / Bills / Messaging)
  // lights up the Clients sidebar section automatically, and
  // disabling all of them hides it again.
  out.clients = Boolean(
    out.customerPortal
    || out.crmDevelopment
    || out.quotes
    || out.bills
    || out.hoursLogging
    || out.contracts
    // Migration 137 — admin calendar lights up the Clients section.
    || out.calendar
    // NOTE: taxReport is intentionally NOT here anymore — the Tax export
    // moved permanently into the Accounting section (its own master).
    // future siblings: || out.messaging
    // #1264 — newsletters is a Clients child; without it here the staged
    // sidebar preview disagrees with the server until Save.
    || out.newsletters
    || out.customerGifts
  );
  return out;
}

const NO_FEATURES: FeatureKey[] = [];

// The flags without the availability list, which is not a flag.
function flagsOf(response: FeatureFlagsResponse): FeatureFlags {
  const { unavailable: _unavailable, ...flags } = response;
  return flags as FeatureFlags;
}

// What a save sends: the flags this build offers.
function withoutUnavailable(flags: FeatureFlags, unavailable: FeatureKey[]): Partial<FeatureFlags> {
  const out: Partial<FeatureFlags> = { ...flags };
  for (const key of unavailable) delete out[key];
  return out;
}

function flagsEqual(a: FeatureFlags, b: FeatureFlags): boolean {
  return (Object.keys(a) as FeatureKey[]).every((k) => a[k] === b[k]);
}

interface ProviderProps {
  children: ReactNode;
}

export const FeatureFlagsProvider: React.FC<ProviderProps> = ({ children }) => {
  const queryClient = useQueryClient();
  const { data: serverResponse, isLoading } = useQuery<FeatureFlagsResponse>({
    queryKey: FEATURE_FLAGS_QUERY_KEY,
    queryFn: () => featureFlagsService.get(),
    staleTime: 60_000,
  });
  const serverFlags = useMemo(() => (serverResponse ? flagsOf(serverResponse) : undefined), [serverResponse]);
  // The build's features from the admin session, which every admin can read
  // (the flags above need settings.view or settings.features).
  const { data: sessionUnavailable } = useQuery<FeatureKey[] | null>({
    queryKey: ['admin-build-features'],
    queryFn: async () => {
      const { data } = await api.get<{ unavailableFeatures?: FeatureKey[] }>('/auth/session');
      return Array.isArray(data?.unavailableFeatures) ? data.unavailableFeatures : null;
    },
    staleTime: Infinity,
  });
  const knownLists = [sessionUnavailable, serverResponse?.unavailable].filter((list): list is FeatureKey[] => Array.isArray(list));
  const availabilityKnown = knownLists.length > 0;
  const unavailable = useMemo(
    () => (knownLists.length ? [...new Set(knownLists.flat())] : NO_FEATURES),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sessionUnavailable, serverResponse?.unavailable],
  );

  // Source-of-truth = server response; fall back to defaults during load.
  const flags = useMemo(() => serverFlags ?? DEFAULT_FLAGS, [serverFlags]);

  // Staged copy — what the Features tab is currently showing pre-save.
  const [staged, setStaged] = useState<FeatureFlags>(flags);

  // Re-sync staged whenever the server response arrives or refreshes,
  // unless the user has unsaved changes (which we'd silently overwrite
  // otherwise).
  useEffect(() => {
    setStaged((current) => {
      if (flagsEqual(current, flags)) return current;
      // If staged matches the OLD server state (no pending edits), accept
      // the new server state. Otherwise keep user's edits.
      // Detection: if every key is either equal to flags or differs only
      // because the user edited, we can't distinguish — so be conservative
      // and only auto-sync when the user hasn't touched anything.
      // Simplification: only replace staged on first load (when staged
      // still equals DEFAULT_FLAGS shape from the initial useState call).
      return current;
    });
  }, [flags]);

  // First-load wiring: when serverFlags arrives, seed `staged` once.
  useEffect(() => {
    if (serverFlags) {
      setStaged((current) => (flagsEqual(current, DEFAULT_FLAGS) ? serverFlags : current));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [Boolean(serverFlags)]);

  const isDirty = useMemo(() => !flagsEqual(staged, flags), [staged, flags]);

  const setFlag = useCallback((key: FeatureKey, value: boolean) => {
    if (key === 'galleries') return; // locked
    setStaged((prev) => {
      const next = { ...prev, [key]: value };
      // Reverse the bills→accounting force-enable. applyDependencyRules is a
      // pure invariant over one state — it can't tell "Accounting is on
      // because the admin wants it" from "…because Invoices forced it on", so
      // turning Invoices off used to leave the Accounting master (and its
      // sidebar entry) silently on and freshly unlocked (QA S9). The
      // reversal has to live here, at the toggle, where the transition is
      // known; the admin sees the switch flip in the same staged state and
      // can turn Accounting back on before saving if they want it standalone.
      if (key === 'bills' && !value && prev.bills) next.accounting = false;
      return applyDependencyRules(next);
    });
  }, []);

  const reset = useCallback(() => {
    setStaged(flags);
  }, [flags]);

  const mutation = useMutation({
    mutationFn: (next: FeatureFlags) => featureFlagsService.update(withoutUnavailable(next, unavailable)),
    onSuccess: (saved) => {
      queryClient.setQueryData(FEATURE_FLAGS_QUERY_KEY, saved);
      setStaged(flagsOf(saved));
      // Also invalidate so any other consumer (e.g. AdminSidebar that
      // reads via the context) re-renders against fresh data.
      queryClient.invalidateQueries({ queryKey: FEATURE_FLAGS_QUERY_KEY });
    },
  });

  const save = useCallback(async () => {
    if (!isDirty) return;
    await mutation.mutateAsync(staged);
  }, [isDirty, mutation, staged]);

  const isAvailable = useCallback(
    (key: FeatureKey) => availabilityKnown && !unavailable.includes(key),
    [availabilityKnown, unavailable],
  );

  const value = useMemo<FeatureFlagsContextValue>(
    () => ({
      flags,
      staged,
      isLoading,
      isSaving: mutation.isPending,
      isDirty,
      setFlag,
      save,
      reset,
      unavailable,
      availabilityKnown,
      isAvailable,
    }),
    [flags, staged, isLoading, mutation.isPending, isDirty, setFlag, save, reset, unavailable, availabilityKnown, isAvailable],
  );

  return <FeatureFlagsContext.Provider value={value}>{children}</FeatureFlagsContext.Provider>;
};

export function useFeatureFlags(): FeatureFlagsContextValue {
  const ctx = useContext(FeatureFlagsContext);
  if (!ctx) {
    throw new Error('useFeatureFlags must be used inside a FeatureFlagsProvider');
  }
  return ctx;
}

// Convenience hook for "is this feature enabled right now?" — returns
// the SAVED value, not the staged one (sidebar visibility shouldn't
// flip the moment someone toggles something on the Features page).
export function useFeatureEnabled(key: FeatureKey): boolean {
  const { flags } = useFeatureFlags();
  return flags[key];
}
