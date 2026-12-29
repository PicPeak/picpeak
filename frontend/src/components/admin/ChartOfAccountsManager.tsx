/**
 * Chart of accounts manager (Layer A) — embedded in Settings → Accounting.
 *
 * Full CRUD for the Swiss/LI KMU-Kontenrahmen accounts, plus the mappings the
 * Treuhänder export relies on: which account each expense category books to and
 * the default/system accounts. Sits alongside VatCodesManager so all accounting
 * configuration lives in one place.
 *
 * The accounts themselves save in their dialog. The mappings are part of the
 * Accounting tab's draft and save with its save bar (see saveCard.ts).
 *
 * This data drives the export only — picpeak is not a double-entry ledger.
 *
 * NOTE: ledgerService.updateSettings is a PARTIAL merge, so this component saves
 * ONLY the changed account keys (SETTING_ACCOUNT_KEYS); the VAT maps are owned by
 * VatCodesManager. Scoping each patch keeps the two from reverting each other.
 */
import React, { forwardRef, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Plus, Pencil, Trash2, AlertCircle } from 'lucide-react';
import {
  Button, Card, CardContent, ErrorState, Input, Loading, Modal, useConfirm,
  Table, TableHead, TableBody, TableRow, TableHeaderCell, TableCell,
} from '../common';
import {
  ledgerService, type LedgerAccount, type AccountType, type LedgerMappings, type LedgerSettings,
} from '../../services/ledger.service';
import { categoryLabel } from '../../services/accounting.service';
import { useMutationWithToast } from '../../hooks';
import { useSaveDraft } from '../../hooks/useSaveDraft';
import { useSaveCard, type SaveCardHandle, type SaveCardProps } from './saveCard';

const ACCOUNT_TYPES: AccountType[] = ['asset', 'liability', 'equity', 'revenue', 'expense'];
const labelCls = 'block text-xs font-medium text-body mb-1';
const selectCls = 'w-full rounded-md border border-line-strong bg-panel px-3 py-2 text-sm';
// Narrowed to the `ledger_account_*` keys so `patch[k] = settings[k]` below
// typechecks: they all share the value type `string | undefined`, whereas
// `keyof LedgerSettings` also spans the Record-valued VAT maps.
type LedgerAccountSettingKey = Extract<keyof LedgerSettings, `ledger_account_${string}`>;
const SETTING_ACCOUNT_KEYS: LedgerAccountSettingKey[] = [
  'ledger_account_debitoren', 'ledger_account_kreditoren', 'ledger_account_bank', 'ledger_account_cash',
  'ledger_account_default_revenue', 'ledger_account_default_expense',
  'ledger_account_mileage', 'ledger_account_per_diem', 'ledger_account_rebilled_revenue',
];

// ── account modal ──────────────────────────────────────────────────────
const AccountModal: React.FC<{ account?: LedgerAccount; onClose: () => void; onDone: () => void }> = ({ account, onClose, onDone }) => {
  const { t } = useTranslation();
  const isEdit = !!account;
  const [number, setNumber] = useState(account?.number ?? '');
  const [name, setName] = useState(account?.name ?? '');
  const [type, setType] = useState<AccountType>(account?.type ?? 'expense');
  const save = useMutationWithToast({
    mutationFn: () => isEdit ? ledgerService.updateAccount(account!.id, { number, name, type }) : ledgerService.createAccount({ number, name, type }),
    successMessage: t('common.saved', 'Saved.'),
    onSuccess: () => onDone(),
    errorMessage: (e: any) => e?.response?.data?.error || e.message || 'Failed',
  });
  return (
    <Modal
      open
      onClose={onClose}
      size="sm"
      title={isEdit ? t('ledger.account.editTitle', 'Edit account') : t('ledger.account.addTitle', 'Add account')}
      footer={(
        <>
          <Button variant="outline" onClick={onClose}>{t('common.cancel', 'Cancel')}</Button>
          <Button onClick={() => save.mutate()} disabled={save.isPending || !number || !name}>{save.isPending ? t('common.saving', 'Saving…') : t('common.save', 'Save')}</Button>
        </>
      )}
    >
        <div className="space-y-3">
          <div><label className={labelCls}>{t('ledger.account.number', 'Account number')}</label><Input value={number} onChange={(e) => setNumber(e.target.value)} placeholder="6700" /></div>
          <div><label className={labelCls}>{t('ledger.account.name', 'Name')}</label><Input value={name} onChange={(e) => setName(e.target.value)} /></div>
          <div><label className={labelCls}>{t('ledger.account.type', 'Type')}</label>
            <select value={type} onChange={(e) => setType(e.target.value as AccountType)} className={selectCls}>
              {ACCOUNT_TYPES.map((tp) => <option key={tp} value={tp}>{t(`ledger.accountType.${tp}`, tp)}</option>)}
            </select>
          </div>
        </div>
    </Modal>
  );
};

/**
 * The mappings as one flat draft of select values ('' = none): an account
 * number per default account, an account id per `category:<id>`.
 */
type MappingDraft = Record<string, string>;
const categoryKey = (id: number | string) => `category:${id}`;
const toDraft = (mappings: LedgerMappings): MappingDraft => Object.fromEntries([
  ...SETTING_ACCOUNT_KEYS.map((k) => [k, mappings.settings[k] ?? '']),
  ...mappings.categories.map((c) => [categoryKey(c.id), String(c.ledger_account_id ?? '')]),
]);

export const ChartOfAccountsManager = forwardRef<SaveCardHandle, SaveCardProps>(({ onStateChange }, ref) => {
  const { t } = useTranslation();
  const confirm = useConfirm();
  const qc = useQueryClient();
  const [accountModal, setAccountModal] = useState<{ account?: LedgerAccount } | null>(null);

  const { data: accounts, isLoading: la } = useQuery({ queryKey: ['ledger-accounts'], queryFn: () => ledgerService.listAccounts() });
  const { data: mappings, isLoading: lm, isRefetching, refetch: refetchMappings } = useQuery({ queryKey: ['ledger-mappings'], queryFn: () => ledgerService.getMappings() });

  const server = useMemo(() => (mappings ? toDraft(mappings) : null), [mappings]);
  const { draft, setDraft, edited, isDirty, discard, markSaved } = useSaveDraft<MappingDraft>(server);

  const accountOptions = useMemo(() => (accounts ?? []).filter((a) => a.active), [accounts]);

  const refetchAll = () => { qc.invalidateQueries({ queryKey: ['ledger-accounts'] }); qc.invalidateQueries({ queryKey: ['ledger-vat-codes'] }); qc.invalidateQueries({ queryKey: ['ledger-mappings'] }); };

  const delAccount = useMutationWithToast({
    mutationFn: (id: number) => ledgerService.deleteAccount(id),
    successMessage: t('common.deleted', 'Deleted.'),
    onSuccess: () => refetchAll(),
    errorMessage: (e: any) => e?.response?.data?.error || e.message || 'Failed',
  });
  // Only what changed, one request for the default accounts and one per
  // category. What went through counts as saved even if a later one fails.
  // The tab says "saved" once for all its cards; an error names this one.
  const saveMappings = useMutationWithToast({
    mutationFn: async (sent: Partial<MappingDraft>) => {
      const patch: Record<string, string> = {};
      for (const k of SETTING_ACCOUNT_KEYS) if (sent[k] !== undefined) patch[k] = sent[k];
      if (Object.keys(patch).length > 0) {
        await ledgerService.updateSettings(patch);
        markSaved(patch);
      }
      for (const { id } of mappings?.categories ?? []) {
        const accountId = sent[categoryKey(id)];
        if (accountId === undefined) continue;
        await ledgerService.setCategoryAccount(id, accountId ? Number(accountId) : null);
        markSaved({ [categoryKey(id)]: accountId });
      }
    },
    onSettled: () => qc.invalidateQueries({ queryKey: ['ledger-mappings'] }),
    errorMessage: (e: any) => `${t('ledger.accounts.title', 'Chart of accounts')}: ${e?.response?.data?.error || e.message || 'Failed'}`,
  });
  useSaveCard(ref, onStateChange, {
    dirty: isDirty,
    saving: saveMappings.isPending,
    save: () => saveMappings.mutateAsync(edited),
    discard,
  });

  if (la || lm) return <Loading />;

  return (
    <div className="space-y-6">
      <p className="flex items-start gap-2 text-xs text-muted">
        <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5" />
        <span>{t('ledger.intro', 'Used only to produce the Treuhänder export — picpeak does not keep double-entry books. The seeded chart + VAT codes follow the Swiss/LI KMU-Kontenrahmen; adjust them to match your Treuhänder’s setup.')}</span>
      </p>

      {!draft ? <ErrorState size="inline" onRetry={() => refetchMappings()} retrying={isRefetching} /> : (
      <>
      {/* Default + system accounts */}
      <Card>
        <CardContent className="p-5">
          <h2 className="text-base font-semibold text-heading mb-3">{t('ledger.defaults.title', 'Default & system accounts')}</h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {SETTING_ACCOUNT_KEYS.map((key) => (
              <div key={key}>
                <label className={labelCls}>{t(`ledger.defaults.${key}`, key)}</label>
                <select value={draft[key] ?? ''} onChange={(e) => setDraft({ [key]: e.target.value })} className={selectCls}>
                  <option value="">{t('ledger.defaults.none', '— none —')}</option>
                  {accountOptions.map((a) => <option key={a.id} value={a.number}>{a.number} · {a.name}</option>)}
                </select>
              </div>
            ))}
          </div>
        </CardContent>
      </Card>

      {/* Category → account */}
      <Card>
        <CardContent className="p-5">
          <h2 className="text-base font-semibold text-heading mb-3">{t('ledger.categoryMap.title', 'Expense category → account')}</h2>
          <div className="space-y-2">
            {(mappings?.categories ?? []).map((c) => (
              <div key={c.id} className="flex items-center gap-3">
                <span className="flex-1 text-sm text-body">{categoryLabel(c as any, t)}</span>
                <select value={draft[categoryKey(c.id)] ?? ''} onChange={(e) => setDraft({ [categoryKey(c.id)]: e.target.value })} className={selectCls} style={{ maxWidth: 320 }}>
                  <option value="">{t('ledger.defaults.none', '— none —')}</option>
                  {accountOptions.filter((a) => a.type === 'expense').map((a) => <option key={a.id} value={a.id}>{a.number} · {a.name}</option>)}
                </select>
              </div>
            ))}
          </div>
        </CardContent>
      </Card>

      </>
      )}

      {/* Chart of accounts */}
      <Card>
        <CardContent className="p-5">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-base font-semibold text-heading">{t('ledger.accounts.title', 'Chart of accounts')}</h2>
            <Button size="sm" onClick={() => setAccountModal({})}><Plus className="w-4 h-4 mr-1" /> {t('ledger.account.addTitle', 'Add account')}</Button>
          </div>
          <Table>
            <TableHead>
              <tr>
                <TableHeaderCell>{t('ledger.account.number', 'Account number')}</TableHeaderCell>
                <TableHeaderCell>{t('ledger.account.name', 'Name')}</TableHeaderCell>
                <TableHeaderCell>{t('ledger.account.type', 'Type')}</TableHeaderCell>
                <TableHeaderCell align="right">{t('common.actions', 'Actions')}</TableHeaderCell>
              </tr>
            </TableHead>
            <TableBody>
              {(accounts ?? []).map((a) => (
                <TableRow key={a.id} className={a.active ? '' : 'opacity-50'}>
                  <TableCell className="tabular-nums font-medium text-heading">{a.number}</TableCell>
                  <TableCell>{a.name}</TableCell>
                  <TableCell className="text-muted">{t(`ledger.accountType.${a.type}`, a.type)}</TableCell>
                  <TableCell>
                    <div className="flex items-center justify-end gap-1">
                      <Button variant="ghost" size="icon-sm" onClick={() => setAccountModal({ account: a })} aria-label={t('common.edit', 'Edit')}><Pencil className="w-4 h-4" /></Button>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        className="text-faint hover:text-danger-text"
                        aria-label={t('common.delete', 'Delete')}
                        onClick={async () => {
                          if (!(await confirm({
                            message: t('ledger.account.confirmDelete', 'Delete account {{number}} "{{name}}"? It can no longer be used for bookings or the export. This cannot be undone.', { number: a.number, name: a.name }) as string,
                            variant: 'danger',
                            confirmLabel: t('ledger.account.deleteAction', 'Delete account') as string,
                          }))) return;
                          delAccount.mutate(a.id);
                        }}
                      >
                        <Trash2 className="w-4 h-4" />
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      {accountModal && <AccountModal account={accountModal.account} onClose={() => setAccountModal(null)} onDone={() => { setAccountModal(null); refetchAll(); }} />}
    </div>
  );
});

ChartOfAccountsManager.displayName = 'ChartOfAccountsManager';

export default ChartOfAccountsManager;
