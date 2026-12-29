import React from 'react';
import {
  ToggleRight,
  FolderTree,
  Images,
  BellRing,
  MessageSquare,
  Smartphone,
  Mailbox,
  CalendarDays,
  FileSignature,
  ScrollText,
  Receipt,
  BarChart3,
  Users,
  UserCog,
  Briefcase,
  Wrench,
  Calculator,
  Landmark,
  ScanLine,
  Wallet,
  FolderKanban,
  FolderOpen,
  MonitorPlay,
  Send,
  Workflow,
  Megaphone,
  Tags,
  Gift,
  ShieldCheck,
  Code,
  SlidersHorizontal,
  Globe,
  FileCheck,
} from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { SettingsSaveBar } from '../../../components/admin/SettingsSaveBar';
import { Card } from '../../../components/common';
import { api } from '../../../config/api';
import { FeatureCard } from '../components/FeatureCard';
import { SidebarPreview } from '../components/SidebarPreview';
import { useFeatureFlags, type FeatureKey } from '../../../contexts/FeatureFlagsContext';
import { usePermissions } from '../../../contexts/PermissionsContext';
import {
  SETTINGS_TAB_PERMISSIONS,
  settingsTabHref,
  type SettingsTab,
} from '../settingsNav';
import { SectionPageHeader } from '../../../components/admin/SectionPageHeader';

interface SectionProps {
  title: string;
  children: React.ReactNode;
}

const Section: React.FC<SectionProps> = ({ title, children }) => (
  <section className="mt-6 first:mt-0">
    <h3 className="px-1 mb-3 text-[11px] font-semibold uppercase tracking-wider text-muted">
      {title}
    </h3>
    <ul className="space-y-3">{children}</ul>
  </section>
);

export const FeaturesTab: React.FC = () => {
  // The all-in-one image cannot run face recognition (#1074) — see
  // faceSettings.isSingleContainerImage. Read it from the version endpoint the
  // admin UI already calls, so the card can say WHY rather than offering a
  // switch that refuses to stay on.
  const { data: systemVersion } = useQuery({
    queryKey: ['admin-system-version'],
    queryFn: async () => (await api.get('/admin/system/version')).data,
    staleTime: 5 * 60_000,
  });
  const isSingleContainer = systemVersion?.single_container === true;

  const { t } = useTranslation();
  const { staged, flags, setFlag, save, reset, isDirty, isSaving, isAvailable } = useFeatureFlags();
  const { hasPermission, hasAnyPermission } = usePermissions();

  // A "Configure" link is only worth showing if this admin can open what it
  // points at. Enabling a feature and configuring it are different
  // permissions: `users` deliberately does not carry the `settings.view`
  // baseline, so an admin with `settings.features` alone would click through
  // and be snapped silently to an unrelated tab; the Automation pages would
  // greet them with "enable Workflows under Settings > Features" — the thing
  // they just did. No link is better than a link that lies.
  //
  // It also follows the SAVED flag, not the staged one. The destination is
  // gated on what is saved (`settingsTabGatedOff`, and the section hooks read
  // `flags`), so offering the link the moment a toggle flips would land the
  // admin on a tab that snaps straight back out from under them.
  const configurable = (flag: FeatureKey) => flags[flag];
  const settingsTabLink = (flag: FeatureKey, tab: SettingsTab) =>
    (configurable(flag) && hasAnyPermission(SETTINGS_TAB_PERMISSIONS[tab])
      ? settingsTabHref(tab) : undefined);
  // Section pages are gated by their section hook; mirror the permission it
  // filters on rather than restating a set.
  const sectionPageLink = (flag: FeatureKey, permission: string, href: string) =>
    (configurable(flag) && hasPermission(permission) ? href : undefined);

  // One label for every "where do I set this up?" link on the cards below.
  const configureLabel = t('settings.features.configure', 'Configure');

  // Caption for features that have no sidebar entry because they are
  // configured from inside Settings (User management, since the navigation
  // cleanup moved it out of the main menu).
  const settingsOnlyLabel = t(
    'settings.features.sidebarInSettings',
    'No sidebar item — lives in Settings',
  );

  // Localized "no sidebar item" caption used by background-only features.
  const sidebarHiddenLabel = t(
    'settings.features.sidebarHidden',
    'No sidebar item — runs in the background',
  );

  return (
    <div className="space-y-6">
      <SectionPageHeader
        icon={ToggleRight}
        title={t('settings.features.title', 'Features')}
        description={t('settings.features.intro', 'Turn product surfaces on or off. Enabled features appear in the left navigation and become available to your team. Some features are still in beta — turn them on to try them, or off to hide them.')}
        className=""
      />
      <Card padding="md">
        {/* Core */}
        <Section title={t('settings.features.sections.core', 'Core')}>
          <FeatureCard
            icon={Images}
            title={t('settings.features.galleries.title', 'Galleries')}
            description={t(
              'settings.features.galleries.description',
              'The core PicPeak surface. Always available.',
            )}
            feature="galleries"
            sidebarLabel={t('navigation.events')}
            enabled={staged.galleries}
            onToggle={() => { /* locked */ }}
            disabled
            lockedReason={t(
              'settings.features.galleries.locked',
              "Galleries are the foundation of PicPeak and can't be turned off.",
            )}
          />

          <FeatureCard
            icon={MonitorPlay}
            title={t('settings.features.slideshow.title', 'Live Slideshow')}
            description={t(
              'settings.features.slideshow.description',
              'A separate fullscreen "Diashow" link per event for projectors at live events — auto-picks-up new uploads, with per-event-type presets and global watermark defaults under Settings → Slideshow.',
            )}
            feature="slideshow"
            sidebarHidden
            sidebarHiddenLabel={sidebarHiddenLabel}
            enabled={staged.slideshow}
            onToggle={(next) => setFlag('slideshow', next)}
            configureHref={settingsTabLink('slideshow', 'slideshow')}
            configureLabel={configureLabel}
          />

          {/* Website embed (issue 1112): each gallery without a password can
              be shown on another website in an <iframe>, from the gallery's
              Settings → Website embed. */}
          <FeatureCard
            icon={Code}
            title={t('settings.features.embed.title', 'Website embed')}
            description={t(
              'settings.features.embed.description',
              'Show a gallery without a password on your own website as a photo grid in an iframe. Each gallery gets its own embed code under Settings → Website embed, optionally limited to the websites you name.',
            )}
            feature="embed"
            sidebarHidden
            sidebarHiddenLabel={sidebarHiddenLabel}
            enabled={staged.embed}
            onToggle={(next) => setFlag('embed', next)}
          />

          {/* Folders apart from filter categories (issue 2742): the
              Categories tab lists filter categories only; folders are made
              and edited in the Photos tab's folder bar. */}
          <FeatureCard
            icon={FolderTree}
            title={t('settings.features.separateFolders.title', 'Folders separate from categories')}
            description={t(
              'settings.features.separateFolders.description',
              'Folders organise a gallery into a tree guests navigate; categories filter photos across all folders. The Categories tab lists filter categories only, and folders are created, renamed, moved and deleted in the folder bar of the Photos tab. Turn this off to get back the switch that turns a category into a folder.',
            )}
            feature="separateFolders"
            sidebarHidden
            sidebarHiddenLabel={sidebarHiddenLabel}
            enabled={staged.separateFolders}
            onToggle={(next) => setFlag('separateFolders', next)}
          />

          {/* Several categories per photo (issue 2742, step 2). Needs
              folders apart from categories (the dependency rules switch it
              off without them). */}
          <FeatureCard
            icon={Tags}
            title={t('settings.features.multiCategory.title', 'Several categories per photo')}
            description={t(
              'settings.features.multiCategory.description',
              'A photo can be in more than one category, for example Group photos and Party. Guests can pick several category filters and see the photos that are in all of them. Turning this off keeps one category per photo, the first one; the others stay stored.',
            )}
            feature="multiCategory"
            sidebarHidden
            sidebarHiddenLabel={sidebarHiddenLabel}
            enabled={staged.multiCategory}
            onToggle={(next) => setFlag('multiCategory', next)}
            disabled={!staged.separateFolders}
            lockedReason={!staged.separateFolders
              ? t('settings.features.multiCategory.requires', 'Needs Folders separate from categories.')
              : undefined}
          />

          {/* Photo editor: crop, light and colour corrections in
              the admin photo viewer. Non-destructive; guests see the edit. */}
          {/* Beta-only (backend utils/releaseChannel.js): a stable build
              does not offer it, so there is no card to switch. */}
          {isAvailable('photoEditor') && <FeatureCard
            icon={SlidersHorizontal}
            title={t('settings.features.photoEditor.title', 'Photo editor')}
            description={t(
              'settings.features.photoEditor.description',
              'Quick, non-destructive corrections in the photo viewer: crop, straighten, exposure, white balance and colour, filters, with presets and copying settings to other photos. Guests see and download the edited photo; the original stays untouched and can still be downloaded by admins. Turning this off hides the editor and its settings everywhere; saved edits stay applied and guests keep seeing them.',
            )}
            feature="photoEditor"
            sidebarHidden
            sidebarHiddenLabel={sidebarHiddenLabel}
            configureHref={settingsTabLink('photoEditor', 'editor')}
            configureLabel={configureLabel}
            enabled={staged.photoEditor}
            onToggle={(next) => setFlag('photoEditor', next)}
          />}

          {/* Website builder (issue 2618): pages built from blocks replace the
              single-page public site at `/` once something is published. */}
          {isAvailable('websiteBuilder') && <FeatureCard
            icon={Globe}
            title={t('settings.features.websiteBuilder.title', 'Website builder')}
            description={t(
              'settings.features.websiteBuilder.description',
              'Build your public website from blocks: pages, portfolio, pricing, contact form and booking button. Photos only appear from galleries you put on the website. Until you publish, the current public site stays as it is.',
            )}
            feature="websiteBuilder"
            sidebarLabel={t('navigation.website', 'Website')}
            enabled={staged.websiteBuilder}
            onToggle={(next) => setFlag('websiteBuilder', next)}
          />}

          <FeatureCard
            icon={Send}
            title={t('settings.features.transfers.title', 'PicTransfer')}
            description={t(
              'settings.features.transfers.description',
              'Send original files from any event(s) as a secure, token-protected download link, with an optional client-upload code so clients can send you logos and files back. Strictly opt-in.',
            )}
            feature="transfers"
            sidebarLabel={t('settings.features.transfers.sidebar', 'PicTransfer')}
            enabled={staged.transfers}
            onToggle={(next) => setFlag('transfers', next)}
          />

          <FeatureCard icon={Images} title={t('printSales.adminTitle','Print sales')} description={t('printSales.featureDescription','Catalogue-backed photographic prints, invoice payments and manual lab fulfilment. Requires product configuration and billing.')} feature="printSales" sidebarHidden sidebarHiddenLabel={settingsOnlyLabel} enabled={staged.printSales} onToggle={next=>setFlag('printSales',next)} configureHref={settingsTabLink('printSales','printSales')} configureLabel={configureLabel}/>
          <FeatureCard icon={Images} title={t('albumProducts.featureTitle','Product configurator')} description={t('albumProducts.featureDescription','Shared product options for galleries and CRM quotes.')} feature="albumProducts" sidebarHidden sidebarHiddenLabel={settingsOnlyLabel} enabled={staged.albumProducts} onToggle={next=>setFlag('albumProducts',next)} configureHref={settingsTabLink('albumProducts','albumProducts')} configureLabel={configureLabel}/>
          <FeatureCard icon={Images} title={t('albumDrafts.featureTitle','Album drafts')} description={t('albumDrafts.featureDescription','Experimental: generate optional timestamp-first album drafts from gallery metadata without AI.')} feature="albumDrafts" sidebarHidden sidebarHiddenLabel={settingsOnlyLabel} enabled={staged.albumDrafts} onToggle={next=>setFlag('albumDrafts',next)}/>
          <FeatureCard icon={FileCheck} title={t('licences.featureTitle', 'Image usage licences')} description={t('licences.featureDescription', 'Let commercial clients request custom image usage licences from galleries, quote them, freeze terms, and download PDF confirmations.')} feature="licences" sidebarHidden sidebarHiddenLabel={settingsOnlyLabel} enabled={staged.licences} onToggle={(next) => setFlag('licences', next)} configureHref={settingsTabLink('licences', 'licences')} configureLabel={configureLabel} />

          {/* Face recognition (#1074). Requires the optional picpeak-ml
              sidecar container — with the flag on but no sidecar running,
              photos simply stay queued and nothing breaks. Two deliberate
              actions are still needed before any face is processed: this
              toggle, and the per-event switch on each gallery. */}
          <FeatureCard
            icon={Users}
            title={t('settings.features.faces.title', 'People in galleries')}
            description={t(
              'settings.features.faces.description',
              'Group each gallery\u2019s photos by the people in them, so guests can find themselves in two taps and download just their own photos. Runs entirely on your own server in a separate, optional container \u2014 nothing is sent anywhere. Detected faces are personal data, so this stays off until you enable it per gallery too.',
            )}
            feature="faces"
            sidebarHidden
            sidebarHiddenLabel={sidebarHiddenLabel}
            enabled={staged.faces && !isSingleContainer}
            onToggle={(next) => setFlag('faces', next)}
            disabled={isSingleContainer}
            lockedReason={isSingleContainer
              ? t(
                'settings.features.faces.lockedSingleContainer',
                'Not available on the all-in-one image. Face detection needs a separate ML container and competes with image processing for the same CPU and memory, which would slow the whole install down.',
              )
              : undefined}
          />

          {/* Automatic scene tags (issue 1733). Same optional sidecar as
              faces, its own switch; each gallery still has to opt in. */}
          <FeatureCard
            icon={Tags}
            title={t('settings.features.autoTagging.title')}
            description={t('settings.features.autoTagging.description')}
            feature="autoTagging"
            sidebarHidden
            sidebarHiddenLabel={sidebarHiddenLabel}
            enabled={staged.autoTagging && !isSingleContainer}
            onToggle={(next) => setFlag('autoTagging', next)}
            disabled={isSingleContainer}
            lockedReason={isSingleContainer
              ? t('settings.features.autoTagging.lockedSingleContainer')
              : undefined}
          />

          {/* Backup restore test. Background check after every backup plus a
              weekly re-check; results live on Backup → Integrity. */}
          <FeatureCard
            icon={ShieldCheck}
            title={t('settings.features.backupRestoreTest.title', 'Backup restore test')}
            description={t(
              'settings.features.backupRestoreTest.description',
              'Every backup is test-restored into a throwaway database and checked: signature, checksums, file hashes, row counts and migrations. Retained backups are re-checked weekly, and you are emailed when one fails.',
            )}
            feature="backupRestoreTest"
            sidebarHidden
            sidebarHiddenLabel={sidebarHiddenLabel}
            enabled={staged.backupRestoreTest}
            onToggle={(next) => setFlag('backupRestoreTest', next)}
            configureHref={settingsTabLink('backupRestoreTest', 'backup')}
            configureLabel={configureLabel}
          />
        </Section>

        {/* Automation — the visual workflow engine. Master kill-switch for the
            Workflows admin area and the runtime; off by default. */}
        <Section title={t('settings.features.sections.automation', 'Automation')}>
          <FeatureCard
            icon={Workflow}
            title={t('settings.features.workflows.title', 'Workflows')}
            description={t(
              'settings.features.workflows.description',
              'Build visual automations on a canvas — triggers, conditions, branches, loops and admin approval gates. Your reminder ladder and booking steps become editable flows. Strictly opt-in.',
            )}
            feature="workflows"
            sidebarLabel={t('settings.features.workflows.sidebar', 'Workflows')}
            enabled={staged.workflows}
            onToggle={(next) => setFlag('workflows', next)}
            configureHref={sectionPageLink('workflows', 'workflows.view', '/admin/automation/workflows')}
            configureLabel={configureLabel}
          />
        </Section>

        {/* Clients (#354 follow-up). Visual grouping for the CRM-area
            sub-features. The "Clients" sidebar section itself is gated
            by a derived `clients` flag (computed from whether any
            child below is on), so there's no explicit parent toggle —
            admins just enable the specific feature they want and the
            section appears automatically. */}
        <Section title={t('settings.features.sections.clients', 'CRM')}>
          <FeatureCard
            icon={UserCog}
            title={t('settings.features.customerPortal.title', 'Customer Accounts')}
            description={t(
              'settings.features.customerPortal.description',
              'Persistent customer logins. Recurring clients see all their assigned galleries from one place — no per-event passwords. Customers log in at /customer/login and you manage them under Clients → Accounts.',
            )}
            feature="customerPortal"
            // Sidebar hint mirrors the top-level "Clients" entry the
            // admin clicks first, not the deeper "Accounts" sub-nav.
            // Keeps the wording consistent with what's actually visible
            // in the menu bar.
            sidebarLabel={t('navigation.clients', 'CRM')}
            enabled={staged.customerPortal}
            onToggle={(next) => setFlag('customerPortal', next)}
          />
          {/* Customer documents (#1444). Lives inside the customer portal and
              on the customer record, so it has no sidebar entry of its own. */}
          <FeatureCard
            icon={FolderOpen}
            title={t('settings.features.documents.title', 'Customer documents')}
            description={t(
              'settings.features.documents.description',
              'Share documents with a customer in their portal and receive documents from them. Customer uploads stay unavailable until you mark them clean on the customer record. PDF by default; more file types, size and storage limits under Settings → CRM.',
            )}
            feature="documents"
            sidebarHidden
            sidebarHiddenLabel={sidebarHiddenLabel}
            enabled={staged.documents}
            onToggle={(next) => setFlag('documents', next)}
            configureHref={settingsTabLink('documents', 'crm')}
            configureLabel={configureLabel}
          />
          <FeatureCard
            icon={Gift}
            title={t('settings.features.customerGifts.title', 'Customer gifts')}
            description={t(
              'settings.features.customerGifts.description',
              'Suggest gifts at customer milestones, track gift stock and record who received what. Every gift is confirmed by an admin.',
            )}
            feature="customerGifts"
            sidebarLabel={t('settings.features.customerGifts.sidebar', 'Gifts')}
            enabled={staged.customerGifts}
            onToggle={(next) => setFlag('customerGifts', next)}
          />
          {/* Future sub-features (Calendar / Quotes / Bills / Messaging)
              slot in here as FeatureCard entries when they ship. No
              placeholder cards today — the Clients section just shows
              what's actually built. */}
        </Section>

        {/* Communication */}
        <Section title={t('settings.features.sections.communication', 'Communication')}>
          <FeatureCard
            icon={BellRing}
            title={t('settings.features.reminderEmails.title', 'Reminder Emails')}
            description={t(
              'settings.features.reminderEmails.description',
              'Automatic pre-event nudge to customers N days before their event date. Per-category templates (concert, corporate, wedding, …) editable under Automation → Reminder emails; per-event override on the event detail page.',
            )}
            feature="reminderEmails"
            sidebarLabel={t('settings.reminderTemplates.title', 'Reminder emails')}
            enabled={staged.reminderEmails}
            onToggle={(next) => setFlag('reminderEmails', next)}
            configureHref={sectionPageLink('reminderEmails', 'email.view', '/admin/automation/reminder-templates')}
            configureLabel={configureLabel}
          />

          <FeatureCard
            icon={Mailbox}
            title={t('settings.features.incomingMail.title', 'Incoming mail')}
            description={t(
              'settings.features.incomingMail.description',
              'Poll a dedicated mailbox (IMAP) every minute and drop invoice attachments into Accounting → Incoming invoices. Configure the mailbox under Settings → Email.',
            )}
            feature="incomingMail"
            sidebarHidden
            sidebarHiddenLabel={sidebarHiddenLabel}
            enabled={staged.incomingMail}
            onToggle={(next) => setFlag('incomingMail', next)}
          />

          <FeatureCard
            icon={Smartphone}
            title={t('settings.features.whatsapp.title', 'WhatsApp')}
            description={t(
              'settings.features.whatsapp.description',
              'Deliver the gallery-ready notification via WhatsApp Business API in addition to email. Requires a Meta Business Account, an approved message template, and a customer phone number on the event. Configure credentials under Settings → WhatsApp.',
            )}
            feature="whatsapp"
            sidebarHidden
            sidebarHiddenLabel={sidebarHiddenLabel}
            enabled={staged.whatsapp}
            onToggle={(next) => setFlag('whatsapp', next)}
            configureHref={settingsTabLink('whatsapp', 'whatsapp')}
            configureLabel={configureLabel}
          />

          <FeatureCard
            icon={MessageSquare}
            title={t('settings.features.messaging.title', 'Messaging')}
            description={t(
              'settings.features.messaging.description',
              'A unified Messages area: your sent + automated mail, the accounting inbox, and a customer mailbox (hello@) in one place — with reply and create-from-template composing. Configure the customer mailbox under Settings → Email; incoming mailboxes need the Incoming mail toggle too.',
            )}
            feature="messaging"
            sidebarLabel={t('settings.features.messaging.sidebar', 'Messages')}
            enabled={staged.messaging}
            onToggle={(next) => setFlag('messaging', next)}
          />
        </Section>

        {/* Scheduling */}
        <Section title={t('settings.features.sections.scheduling', 'Scheduling')}>
          <FeatureCard
            icon={CalendarDays}
            title={t('settings.features.calendar.title', 'Calendar')}
            description={t(
              'settings.features.calendar.description',
              'Admin-only calendar showing events, logged hours, and pending quotes/contracts in one view. Drag-create hours directly on the calendar.',
            )}
            feature="calendar"
            sidebarLabel={t('settings.features.calendar.sidebar', 'Calendar')}
            enabled={staged.calendar}
            onToggle={(next) => setFlag('calendar', next)}
          />
          {/* Client booking requests (#2440). Needs the calendar and
              quotes (the dependency rules switch it off without them). */}
          <FeatureCard
            icon={CalendarDays}
            title={t('settings.features.calendarBooking.title', 'Customer booking')}
            description={t(
              'settings.features.calendarBooking.description',
              'A public page where clients pick a service, see an estimate and request a free slot. You accept a request into a quote.',
            )}
            feature="calendarBooking"
            sidebarLabel={t('settings.features.calendarBooking.sidebar', 'Booking')}
            enabled={staged.calendarBooking}
            onToggle={(next) => setFlag('calendarBooking', next)}
            disabled={!staged.calendar || !staged.quotes}
            lockedReason={!staged.calendar || !staged.quotes
              ? t('settings.features.calendarBooking.requires', 'Needs Calendar and Quotes.')
              : undefined}
          />
        </Section>

        {/* Sales */}
        <Section title={t('settings.features.sections.sales', 'Sales')}>
          {/* Quotes + Bills shipped in the CRM PR (#TBD). The old
              placeholder lockedReason / disabled props are removed so
              the toggles actually save. The sub-page surfaces under
              /admin/clients/{quotes,bills} are gated independently. */}
          <FeatureCard
            icon={FileSignature}
            title={t('settings.features.quotes.title', 'Quotes')}
            description={t(
              'settings.features.quotes.description',
              'Send line-itemed quotes to clients. They can accept or decline from a public link; payment is tracked manually.',
            )}
            feature="quotes"
            sidebarLabel={t('settings.features.quotes.sidebar', 'Quotes')}
            enabled={staged.quotes}
            onToggle={(next) => setFlag('quotes', next)}
            configureHref={settingsTabLink('quotes', 'crm')}
            configureLabel={configureLabel}
          />

          <FeatureCard
            icon={ScrollText}
            title={t('settings.features.contracts.title', 'Contracts')}
            description={t(
              'settings.features.contracts.description',
              'Compose contracts from a library of reusable blocks (image rights, NDA, model release, cancellation, jurisdiction…) and have customers sign in-browser or upload a wet-signed PDF. Seeded block bodies are EXAMPLES ONLY — review with your lawyer before sending.',
            )}
            feature="contracts"
            sidebarLabel={t('settings.features.contracts.sidebar', 'Contracts')}
            enabled={staged.contracts}
            onToggle={(next) => setFlag('contracts', next)}
            configureHref={settingsTabLink('contracts', 'contracts')}
            configureLabel={configureLabel}
          />

          <FeatureCard
            icon={Receipt}
            title={t('settings.features.bills.title', 'Invoices')}
            description={t(
              'settings.features.bills.description',
              'Generate an invoice from any accepted quote. Mark paid manually — no payment processor integration.',
            )}
            feature="bills"
            sidebarLabel={t('settings.features.bills.sidebar', 'Invoices')}
            enabled={staged.bills}
            onToggle={(next) => setFlag('bills', next)}
            configureHref={settingsTabLink('bills', 'crm')}
            configureLabel={configureLabel}
          />

          {/* Newsletter campaigns (#1264). Clients child. Mass marketing mail
              to customer accounts, so the copy leads with consent. */}
          <FeatureCard
            icon={Megaphone}
            title={t('settings.features.newsletters.title', 'Newsletters')}
            description={t(
              'settings.features.newsletters.description',
              'Send a marketing campaign to your customer accounts. Compose the body with the rich-text editor, preview it, send yourself a test, then queue it — sends are spread over time so your mail provider does not rate-limit you. Every customer can be opted out individually, opted-out customers are skipped automatically, and every campaign carries an unsubscribe link. Emails about galleries, quotes and invoices are never affected.',
            )}
            feature="newsletters"
            sidebarLabel={t('settings.features.newsletters.sidebar', 'Newsletters')}
            enabled={staged.newsletters}
            onToggle={(next) => setFlag('newsletters', next)}
          />

          <FeatureCard
            icon={Briefcase}
            title={t('settings.features.hoursLogging.title', 'Hours logging')}
            description={t(
              'settings.features.hoursLogging.description',
              'Per-customer time tracking. Admin logs date + start/end times + optional rate override + note. Monthly-mode customers auto-accumulate hours into the running monthly draft; per-event customers see a "Create draft invoice" button that mints a standalone draft invoice with one line per entry. Independent of Bills — log hours even before turning the full billing surface on.',
            )}
            feature="hoursLogging"
            sidebarLabel={t('settings.features.hoursLogging.sidebar', 'Hours')}
            enabled={staged.hoursLogging}
            onToggle={(next) => setFlag('hoursLogging', next)}
          />

          <FeatureCard
            icon={FolderKanban}
            title={t('settings.features.projects.title', 'Projects')}
            description={t(
              'settings.features.projects.description',
              'Admin-only grouping layer above events. Bundle several events under one project and open a 360° Project Overview cockpit — milestone timeline plus a dated feed of every email (with the actual sent preview + resend/cancel/retry actions), quote, contract, invoice, gallery and logged hour. Adds a "book to project" control when logging hours. Customers never see projects.',
            )}
            feature="projects"
            sidebarLabel={t('settings.features.projects.sidebar', 'Overview')}
            enabled={staged.projects}
            onToggle={(next) => setFlag('projects', next)}
          />
        </Section>

        {/* Accounting — top-level master + sub-toggles. The Tax export
            relocated here permanently out of CRM. Sub-toggles are disabled
            until the Accounting master is on. */}
        <Section title={t('settings.features.sections.accounting', 'Accounting')}>
          <FeatureCard
            icon={Landmark}
            title={t('settings.features.accounting.title', 'Accounting')}
            description={t(
              'settings.features.accounting.description',
              'A dedicated Accounting area, separate from CRM. Turn this on, then enable the sub-features below (Tax export, Incoming invoices). VAT / tax treatment is guidance only — verify with your Treuhänder before relying on it.',
            )}
            feature="accounting"
            sidebarLabel={t('settings.features.accounting.sidebar', 'Accounting')}
            enabled={staged.accounting}
            onToggle={(next) => setFlag('accounting', next)}
            configureHref={settingsTabLink('accounting', 'accounting')}
            configureLabel={configureLabel}
            // Invoices force-enable Accounting (invoice VAT settings live here),
            // so the master can't be turned off while Bills is on.
            disabled={staged.bills}
            lockedReason={staged.bills ? t(
              'settings.features.accounting.requiredByBills',
              'On automatically because Invoices is enabled — invoice VAT settings live in the Accounting section.',
            ) : undefined}
          />

          <FeatureCard
            icon={Calculator}
            title={t('settings.features.taxReport.title', 'Tax export')}
            description={t(
              'settings.features.taxReport.description',
              'Period-scoped revenue list with net + VAT breakdown grouped by VAT rate. Export as PDF (landscape, company letterhead) or CSV for your accountant. Cancelled invoices stay visible for a gap-free audit trail but are excluded from totals.',
            )}
            feature="taxReport"
            sidebarLabel={t('settings.features.taxReport.sidebar', 'Tax')}
            enabled={staged.taxReport}
            onToggle={(next) => setFlag('taxReport', next)}
            disabled={!staged.accounting}
            lockedReason={!staged.accounting ? t(
              'settings.features.taxReport.requiresAccounting',
              'Enable Accounting first — Tax export lives in the Accounting section.',
            ) : undefined}
          />

          <FeatureCard
            icon={BarChart3}
            title={t('settings.features.financialStatistics.title', 'Statistics and goals')}
            description={t(
              'settings.features.financialStatistics.description',
              'Revenue by source, costs and profit per month and year, with yearly goals that take your holidays into account and an optional reminder email. Covers the whole studio, so only super admins see the figures.',
            )}
            feature="financialStatistics"
            sidebarLabel={t('settings.features.financialStatistics.sidebar', 'Statistics')}
            enabled={staged.financialStatistics}
            onToggle={(next) => setFlag('financialStatistics', next)}
            disabled={!staged.accounting}
            lockedReason={!staged.accounting ? t(
              'settings.features.financialStatistics.requiresAccounting',
              'Enable Accounting first — Statistics live in the Accounting section.',
            ) : undefined}
          />

          <FeatureCard
            icon={ScanLine}
            title={t('settings.features.incomingInvoices.title', 'Incoming invoices')}
            description={t(
              'settings.features.incomingInvoices.description',
              'Capture received supplier invoices (upload or phone/tablet camera), categorize expenses, and re-bill costs to clients on the relevant event with a contract-driven markup.',
            )}
            feature="incomingInvoices"
            sidebarLabel={t('settings.features.incomingInvoices.sidebar', 'Incoming')}
            enabled={staged.incomingInvoices}
            onToggle={(next) => setFlag('incomingInvoices', next)}
            disabled={!staged.accounting}
            lockedReason={!staged.accounting ? t(
              'settings.features.incomingInvoices.requiresAccounting',
              'Enable Accounting first — Incoming invoices live in the Accounting section.',
            ) : undefined}
          />

          <FeatureCard
            icon={Wallet}
            title={t('settings.features.expenses.title', 'Expenses')}
            description={t(
              'settings.features.expenses.description',
              'Internal expenses (mileage, per-diem, cash) booked to an event or the company, with optional proof. Separate from incoming supplier invoices. Configure km / per-diem rates and the proof requirement in the Accounting settings tab.',
            )}
            feature="expenses"
            sidebarLabel={t('settings.features.expenses.sidebar', 'Expenses')}
            enabled={staged.expenses}
            onToggle={(next) => setFlag('expenses', next)}
            disabled={!staged.accounting}
            lockedReason={!staged.accounting ? t(
              'settings.features.expenses.requiresAccounting',
              'Enable Accounting first — Expenses live in the Accounting section.',
            ) : undefined}
          />
        </Section>

        {/* Insights & Access */}
        <Section title={t('settings.features.sections.insights', 'Insights & Access')}>
          <FeatureCard
            icon={BarChart3}
            title={t('settings.features.analytics.title', 'Analytics')}
            description={t(
              'settings.features.analytics.description',
              'Storage usage, gallery views, download counts, and per-event stats.',
            )}
            feature="analytics"
            sidebarLabel={t('admin.analytics', 'Analytics')}
            enabled={staged.analytics}
            onToggle={(next) => setFlag('analytics', next)}
            configureHref={settingsTabLink('analytics', 'analytics')}
            configureLabel={configureLabel}
          />

          <FeatureCard
            icon={Users}
            title={t('settings.features.userManagement.title', 'User Management')}
            description={t(
              'settings.features.userManagement.description',
              "Multi-admin support with role-based permissions. Turn off if you're a single-operator studio.",
            )}
            feature="userManagement"
            sidebarHidden
            sidebarHiddenLabel={settingsOnlyLabel}
            enabled={staged.userManagement}
            onToggle={(next) => setFlag('userManagement', next)}
            configureHref={settingsTabLink('userManagement', 'users')}
            configureLabel={configureLabel}
            warning={t(
              'settings.features.userManagement.warning',
              'Existing user accounts stay valid; the admin UI for managing them will be hidden until you re-enable this.',
            )}
          />

          <FeatureCard
            icon={Wrench}
            title={t('settings.features.crmDevelopment.title', 'CRM developer tools')}
            description={t(
              'settings.features.crmDevelopment.description',
              'Internal helpers for verifying CRM flows (e.g. fire the admin payment-check email instantly, bypass throttles). Surfaces as a "Development" sub-tab under Clients. Strictly opt-in — fires real side effects, use against test data only.',
            )}
            feature="crmDevelopment"
            sidebarLabel={t('settings.features.crmDevelopment.sidebar', 'Development')}
            enabled={staged.crmDevelopment}
            onToggle={(next) => setFlag('crmDevelopment', next)}
          />
        </Section>
      </Card>

      <SidebarPreview staged={staged} />

      <SettingsSaveBar isDirty={isDirty} isSaving={isSaving} onSave={() => { void save(); }} onDiscard={reset} />
    </div>
  );
};
