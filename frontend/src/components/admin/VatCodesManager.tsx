/**
 * VAT-codes manager — the single home for VAT codes + the rate→code /
 * treatment→code maps (Settings → Accounting). Relocated from the
 * Chart-of-accounts page so all VAT config lives in one place.
 *
 * The codes themselves save in their dialog. The two maps are part of the
 * Accounting tab's draft and save with its save bar (see saveCard.ts).
 *
 * NOTE: ledgerService.updateSettings is a PARTIAL merge, so this component saves
 * ONLY the map that changed — ChartOfAccountsManager saves only its account
 * keys, and the two never overwrite each other.
 */
import React, { forwardRef, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Plus, Pencil, Trash2 } from 'lucide-react';
import {
  Button, Card, CardContent, ErrorState, Input, Loading, Modal, useConfirm,
  Table, TableHead, TableBody, TableRow, TableHeaderCell, TableCell,
} from '../common';
import { DecimalInput } from '../common/DecimalInput';
import {
  ledgerService, type LedgerAccount, type VatCode, type VatDirection, type LedgerSettings,
} from '../../services/ledger.service';
import { useMutationWithToast } from '../../hooks';
import { useSaveDraft } from '../../hooks/useSaveDraft';
import { formatRate } from '../../utils/money';
import { useSaveCard, type SaveCardHandle, type SaveCardProps } from './saveCard';

const labelCls = 'block text-xs font-medium text-body mb-1';
const selectCls = 'w-full rounded-md border border-line-strong bg-panel px-3 py-2 text-sm';
const TAX_TREATMENTS = ['domestic', 'reverse_charge_service', 'foreign_vat_non_reclaimable', 'import_goods'];

// Mirror backend ledgerService.rateKey so the map keys we write match the
// lookup at export time (`outputVatMap[rateKey(inv.vat_rate)]`). 8.10 → '8.1',
// 0 → '0', 19 → '19'. Keeping these in sync is what lets a user retype their
// codes to local rates and have the revenue-rate rows follow automatically.
const rateKey = (rate: number | string): string => {
  const n = Number(rate);
  if (!Number.isFinite(n)) return '0';
  return String(Number(n.toFixed(2)));
};

const VatModal: React.FC<{ vat?: VatCode; accounts: LedgerAccount[]; onClose: () => void; onDone: () => void }> = ({ vat, accounts, onClose, onDone }) => {
  const { t } = useTranslation();
  const isEdit = !!vat;
  const [code, setCode] = useState(vat?.code ?? '');
  const [name, setName] = useState(vat?.name ?? '');
  const [rate, setRate] = useState<number>(vat ? Number(vat.rate) : 8.1);
  const [direction, setDirection] = useState<VatDirection>(vat?.direction ?? 'input');
  const [accountId, setAccountId] = useState<number | ''>(vat?.account_id ?? '');
  const save = useMutationWithToast({
    mutationFn: () => {
      const payload = { code, name, rate: Number.isFinite(rate) ? rate : 0, direction, accountId: accountId === '' ? null : Number(accountId) };
      return isEdit ? ledgerService.updateVatCode(vat!.id, payload) : ledgerService.createVatCode(payload);
    },
    successMessage: t('common.saved', 'Saved.'),
    onSuccess: () => onDone(),
    errorMessage: (e: any) => e?.response?.data?.error || e.message || 'Failed',
  });
  return (
    <Modal
      open
      onClose={onClose}
      size="sm"
      title={isEdit ? t('ledger.vat.editTitle', 'Edit VAT code') : t('ledger.vat.addTitle', 'Add VAT code')}
      footer={(
        <>
          <Button variant="outline" onClick={onClose}>{t('common.cancel', 'Cancel')}</Button>
          <Button onClick={() => save.mutate()} disabled={save.isPending || !code || !name}>{save.isPending ? t('common.saving', 'Saving…') : t('common.save', 'Save')}</Button>
        </>
      )}
    >
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <div><label className={labelCls}>{t('ledger.vat.code', 'Code')}</label><Input value={code} onChange={(e) => setCode(e.target.value)} placeholder="VST81" /></div>
            <div><label className={labelCls}>{t('ledger.vat.rate', 'Rate %')}</label><DecimalInput className="input" value={rate} onChange={setRate} /></div>
          </div>
          <div><label className={labelCls}>{t('ledger.vat.name', 'Name')}</label><Input value={name} onChange={(e) => setName(e.target.value)} /></div>
          <div><label className={labelCls}>{t('ledger.vat.direction', 'Direction')}</label>
            <select value={direction} onChange={(e) => setDirection(e.target.value as VatDirection)} className={selectCls}>
              <option value="input">{t('ledger.vatDirection.input', 'Input (Vorsteuer)')}</option>
              <option value="output">{t('ledger.vatDirection.output', 'Output (Umsatzsteuer)')}</option>
            </select>
          </div>
          <div><label className={labelCls}>{t('ledger.vat.account', 'VAT account')}</label>
            <select value={accountId} onChange={(e) => setAccountId(e.target.value ? Number(e.target.value) : '')} className={selectCls}>
              <option value="">{t('ledger.vat.noAccount', '— none —')}</option>
              {accounts.map((a) => <option key={a.id} value={a.id}>{a.number} · {a.name}</option>)}
            </select>
          </div>
        </div>
    </Modal>
  );
};

const MAP_KEYS = ['ledger_vat_map', 'ledger_output_vat_map'] as const;
type MapKey = typeof MAP_KEYS[number];
/** Both maps as one flat draft, so each entry is a field of its own. */
type MapDraft = Record<string, string>;
const entryKey = (map: MapKey, entry: string) => `${map}:${entry}`;
const flatten = (settings: LedgerSettings): MapDraft => Object.fromEntries(
  MAP_KEYS.flatMap((map) => Object.entries(settings[map] || {}).map(([entry, code]) => [entryKey(map, entry), code])));
const mapOf = (draft: MapDraft, map: MapKey): Record<string, string> => Object.fromEntries(
  Object.entries(draft).filter(([k]) => k.startsWith(`${map}:`)).map(([k, code]) => [k.slice(map.length + 1), code]));

export const VatCodesManager = forwardRef<SaveCardHandle, SaveCardProps>(({ onStateChange }, ref) => {
  const { t } = useTranslation();
  const confirm = useConfirm();
  const qc = useQueryClient();
  const [vatModal, setVatModal] = useState<{ vat?: VatCode } | null>(null);
  const [presetCountry, setPresetCountry] = useState<'GB' | 'IE'>('GB');

  const { data: accounts } = useQuery({ queryKey: ['ledger-accounts'], queryFn: () => ledgerService.listAccounts() });
  const { data: vatCodes, isLoading: lv } = useQuery({ queryKey: ['ledger-vat-codes'], queryFn: () => ledgerService.listVatCodes() });
  const { data: mappings, isLoading: lm, isRefetching, refetch: refetchMappings } = useQuery({ queryKey: ['ledger-mappings'], queryFn: () => ledgerService.getMappings() });

  const server = useMemo(() => (mappings ? flatten(mappings.settings) : null), [mappings]);
  const { draft: maps, setDraft, edited, isDirty, discard, markSaved } = useSaveDraft<MapDraft>(server);

  const inputVat = useMemo(() => (vatCodes ?? []).filter((v) => v.direction === 'input'), [vatCodes]);
  const outputVat = useMemo(() => (vatCodes ?? []).filter((v) => v.direction === 'output'), [vatCodes]);

  // Revenue-rate rows are DATA-DRIVEN: the distinct rates of the output codes
  // (first-seen order), not a hardcoded Swiss list. Retype a code to a local
  // rate (e.g. 19) and its row appears here automatically; remove the last code
  // at a rate and that row drops. Seeds (8.1/2.6/3.8/0) just produce the same
  // four rows they did before.
  const outputRates = useMemo(() => {
    const seen = new Set<string>();
    const rates: string[] = [];
    for (const v of outputVat) {
      const k = rateKey(v.rate);
      if (!seen.has(k)) { seen.add(k); rates.push(k); }
    }
    return rates;
  }, [outputVat]);

  const refetch = () => { qc.invalidateQueries({ queryKey: ['ledger-vat-codes'] }); qc.invalidateQueries({ queryKey: ['ledger-mappings'] }); };

  const delVat = useMutationWithToast({
    mutationFn: (id: number) => ledgerService.deleteVatCode(id),
    successMessage: t('common.deleted', 'Deleted.'),
    onSuccess: () => refetch(),
    errorMessage: (e: any) => e?.response?.data?.error || e.message || 'Failed',
  });
  const applyPreset = useMutationWithToast({
    mutationFn: (country: 'GB' | 'IE') => ledgerService.applyVatCodePreset(country),
    successMessage: t('ledger.vatCodes.presetApplied', 'VAT code preset applied.'),
    onSuccess: () => {
      refetch();
      qc.invalidateQueries({ queryKey: ['vat-codes'] });
    },
    errorMessage: (e: any) => e?.response?.data?.error || e.message || 'Failed',
  });
  // The tab says "saved" once for all its cards; an error names this one.
  const saveMaps = useMutationWithToast({
    mutationFn: ({ all, sent }: { all: MapDraft; sent: Partial<MapDraft> }) => {
      const patch: Partial<LedgerSettings> = {};
      for (const map of MAP_KEYS) {
        if (Object.keys(sent).some((k) => k.startsWith(`${map}:`))) patch[map] = mapOf(all, map);
      }
      return ledgerService.updateSettings(patch);
    },
    invalidateKeys: [['ledger-mappings']],
    onSuccess: (_res, { sent }) => markSaved(sent),
    errorMessage: (e: any) => `${t('ledger.vatCodes.title', 'VAT codes')}: ${e?.response?.data?.error || e.message || 'Failed'}`,
  });
  useSaveCard(ref, onStateChange, {
    dirty: isDirty,
    saving: saveMaps.isPending,
    save: async () => { if (maps) await saveMaps.mutateAsync({ all: maps, sent: edited }); },
    discard,
  });

  if (lv || lm) return <Loading />;

  return (
    <div className="space-y-6">
      {/* VAT codes table */}
      <Card><CardContent className="p-5">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
          <h2 className="text-base font-semibold text-heading">{t('ledger.vatCodes.title', 'VAT codes')}</h2>
          <div className="flex items-center gap-2">
            <select
              aria-label={t('ledger.vatCodes.presetCountry', 'VAT preset country') as string}
              value={presetCountry}
              onChange={(e) => setPresetCountry(e.target.value as 'GB' | 'IE')}
              className="rounded-md border border-line-strong bg-panel px-2.5 py-1.5 text-xs text-heading"
            >
              <option value="GB">{t('ledger.vatCodes.presetGB', 'UK (20% / 5% / 0%)')}</option>
              <option value="IE">{t('ledger.vatCodes.presetIE', 'Ireland (23% / 13.5% / 9% / 0%)')}</option>
            </select>
            <Button size="sm" variant="secondary" isLoading={applyPreset.isPending} onClick={() => applyPreset.mutate(presetCountry)}>
              {t('ledger.vatCodes.applyPreset', 'Add preset')}
            </Button>
            <Button size="sm" onClick={() => setVatModal({})}><Plus className="w-4 h-4 mr-1" /> {t('ledger.vat.addTitle', 'Add VAT code')}</Button>
          </div>
        </div>
        <Table>
          <TableHead>
            <tr>
              <TableHeaderCell>{t('ledger.vat.code', 'Code')}</TableHeaderCell>
              <TableHeaderCell>{t('ledger.vat.name', 'Name')}</TableHeaderCell>
              <TableHeaderCell align="right">{t('ledger.vat.rate', 'Rate %')}</TableHeaderCell>
              <TableHeaderCell>{t('ledger.vat.direction', 'Direction')}</TableHeaderCell>
              <TableHeaderCell align="right">{t('common.actions', 'Actions')}</TableHeaderCell>
            </tr>
          </TableHead>
          <TableBody>
            {(vatCodes ?? []).map((v) => (
              <TableRow key={v.id} className={v.active ? '' : 'opacity-50'}>
                <TableCell className="font-medium text-heading">{v.code}</TableCell>
                <TableCell>{v.name}</TableCell>
                <TableCell align="right">{formatRate(v.rate)}</TableCell>
                <TableCell className="text-muted">{t(`ledger.vatDirection.${v.direction}`, v.direction)}</TableCell>
                <TableCell>
                  <div className="flex items-center justify-end gap-1">
                    <Button variant="ghost" size="icon-sm" onClick={() => setVatModal({ vat: v })} aria-label={t('common.edit', 'Edit')}><Pencil className="w-4 h-4" /></Button>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      className="text-faint hover:text-danger-text"
                      aria-label={t('common.delete', 'Delete')}
                      onClick={async () => {
                        if (!(await confirm({
                          message: t('ledger.vat.confirmDelete', 'Delete VAT code "{{code}}"? It can no longer be picked for new documents. This cannot be undone.', { code: v.code }) as string,
                          variant: 'danger',
                          confirmLabel: t('ledger.vat.deleteAction', 'Delete VAT code') as string,
                        }))) return;
                        delVat.mutate(v.id);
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
      </CardContent></Card>

      {/* Rate→code + treatment→code maps */}
      <Card><CardContent className="p-5">
        {!maps ? <ErrorState size="inline" onRetry={() => refetchMappings()} retrying={isRefetching} /> : (
        <>
        <h3 className="text-sm font-semibold text-heading mb-2">{t('ledger.outputVatMap.title', 'VAT code by revenue rate')}</h3>
        {outputRates.length === 0 ? (
          <p className="text-xs text-muted">{t('ledger.outputVatMap.empty', 'Add output VAT codes above to configure a code per revenue rate.')}</p>
        ) : (
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            {outputRates.map((rate) => (
              <div key={rate}>
                <label className={labelCls}>{rate}%</label>
                <select value={maps[entryKey('ledger_output_vat_map', rate)] ?? ''} onChange={(e) => setDraft({ [entryKey('ledger_output_vat_map', rate)]: e.target.value })} className={selectCls}>
                  <option value="">{t('ledger.defaults.none', '— none —')}</option>
                  {outputVat.filter((v) => rateKey(v.rate) === rate).map((v) => <option key={v.id} value={v.code}>{v.code}</option>)}
                </select>
              </div>
            ))}
          </div>
        )}

        <h3 className="text-sm font-semibold text-heading mt-5 mb-2">{t('ledger.vatMap.title', 'VAT code by tax treatment (costs)')}</h3>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {TAX_TREATMENTS.map((tt) => (
            <div key={tt}>
              <label className={labelCls}>{t(`accounting.taxTreatment.${tt}`, tt)}</label>
              <select value={maps[entryKey('ledger_vat_map', tt)] ?? ''} onChange={(e) => setDraft({ [entryKey('ledger_vat_map', tt)]: e.target.value })} className={selectCls}>
                <option value="">{t('ledger.defaults.none', '— none —')}</option>
                {inputVat.map((v) => <option key={v.id} value={v.code}>{v.code} · {v.name}</option>)}
              </select>
            </div>
          ))}
        </div>
        </>
        )}
      </CardContent></Card>

      {vatModal && <VatModal vat={vatModal.vat} accounts={accounts ?? []} onClose={() => setVatModal(null)} onDone={() => { setVatModal(null); refetch(); }} />}
    </div>
  );
});

VatCodesManager.displayName = 'VatCodesManager';
