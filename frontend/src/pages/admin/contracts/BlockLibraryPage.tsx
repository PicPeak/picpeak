/**
 * Admin → Contract block library.
 *
 * Two-column layout intentionally mirroring EmailConfigPage's Templates
 * tab so admins navigate one shape across all template-style editors
 * (the one deliberate divergence is the column ratio — see the grid
 * below):
 *   - Left: sticky sidebar with sections (basics / scope / privacy /
 *     commercial / nda / closing) as uppercase headings, blocks listed
 *     below each, "+ New block" button at the top. Selected block
 *     uses `tile-selected`; non-selected blocks use the same
 *     `bg-neutral-50 dark:bg-neutral-700` palette as the email tabs.
 *     Inactive blocks render `opacity-50`.
 *   - Right: edit panel with language tabs (EN/DE/RU/PT/NL/FR) at the
 *     top, then Section + Name + Description + Body fields. Active
 *     toggle + Delete act at once; the fields save with the save bar.
 *     New-block mode renders the same
 *     form with empty values and an enabled Section dropdown.
 *
 * Schema: contract_blocks carries body_text + body_text_<locale> for
 * each of the six locales (migration 130 seeded EN+DE; migration 131
 * added RU/PT/NL/FR as nullable). Translation completeness shown in
 * the sidebar pill (e.g. "3/6") matches the email-templates display.
 */
import React, { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'react-toastify';
import { ScrollText, Plus, Trash2 } from 'lucide-react';
import { Button, Card, Loading, Notice, useConfirm } from '../../../components/common';
import { SUPPORTED_LANGUAGES } from '../../../components/common/LanguageSelector';
import { displayContractBlockName } from '../../../utils/contractBlockLabel';
import { useMutationWithToast } from '../../../hooks';
import { usePermission } from '../../../hooks/usePermission';
import { useSaveDraft } from '../../../hooks/useSaveDraft';
import { useLeaveGuard } from '../../../contexts/UnsavedChangesContext';
import {
  contractsService,
  type ContractBlock,
  type ContractBlockSection,
  CONTRACT_SECTIONS,
} from '../../../services/contracts.service';
import { ReadOnlyNotice } from '../../../components/admin/ReadOnlyNotice';
import { SettingsSaveBar } from '../../../components/admin/SettingsSaveBar';
import { SectionPageHeader } from '../../../components/admin/SectionPageHeader';

// Locale → block column mapping. Keys mirror SUPPORTED_LANGUAGES.code;
// values are the ContractBlock field names, which the create / update API
// takes under the same names.
const BODY_FIELD_BY_LOCALE: Record<string, keyof ContractBlock> = {
  en: 'bodyText',
  de: 'bodyTextDe',
  ru: 'bodyTextRu',
  pt: 'bodyTextPt',
  nl: 'bodyTextNl',
  fr: 'bodyTextFr',
  pl: 'bodyTextPl',
};

/** The languages a block has a column for; a text in any other is not stored. */
const BLOCK_LANGUAGES = SUPPORTED_LANGUAGES.filter((lang) => lang.code in BODY_FIELD_BY_LOCALE);

/** Which block the right panel shows: a stored one, or a new one being
 *  composed. Null = nothing picked yet. */
type Selection = { mode: 'edit'; id: number } | { mode: 'new' } | null;

/** The form behind the save bar; the bodies are keyed by locale (`body:en`). */
type BlockForm = Record<string, string> & { section: string; name: string; description: string };
const bodyKey = (locale: string) => `body:${locale}`;

const toForm = (block: ContractBlock | null): BlockForm => ({
  section: block?.section ?? 'basics',
  name: block?.name ?? '',
  description: block?.description ?? '',
  ...Object.fromEntries(Object.entries(BODY_FIELD_BY_LOCALE)
    .map(([locale, field]) => [bodyKey(locale), (block?.[field] as string | null | undefined) ?? ''])),
});
const NEW_BLOCK = toForm(null);

/** The given fields as the create / update API expects them. An emptied
 *  translation is sent as null, which clears it; EN is required. */
const toPayload = (form: Partial<BlockForm>) => {
  const payload: Record<string, string | null> = {};
  if (form.section !== undefined) payload.section = form.section;
  if (form.name !== undefined) payload.name = form.name.trim();
  if (form.description !== undefined) payload.description = form.description.trim() || null;
  for (const [locale, field] of Object.entries(BODY_FIELD_BY_LOCALE)) {
    const body = form[bodyKey(locale)];
    if (body !== undefined) payload[field] = body.trim() || locale === 'en' ? body : null;
  }
  return payload;
};

const BLOCKS_KEY = ['contracts', 'blocks'];

export const BlockLibraryPage: React.FC = () => {
  const { t } = useTranslation();
  const confirm = useConfirm();
  const queryClient = useQueryClient();
  const canEdit = usePermission('contracts.manage');
  const [selection, setSelection] = useState<Selection>(null);
  const [editingLang, setEditingLang] = useState<string>('en');
  // The block library is the admin's authoring surface — inactive
  // blocks are always shown so admins can find blocks they previously
  // deactivated (the "Inactive" badge keeps the state obvious). The
  // toggle below now lets admins HIDE inactive blocks if they want a
  // cleaner view, but defaults to false so nothing disappears.
  const [hideInactive, setHideInactive] = useState(false);

  const { data, isLoading } = useQuery({
    queryKey: BLOCKS_KEY,
    // Always fetch every block; hiding inactive ones is a client-side
    // filter.
    queryFn: () => contractsService.listBlocks({ includeInactive: true }),
  });
  const blocks = useMemo(() => data?.blocks ?? [], [data]);

  const block = selection?.mode === 'edit' ? blocks.find((b) => b.id === selection.id) ?? null : null;

  const selectionKey = selection?.mode === 'edit' ? selection.id : selection?.mode ?? null;
  const server = useMemo(
    () => (selection?.mode === 'new' ? NEW_BLOCK : block && toForm(block)),
    [selection, block],
  );
  const { draft: form, setDraft, edited, isDirty, discard, markSaved } = useSaveDraft<BlockForm>(server, selectionKey);
  useEffect(() => { setEditingLang('en'); }, [selectionKey]);

  // Deleted elsewhere while it was being edited: the draft is all that is left
  // of it, so it stays on screen until it is saved (as a new block) or discarded.
  const orphaned = selection?.mode === 'edit' && !block && isDirty;

  // Auto-select the first block on initial load so the right panel
  // isn't empty by default — matches the email templates UX. Also when the
  // selected one is gone.
  useEffect(() => {
    if (blocks.length > 0 && !orphaned && (selection === null || (selection.mode === 'edit' && !block))) {
      setSelection({ mode: 'edit', id: blocks[0].id });
    }
  }, [blocks, selection, block, orphaned]);

  // The form belongs to one block, so moving to another asks first.
  const { confirmLeave } = useLeaveGuard();
  const pick = async (next: Selection) => {
    if (isDirty && !(await confirmLeave())) return;
    setSelection(next);
  };

  /** Shows the stored block at once; the refetch follows. */
  const storeBlock = (stored: ContractBlock) => {
    queryClient.setQueryData<{ blocks: ContractBlock[] }>(BLOCKS_KEY, (old) => old && ({
      ...old,
      blocks: old.blocks.some((b) => b.id === stored.id)
        ? old.blocks.map((b) => (b.id === stored.id ? stored : b))
        : [...old.blocks, stored],
    }));
    queryClient.invalidateQueries({ queryKey: BLOCKS_KEY });
  };

  const createMutation = useMutation({
    mutationFn: (payload: any) => contractsService.createBlock(payload),
    onSuccess: (res) => {
      toast.success(t('contracts.blocks.createdToast', 'Block created.') as string);
      storeBlock(res.block);
      setSelection({ mode: 'edit', id: res.block.id });
    },
    onError: (err: any) => toast.error(err?.response?.data?.error || t('contracts.blocks.createError', 'Create failed') as string),
  });

  const updateMutation = useMutation({
    mutationFn: ({ id, sent }: { id: number; sent: Partial<BlockForm> }) => contractsService.updateBlock(id, toPayload(sent)),
    onSuccess: (res, { id, sent }) => {
      toast.success(t('contracts.blocks.updatedToast', 'Block updated.') as string);
      // Not when another block is on screen by now.
      if (id === block?.id) markSaved(sent, toForm(res.block));
      storeBlock(res.block);
    },
    onError: (err: any) => {
      toast.error(err?.response?.data?.error || t('contracts.blocks.updateError', 'Update failed') as string);
      // Deleted meanwhile: the reloaded list says so (see `orphaned`).
      if (err?.response?.status === 404) queryClient.invalidateQueries({ queryKey: BLOCKS_KEY });
    },
  });

  // Acts at once, like Delete; unsaved edits in the fields stay unsaved edits.
  const toggleActiveMutation = useMutationWithToast({
    mutationFn: (b: ContractBlock) => contractsService.updateBlock(b.id, { isActive: !b.isActive }),
    successMessage: t('contracts.blocks.updatedToast', 'Block updated.') as string,
    errorMessage: t('contracts.blocks.updateError', 'Update failed') as string,
    onSuccess: (res) => storeBlock(res.block),
  });

  const deleteMutation = useMutationWithToast({
    mutationFn: (id: number) => contractsService.deleteBlock(id),
    successMessage: t('contracts.blocks.deletedToast', 'Block deleted.') as string,
    invalidateKeys: [BLOCKS_KEY],
    errorMessage: t('contracts.blocks.deleteError', 'Delete failed') as string,
    onSuccess: () => setSelection(null),
  });

  // Group blocks by section for sidebar rendering. Empty sections are
  // skipped so the sidebar doesn't show stub headings. Inactive blocks
  // included by default; hideInactive=true filters them out for admins
  // who want a cleaner view (the selection survives the filter — if
  // the selected block becomes hidden, the right panel still shows it
  // so the admin can re-activate without re-finding it).
  const grouped = useMemo(() => {
    const g: Record<ContractBlockSection, ContractBlock[]> = {
      basics: [], scope: [], privacy: [], commercial: [], nda: [], closing: [],
    };
    for (const b of blocks) {
      if (hideInactive && !b.isActive) continue;
      g[b.section]?.push(b);
    }
    return g;
  }, [blocks, hideInactive]);

  // Count populated bodies for the sidebar pill (e.g. "3/6" = three
  // locales have body text, three are blank). Mirrors the email
  // templates' translationCount badge.
  const translationCount = (b: ContractBlock) =>
    BLOCK_LANGUAGES.filter((lang) => {
      const field = BODY_FIELD_BY_LOCALE[lang.code];
      return field && !!(b[field] as string | null | undefined)?.toString().trim();
    }).length;

  const handleSave = () => {
    if (!form) return;
    if (block) updateMutation.mutate({ id: block.id, sent: edited });
    else createMutation.mutate(toPayload(form));
  };

  const complete = !!form?.name.trim() && !!form[bodyKey('en')]?.trim();

  return (
    // No `container py-6` wrapper — this page is rendered inside the
    // System Settings shell, which already provides outer padding +
    // its own width. The email-templates tab next door uses the same
    // bare layout; adding our own container made the contracts grid
    // measurably narrower than the email grid.
    <div>
      <SectionPageHeader
        icon={ScrollText}
        title={t('contracts.blocks.title', 'Contract block library')}
        actions={(
          <>
          <label className="flex items-center gap-2 text-sm text-muted">
            <input type="checkbox" checked={hideInactive} onChange={(e) => setHideInactive(e.target.checked)} />
            {t('contracts.blocks.hideInactive', 'Hide inactive')}
          </label>
          </>
        )}
      />

      {!canEdit && (
        <div className="mb-4">
          <ReadOnlyNotice>{t('contracts.blocks.readOnly', 'You can see these blocks but not change them.')}</ReadOnlyNotice>
        </div>
      )}

      {/* Disclaimer banner — kept; the seeded blocks come with a legal
          disclaimer per the maintainer's "legal/financial defaults are
          examples only" rule. */}
      <div className="mb-4 p-3 rounded-md border border-warning-line bg-warning-soft text-sm text-warning-text">
        <p className="font-medium mb-1">
          {t('contracts.blocks.disclaimerTitle', 'Examples only — have your lawyer review')}
        </p>
        <p className="text-xs">
          {t(
            'contracts.blocks.disclaimerBody',
            'The seeded "System" blocks are written by the picpeak maintainer, not by a lawyer. They are intended as starting points only — review and adapt every block you intend to send with your own lawyer. Edits to system blocks are persisted; replace the seeded body text with the lawyer-reviewed version in place.',
          )}
        </p>
        <p className="text-xs mt-1">
          <a
            href="https://docs.picpeak.app/features/crm/disclaimers"
            target="_blank"
            rel="noopener noreferrer"
            className="underline font-medium"
          >
            {t('contracts.blocks.disclaimerLink', 'Read the CRM disclaimer')}
          </a>
        </p>
      </div>

      {isLoading ? <Loading /> : (
        // 2/5 + 3/5, not the email tab's 1/3 + 2/3. Same shape, wider
        // list column — deliberate (QA S13): a block tile spends a fixed
        // ~105px of its row on the "System" badge plus the n/6 pill, and
        // block names are long noun phrases ("Vertragsgegenstand und
        // Leistungsumfang"). At 1/3 inside the Settings shell that left
        // the name a handful of characters ("Vertr…"). The email tab's
        // display names are short and it carries only one badge, so its
        // ratio stays as-is rather than both moving together.
        <div className="grid grid-cols-1 lg:grid-cols-5 gap-6">
          {/* Sidebar — same shape as EmailConfigPage templates sidebar:
              Card padding="sm" + h3 + +New button up top, then a
              section-grouped list of block tiles. */}
          <Card padding="sm" className="lg:col-span-2">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-lg font-semibold text-heading">
                {t('contracts.blocks.sidebarHeading', 'Blocks')}
              </h3>
              {canEdit && (
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => { void pick({ mode: 'new' }); }}
                  leftIcon={<Plus className="w-4 h-4" />}
                >
                  {t('contracts.blocks.new', 'New block')}
                </Button>
              )}
            </div>
            <div className="space-y-5">
              {CONTRACT_SECTIONS.map((sec) => {
                const items = grouped[sec];
                if (!items || items.length === 0) return null;
                return (
                  <div key={sec}>
                    <h4 className="px-1 mb-2 text-[11px] font-semibold uppercase tracking-wider text-muted">
                      {t(`contracts.sections.${sec}`, sec)}
                    </h4>
                    <div className="space-y-2">
                      {items.map((b) => {
                        const isSelected = block?.id === b.id;
                        const count = translationCount(b);
                        return (
                          <button
                            key={b.id}
                            onClick={() => { if (!isSelected) void pick({ mode: 'edit', id: b.id }); }}
                            className={`w-full text-left p-3 rounded-lg transition-colors ${
                              isSelected
                                ? 'tile-selected'
                                : 'bg-inset border-2 border-transparent hover:bg-hover'
                            } ${!b.isActive ? 'opacity-50' : ''}`}
                          >
                            <div className="flex items-center justify-between gap-2">
                              {/* `title` is the only way to read a long block
                                  name here — the column is narrow enough that
                                  CSS truncation can cut names to a few
                                  characters ("Vertr…"), which made the list
                                  unscannable without clicking each block (QA
                                  S13). `min-w-0` lets the name shrink instead
                                  of pushing the badges out of the row. */}
                              <p
                                className="font-medium text-heading truncate min-w-0"
                                title={displayContractBlockName(t, b)}
                              >
                                {displayContractBlockName(t, b)}
                              </p>
                              <div className="flex items-center gap-1.5 flex-shrink-0">
                                {b.isSystem && (
                                  <span
                                    className="text-[10px] uppercase tracking-wider px-1.5 py-0.5 rounded font-semibold bg-fill text-body"
                                    title={t('contracts.blocks.systemBadge', 'System') as string}
                                  >
                                    {t('contracts.blocks.systemBadge', 'System')}
                                  </span>
                                )}
                                <span className="text-xs px-2 py-0.5 rounded-full bg-fill text-body">
                                  {count}/{BLOCK_LANGUAGES.length}
                                </span>
                              </div>
                            </div>
                            {b.description && (
                              <p
                                className="text-sm text-muted mt-1 truncate"
                                title={b.description}
                              >
                                {b.description}
                              </p>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
              {blocks.length === 0 && (
                <p className="text-center text-sm text-muted py-6">
                  {t('contracts.blocks.empty', 'No blocks yet.')}
                </p>
              )}
            </div>
          </Card>

          {/* Right panel — edit / create form. */}
          <div className="lg:col-span-3">
            {!form || (selection?.mode === 'edit' && !block && !orphaned) ? (
              <Card padding="md">
                <p className="text-center text-muted py-8">
                  {t('contracts.blocks.selectPrompt', 'Select a block on the left or create a new one to start editing.')}
                </p>
              </Card>
            ) : (
              <Card padding="md">
                {orphaned && (
                  <Notice tone="warning" className="mb-4">
                    {t('contracts.blocks.deletedElsewhere', 'This block was deleted elsewhere. Saving creates it again as a new block; Discard drops your text.')}
                  </Notice>
                )}
                <div className="flex items-center justify-between mb-4 flex-wrap gap-2">
                  <h3 className="text-lg font-semibold text-heading">
                    {!block
                      ? t('contracts.blocks.dialog.createTitle', 'New block')
                      : t('contracts.blocks.dialog.editTitle', 'Edit block')}
                  </h3>
                  <div className="flex gap-2 items-center flex-wrap">
                    {block && canEdit && (
                      <label className="flex items-center gap-2 text-sm text-muted mr-2">
                        <input
                          type="checkbox"
                          checked={block.isActive}
                          disabled={toggleActiveMutation.isPending}
                          onChange={() => toggleActiveMutation.mutate(block)}
                        />
                        {block.isActive
                          ? t('contracts.blocks.active', 'Active')
                          : t('contracts.blocks.inactive', 'Inactive')}
                      </label>
                    )}
                    {block && canEdit && !block.isSystem && (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={async () => {
                          if (await confirm({
                            message: t('contracts.blocks.deleteConfirm', 'Delete this block?'),
                            variant: 'danger',
                            confirmLabel: t('contracts.blocks.delete', 'Delete'),
                          })) deleteMutation.mutate(block.id);
                        }}
                        leftIcon={<Trash2 className="w-4 h-4" />}
                      >
                        {t('contracts.blocks.delete', 'Delete')}
                      </Button>
                    )}
                  </div>
                </div>

                {/* Language tabs — identical pill row to EmailConfigPage. */}
                <div className="flex flex-wrap gap-1 mb-4 p-1 bg-inset rounded-lg">
                  {BLOCK_LANGUAGES.map((lang) => {
                    const filled = !!form[bodyKey(lang.code)]?.trim();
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
                        <lang.Flag />
                        <span>{lang.name}</span>
                        {!filled && lang.code !== 'en' && (
                          <span
                            className="w-1.5 h-1.5 rounded-full bg-warning"
                            title={t('contracts.blocks.noTranslation', 'No translation yet') as string}
                          />
                        )}
                      </button>
                    );
                  })}
                </div>

                {/* Off while a new block is being created: the form then moves
                    on to the stored block. */}
                <fieldset disabled={!canEdit || createMutation.isPending} className="space-y-4 min-w-0">
                  {/* Name above Section, stacked vertically — Name is
                      the primary identifier and reads best at full
                      width; Section is a one-of-six dropdown that
                      doesn't need to share row space. Section stays
                      locked when editing a system block. */}
                  <div>
                    <label className="block text-sm font-medium text-body mb-1">
                      {t('contracts.blocks.dialog.name', 'Name')}
                    </label>
                    <input
                      type="text"
                      value={form.name}
                      onChange={(e) => setDraft({ name: e.target.value })}
                      className="w-full px-3 py-2 rounded-md border border-line-strong bg-panel text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-body mb-1">
                      {t('contracts.blocks.dialog.section', 'Section')}
                    </label>
                    <select
                      value={form.section}
                      onChange={(e) => setDraft({ section: e.target.value })}
                      disabled={!!block?.isSystem}
                      className="w-full px-3 py-2 rounded-md border border-line-strong bg-panel text-sm disabled:opacity-50"
                    >
                      {CONTRACT_SECTIONS.map((s) => (
                        <option key={s} value={s}>{t(`contracts.sections.${s}`, s)}</option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block text-sm font-medium text-body mb-1">
                      {t('contracts.blocks.dialog.description', 'Description (admin hint)')}
                    </label>
                    <input
                      type="text"
                      value={form.description}
                      onChange={(e) => setDraft({ description: e.target.value })}
                      className="w-full px-3 py-2 rounded-md border border-line-strong bg-panel text-sm"
                    />
                  </div>

                  <div>
                    <label className="block text-sm font-medium text-body mb-1">
                      {t('contracts.blocks.dialog.body', 'Body')} ({BLOCK_LANGUAGES.find((l) => l.code === editingLang)?.name || editingLang})
                    </label>
                    <textarea
                      rows={14}
                      value={form[bodyKey(editingLang)] ?? ''}
                      onChange={(e) => setDraft({ [bodyKey(editingLang)]: e.target.value })}
                      className="w-full px-3 py-2 rounded-md border border-line-strong bg-panel text-sm font-mono"
                    />
                  </div>

                  {/* Special-block preview: quote_line_items_table
                      generates an actual PDF table from the source
                      quote's line items at render time. The block's
                      body text is just the intro paragraph above the
                      table; without this callout the admin had no way
                      to know the table existed (it appears in the PDF
                      but nowhere in the block editor). */}
                  {block?.slug === 'quote_line_items_table' && (
                    <div className="rounded-md border border-info-line bg-info-soft p-3 text-sm text-info-text">
                      <p className="font-medium mb-1">
                        {t('contracts.blocks.quoteLineItems.calloutTitle',
                          'Auto-generated table follows the body')}
                      </p>
                      <p className="text-xs">
                        {t('contracts.blocks.quoteLineItems.calloutBody',
                          'When this block is included in a contract that was created from a quote, the PDF inserts a real table of the source quote\'s line items (#, Description, Qty, Unit, Total) immediately after the body text above. Sub-items render indented with a ↳ marker. Contracts without a source quote skip the table and render only the body.')}
                      </p>
                      <p className="text-xs mt-2 opacity-80">
                        {t('contracts.blocks.quoteLineItems.previewExample',
                          'Example rendered output:')}
                      </p>
                      <pre className="mt-1 text-[11px] font-mono bg-white/50 dark:bg-neutral-900/40 rounded p-2 overflow-x-auto">
{`#   Description                      Qty    Unit       Total
1   Photography session              1      CHF 800    CHF 800
2   Photo prints                     2      CHF 15     CHF 30
       ↳ Extra retouching            1      CHF 20     CHF 20`}
                      </pre>
                    </div>
                  )}

                  <p className="text-xs text-muted">
                    {t(
                      'contracts.blocks.dialog.placeholderHint',
                      'You can use {{customer_name}}, {{event_name}}, {{event_date}}, {{net_days}}, {{skonto_percent}}, {{skonto_within_days}}, {{cancellation_30d_percent}}, {{currency}}, {{issuer_company_name}}, {{issuer_address}}, {{contract_number}}, {{source_quote_number}} as placeholders — substituted when the contract is rendered.',
                    )}
                  </p>
                </fieldset>
              </Card>
            )}
          </div>
        </div>
      )}

      {canEdit && form && (
        <SettingsSaveBar
          isDirty={isDirty}
          isSaving={createMutation.isPending || updateMutation.isPending}
          canSave={complete}
          unsavedHint={complete ? undefined
            : t('contracts.blocks.incomplete', 'A block needs a name and an English text') as string}
          onSave={handleSave}
          onDiscard={discard}
        />
      )}
    </div>
  );
};
