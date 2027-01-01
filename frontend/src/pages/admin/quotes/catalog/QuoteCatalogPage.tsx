import { CrmProductFields, type Surcharge } from '../../../../features/album-products/CrmProductFields';
/**
 * Quote catalogue & templates (#1451). Six tabs:
 *   Services     — the catalogue items (the existing line-item presets)
 *   Factors      — pricing factors attached to services (#2440)
 *   Packages     — bundles of catalogue items
 *   Promotions   — named discounts ("Vereinsrabatt −300 CHF", "−10 %")
 *   Text blocks  — reusable intro / scope / closing texts with {{placeholders}}
 *   Templates    — quote templates (edited on their own page)
 * Archived and draft entries are always listed; nothing is hard-deleted.
 */
import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, Pencil, Plus, X } from 'lucide-react';
import { toast } from 'react-toastify';
import { Button, Card, Input, Loading, LocalizedDateInput } from '../../../../components/common';
import { DecimalInput } from '../../../../components/common/DecimalInput';
import { quotesService, type LineItemPreset } from '../../../../services/quotes.service';
import { vatCodesService } from '../../../../services/vatCodes.service';
import {
  quoteCatalogService,
  type PricingFactor, type QuotePackage, type QuotePromotion, type QuoteTextBlock, type TextBlockKind,
} from '../../../../services/quoteCatalog.service';
import { formatMoneyMinor, formatRate } from '../../../../utils/money';
import { PermissionGate } from '../../../../components/admin/PermissionGate';
import { useLocalizedDate } from '../../../../hooks/useLocalizedDate';
import { PricingFactorsTab } from './PricingFactorsTab';
import { useFeatureEnabled } from '../../../../contexts/FeatureFlagsContext';
import type { BoundTo, LineUnit, PriceMode } from '../../../../utils/lineItemTotals';
import { bookingService } from '../../../../services/booking.service';
import { effectiveDeposit } from '../../../../features/booking/effectiveDeposit';
import {
  CURRENCIES, LANGUAGES, UNITS, errorText, inputCls, labelCls, selectCls, toMinor,
} from './shared';
import { ReorderButtons } from './ReorderButtons';

type Tab = 'services' | 'factors' | 'packages' | 'promotions' | 'textBlocks' | 'templates';
const TABS: Tab[] = ['services', 'factors', 'packages', 'promotions', 'textBlocks', 'templates'];
const TEXT_BLOCK_KINDS: TextBlockKind[] = ['intro', 'scope', 'note', 'closing', 'terms'];
// Mirrors backend utils/placeholders QUOTE_PLACEHOLDERS.
const PLACEHOLDERS = [
  'customer_name', 'customer_company', 'event_name', 'event_date', 'quote_number', 'valid_until',
  'business_name', 'hours', 'days', 'hourly_rate', 'day_rate',
];


const ArchivedBadge: React.FC = () => {
  const { t } = useTranslation();
  return (
    <span className="ml-2 rounded bg-fill px-1.5 py-0.5 text-[11px] text-body">
      {t('quotes.catalog.archived', 'Archived')}
    </span>
  );
};

function swappedIds<T extends { id: number }>(rows: T[], idx: number, dir: -1 | 1): number[] | null {
  const other = idx + dir;
  if (other < 0 || other >= rows.length) return null;
  const next = [...rows];
  [next[idx], next[other]] = [next[other], next[idx]];
  return next.map((r) => r.id);
}

const RowActions: React.FC<{ active: boolean; onEdit: () => void; onArchive: () => void; onRestore: () => void }> = ({
  active, onEdit, onArchive, onRestore,
}) => {
  const { t } = useTranslation();
  // Writes need quotes.manage (the routes refuse them otherwise); admins with
  // only quotes.view see the catalogue read-only.
  return (
    <PermissionGate permission="quotes.manage">
      <div className="flex justify-end gap-2">
        <Button variant="outline" size="sm" onClick={onEdit}><Pencil className="w-3.5 h-3.5 mr-1" />{t('common.edit', 'Edit')}</Button>
        {active
          ? <Button variant="outline" size="sm" onClick={onArchive}>{t('quotes.catalog.archive', 'Archive')}</Button>
          : <Button variant="outline" size="sm" onClick={onRestore}>{t('quotes.catalog.restore', 'Restore')}</Button>}
      </div>
    </PermissionGate>
  );
};

// ---------------------------------------------------------------------
// Services (catalogue items)
// ---------------------------------------------------------------------

interface ServiceForm {
  productId?: string | null; productSurcharges?: Surcharge[];
  id?: number;
  name: string;
  description: string;
  unitPrice: number;
  currency: string;
  quantityDefault: number;
  unit: LineUnit | '';
  priceMode: PriceMode;
  pinnedRate: number;
  category: string;
  detailsText: string;
  /** Output VAT code ('' = none); print sales and album product orders bill with it. */
  vatCode: string;
  /** Pricing factors attached to the service (#2440). */
  factorIds: number[];
  /** Services offered as options under this one (migration 371). */
  optionPresetIds: number[];
  /** The list as loaded: a save sends the options only when they changed. */
  loadedOptionPresetIds?: number[];
  /** Client booking (#2440): on the public page, and the slot length. */
  bookable: boolean;
  bookingDurationMinutes: number;
  bookingDurationFactorId: number | null;
  /** Part 3: deposit at booking, and when a gallery from the booking opens. */
  bookingDepositType: 'none' | 'percent' | 'fixed';
  bookingDepositPercent: number;
  bookingDepositAmount: number;
  galleryUnlock: 'full_payment' | 'deposit' | 'off';
}

const emptyService: ServiceForm = {
  name: '', description: '', unitPrice: NaN, currency: 'CHF', quantityDefault: 1, unit: '', priceMode: 'fixed',
  pinnedRate: NaN, category: '', detailsText: '', vatCode: '', factorIds: [], optionPresetIds: [],
  bookable: false, bookingDurationMinutes: 60, bookingDurationFactorId: null,
  bookingDepositType: 'none', bookingDepositPercent: NaN, bookingDepositAmount: NaN, galleryUnlock: 'full_payment',
};

/** Which pricing factors a service uses, in the order they were ticked (#2440). */
const ServiceFactorPicker: React.FC<{
  factors: PricingFactor[];
  selected: number[];
  onChange: (ids: number[]) => void;
}> = ({ factors, selected, onChange }) => {
  const { t } = useTranslation();
  return (
    <fieldset className="md:col-span-2">
      <legend className={labelCls}>{t('quotes.factors.onService', 'Pricing factors')}</legend>
      {factors.length === 0 ? (
        <p className="text-xs text-muted">
          {t('quotes.factors.noneForCurrency', 'No pricing factors in this currency yet. Add them on the Pricing factors tab.')}
        </p>
      ) : (
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          {factors.map((f) => (
            <label key={f.id} className="flex items-center gap-2 text-sm text-body">
              <input type="checkbox" checked={selected.includes(f.id)}
                onChange={(e) => onChange(e.target.checked ? [...selected, f.id] : selected.filter((id) => id !== f.id))} />
              {f.name}
            </label>
          ))}
        </div>
      )}
      <p className="mt-1 text-xs text-muted">
        {t('quotes.factors.onServiceHint', 'Adding this service to a quote then asks for these values and prices it from them.')}
      </p>
    </fieldset>
  );
};

/** A service offers at most this many options (backend quoteService MAX_SERVICE_OPTIONS). */
const MAX_OPTIONS = 20;

/**
 * Which other services this one offers as options (migration 371): in the
 * quote and invoice editor each becomes a checkbox on the line, and a tick
 * adds it as a sub-line whose price adds to the line's own.
 */
const ServiceOptionPicker: React.FC<{
  candidates: LineItemPreset[];
  selected: number[];
  /** Names of ticked options that no longer fit (archived, another currency, not a fixed price). */
  dropped: string[];
  onChange: (ids: number[]) => void;
}> = ({ candidates, selected, dropped, onChange }) => {
  const { t } = useTranslation();
  return (
    <fieldset className="md:col-span-2">
      <legend className={labelCls}>{t('quotes.catalog.options.legend', 'Options')}</legend>
      {candidates.length === 0 ? (
        <p className="text-xs text-muted">
          {t('quotes.catalog.options.none', 'No other fixed-price services in this currency yet.')}
        </p>
      ) : (
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          {candidates.map((p) => (
            <label key={p.id} className="flex items-center gap-2 text-sm text-body">
              <input type="checkbox" checked={selected.includes(p.id)}
                // At most MAX_OPTIONS (the server's cap): further boxes wait until one is unticked.
                disabled={!selected.includes(p.id) && selected.length >= MAX_OPTIONS}
                onChange={(e) => onChange(e.target.checked ? [...selected, p.id] : selected.filter((id) => id !== p.id))} />
              {p.name}
              <span className="text-xs text-muted tabular-nums">{formatMoneyMinor(Number(p.unitPriceMinor || 0), p.currency)}</span>
            </label>
          ))}
        </div>
      )}
      {dropped.length > 0 && (
        <p className="mt-1 text-xs text-warning-text">
          {t('quotes.catalog.options.dropped', {
            count: dropped.length,
            names: dropped.join(', '),
            defaultValue: 'No longer fits as an option and is removed on save: {{names}}',
            defaultValue_other: 'No longer fit as options and are removed on save: {{names}}',
          })}
        </p>
      )}
      <p className="mt-1 text-xs text-muted">
        {t('quotes.catalog.options.hint', 'In the quote and invoice editor, each option is a checkbox on this service\'s line. Ticking it adds the option as a sub-line, and its price is added to the line\'s own price. Archiving a service, or changing its currency or price type, removes it from these lists; restoring it does not add it back. Services with an album product or pricing factors cannot be options. At most {{max}} options.', { max: MAX_OPTIONS })}
      </p>
    </fieldset>
  );
};

const ServicesTab: React.FC = () => {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { data, isLoading } = useQuery({
    queryKey: ['line-item-presets', 'all'],
    queryFn: () => quotesService.listLineItemPresets({ includeInactive: true }),
  });
  const { data: factors = [] } = useQuery({
    queryKey: ['quote-catalog', 'factors', 'all'],
    queryFn: () => quoteCatalogService.listFactors(),
  });
  // The active output VAT codes (same list and cache as the document editors' VatRateSelect).
  const { data: vatCodes = [] } = useQuery({
    queryKey: ['vat-codes', 'output'],
    queryFn: () => vatCodesService.listOutput(),
    staleTime: 5 * 60 * 1000,
  });
  const [form, setForm] = useState<ServiceForm | null>(null);
  const [reordering, setReordering] = useState(false);
  const bookingOn = useFeatureEnabled('calendarBooking');
  // Stripe's smallest charge per currency, for the deposit hint.
  const { data: bookingSettings } = useQuery({
    queryKey: ['booking-settings'],
    queryFn: () => bookingService.getSettings(),
    enabled: bookingOn,
  });
  const depositMinimum = form ? (bookingSettings?.depositMinimumsMinor?.[(form.currency || '').toUpperCase()] ?? 0) : 0;
  // The deposit charged at the base price (one unit), as the booking computes it.
  const baseMinor = form && Number.isFinite(form.unitPrice) ? Math.round(form.unitPrice * 100 * (form.quantityDefault || 1)) : NaN;
  const depositAtBase = form && Number.isFinite(baseMinor) ? effectiveDeposit(form.bookingDepositType, {
    percent: form.bookingDepositPercent, fixedMinor: Math.round(form.bookingDepositAmount * 100), estimateMinor: baseMinor, minimumMinor: depositMinimum, currency: form.currency,
  }) : null;

  const refresh = () => qc.invalidateQueries({ queryKey: ['line-item-presets'] });
  const presets = data?.presets || [];
  // Services that can be an option of the one being edited: another active
  // fixed-price service in its currency. A ticked one that no longer is shows
  // in the picker's warning and is left out on save, as the server would
  // refuse it.
  const fitsAsOption = (p: LineItemPreset, currency: string) => p.isActive
    && (p.priceMode || 'fixed') === 'fixed'
    && !p.productId
    && !(p.factorIds?.length)
    && String(p.currency || '').toUpperCase() === String(currency || '').toUpperCase();
  const optionCandidates = form ? presets.filter((p) => p.id !== form.id && fitsAsOption(p, form.currency)) : [];

  const edit = (p: LineItemPreset) => setForm({
    id: p.id,
    productId: p.productId, productSurcharges: p.productSurcharges,
    name: p.name,
    description: p.description || '',
    unitPrice: Number(p.unitPriceMinor || 0) / 100,
    currency: p.currency || 'CHF',
    quantityDefault: Number(p.quantityDefault) || 1,
    unit: p.unit || '',
    priceMode: p.priceMode || 'fixed',
    pinnedRate: p.pinnedRateMinor != null ? p.pinnedRateMinor / 100 : NaN,
    category: p.category || '',
    detailsText: p.detailsText || '',
    vatCode: p.vatCode || '',
    factorIds: p.factorIds || [],
    optionPresetIds: p.optionPresetIds || [],
    loadedOptionPresetIds: p.optionPresetIds || [],
    bookable: Boolean(p.bookable),
    bookingDurationMinutes: p.bookingDurationMinutes ?? 60,
    bookingDurationFactorId: p.bookingDurationFactorId ?? null,
    bookingDepositType: p.bookingDepositType || 'none',
    bookingDepositPercent: p.bookingDepositPercent ?? NaN,
    bookingDepositAmount: p.bookingDepositMinor != null ? p.bookingDepositMinor / 100 : NaN,
    galleryUnlock: p.galleryUnlock || 'full_payment',
  });

  const save = async () => {
    if (!form || !form.name.trim()) return;
    const keptOptions = form.optionPresetIds.filter((id) => optionCandidates.some((p) => p.id === id));
    const loaded = form.loadedOptionPresetIds;
    const optionsChanged = !loaded || loaded.length !== keptOptions.length || loaded.some((id, i) => id !== keptOptions[i]);
    const rateBased = form.priceMode !== 'fixed';
    const payload = {
      productId: form.productId || null, productSurcharges: form.productSurcharges || [],
      name: form.name.trim(),
      description: form.description,
      unitPriceMinor: rateBased ? 0 : toMinor(form.unitPrice),
      currency: form.currency,
      quantityDefault: form.quantityDefault || 1,
      unit: form.unit || null,
      priceMode: form.priceMode,
      pinnedRateMinor: rateBased && Number.isFinite(form.pinnedRate) ? toMinor(form.pinnedRate) : null,
      category: form.category || null,
      detailsText: form.detailsText || null,
      vatCode: form.vatCode || null,
      // Only factors in the service's currency: after a currency change the
      // others are no longer listed, so they must not be sent either. A
      // factor not loaded (yet) is sent as it is; the server checks it.
      factorIds: form.productId ? [] : form.factorIds.filter((id) => {
        const factor = factors.find((f) => f.id === id);
        return !factor || factor.currency === form.currency;
      }),
      // Options must be fitting services (the server checks it too); one that
      // no longer fits is dropped, not sent. Sent only when the ticks changed
      // or one is dropped, so an unrelated edit never writes over a list
      // another admin changed since this form loaded.
      // With the list it loaded, so the server refuses the save when another
      // admin changed the options in between, instead of writing over them.
      ...(optionsChanged ? { optionPresetIds: keptOptions, expectedOptionPresetIds: loaded || [] } : {}),
      ...(bookingOn ? {
        bookable: form.bookable,
        bookingDurationMinutes: form.bookingDurationMinutes || 60,
        // Only a factor the service still has can set the slot length.
        bookingDurationFactorId: form.bookingDurationFactorId && form.factorIds.includes(form.bookingDurationFactorId)
          ? form.bookingDurationFactorId : null,
        bookingDepositType: form.bookingDepositType,
        bookingDepositPercent: form.bookingDepositType === 'percent' && Number.isFinite(form.bookingDepositPercent) ? form.bookingDepositPercent : null,
        bookingDepositMinor: form.bookingDepositType === 'fixed' && Number.isFinite(form.bookingDepositAmount) ? toMinor(form.bookingDepositAmount) : null,
        galleryUnlock: form.galleryUnlock,
      } : {}),
    };
    try {
      if (form.id) await quotesService.updateLineItemPreset(form.id, payload);
      else await quotesService.createLineItemPreset(payload);
      setForm(null);
      refresh();
      toast.success(t('quotes.catalog.savedToast', 'Saved.'));
    } catch (err) {
      toast.error(errorText(err));
      // An option changed since this list loaded: reload it, so the form shows
      // which option no longer fits instead of resending the same choice.
      const code = (err as { response?: { data?: { code?: string } } })?.response?.data?.code;
      if (code === 'PRESET_OPTION_INVALID') refresh();
      // Another admin changed the options since this form loaded: take the
      // current list into the form (the server's toast says so) and keep
      // every other field as typed, so the admin checks the ticks and saves.
      if (code === 'PRESET_OPTIONS_CHANGED' && form.id) {
        try {
          const latest = (await quotesService.listLineItemPresets({ includeInactive: true })).presets
            .find((p) => p.id === form.id)?.optionPresetIds || [];
          setForm((f) => (f ? { ...f, optionPresetIds: latest, loadedOptionPresetIds: latest } : f));
        } catch { /* the list reload below shows the current state either way */ }
        refresh();
      }
    }
  };

  const setActive = async (p: LineItemPreset, isActive: boolean) => {
    try {
      if (isActive) await quotesService.updateLineItemPreset(p.id, { isActive: true });
      else await quotesService.archiveLineItemPreset(p.id);
      refresh();
    } catch (err) {
      toast.error(errorText(err));
    }
  };

  const reorder = async (idx: number, dir: -1 | 1) => {
    const ids = swappedIds(presets, idx, dir);
    if (!ids) return;
    setReordering(true);
    try {
      await quotesService.reorderLineItemPresets(ids);
      await refresh();
    } catch (err) {
      toast.error(errorText(err));
    } finally {
      setReordering(false);
    }
  };

  if (isLoading) return <Loading />;

  const priceLabel = (p: LineItemPreset) => {
    if (p.priceMode === 'hour' || p.priceMode === 'day') {
      const per = p.priceMode === 'hour' ? t('quotes.catalog.perHour', 'per hour') : t('quotes.catalog.perDay', 'per day');
      return p.pinnedRateMinor != null
        ? `${formatMoneyMinor(p.pinnedRateMinor, p.currency)} ${per}`
        : `${t('quotes.catalog.rateFromChain', 'Customer / default rate')} ${per}`;
    }
    return formatMoneyMinor(Number(p.unitPriceMinor || 0), p.currency);
  };

  return (
    <div className="space-y-4">
      <div className="flex justify-between items-center">
        <p className="text-sm text-soft">
          {t('quotes.catalog.servicesIntro', 'Your services with a fixed price or priced by the hour / day. They appear in the "Add from preset" list of the quote and invoice editor, and in packages.')}
        </p>
        <PermissionGate permission="quotes.manage">
          <Button onClick={() => setForm({ ...emptyService })}><Plus className="w-4 h-4 mr-1" />{t('quotes.catalog.newService', 'New service')}</Button>
        </PermissionGate>
      </div>

      {form && (
        <Card padding="lg">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <Input label={t('quotes.catalog.field.name', 'Name') as string} value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })} />
            <Input label={t('quotes.catalog.field.category', 'Category') as string} value={form.category}
              onChange={(e) => setForm({ ...form, category: e.target.value })} />
            <div>
              <label htmlFor="service-price-mode" className={labelCls}>{t('quotes.catalog.field.priceMode', 'Price')}</label>
              <select id="service-price-mode" className={selectCls} value={form.priceMode}
                onChange={(e) => {
                  const priceMode = e.target.value as PriceMode;
                  setForm({ ...form, priceMode, unit: priceMode === 'fixed' ? form.unit : priceMode });
                }}>
                <option value="fixed">{t('quotes.catalog.priceMode.fixed', 'Fixed price')}</option>
                <option value="hour">{t('quotes.catalog.priceMode.hour', 'Per hour (rate)')}</option>
                <option value="day">{t('quotes.catalog.priceMode.day', 'Per day (rate)')}</option>
              </select>
            </div>
            {form.priceMode === 'fixed' && <CrmProductFields productId={form.productId || null} surcharges={form.productSurcharges || []} onChange={(productId, productSurcharges) => setForm({ ...form, productId, productSurcharges })} />}
            {form.priceMode === 'fixed' ? (
              <div>
                <label htmlFor="service-unit-price" className={labelCls}>{t('quotes.catalog.field.unitPrice', 'Unit price')}</label>
                <DecimalInput id="service-unit-price" className={inputCls} value={form.unitPrice} fractionDigits={2}
                  onChange={(n) => setForm({ ...form, unitPrice: n })} />
              </div>
            ) : (
              <div>
                <label htmlFor="service-pinned-rate" className={labelCls}>{t('quotes.catalog.field.pinnedRate', 'Own rate (optional)')}</label>
                <DecimalInput id="service-pinned-rate" className={inputCls} value={form.pinnedRate} fractionDigits={2}
                  onChange={(n) => setForm({ ...form, pinnedRate: n })} />
                <p className="mt-1 text-xs text-muted">
                  {t('quotes.catalog.field.pinnedRateHint', 'Leave blank to use the customer\'s rate, or the default rate from Settings → Accounting.')}
                </p>
              </div>
            )}
            <div>
              <label htmlFor="service-currency" className={labelCls}>{t('quotes.field.currency', 'Currency')}</label>
              <select id="service-currency" className={selectCls} value={form.currency}
                onChange={(e) => setForm({ ...form, currency: e.target.value })}>
                {CURRENCIES.map((c) => <option key={c}>{c}</option>)}
              </select>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label htmlFor="service-quantity" className={labelCls}>{t('quotes.catalog.field.quantityDefault', 'Default quantity')}</label>
                <DecimalInput id="service-quantity" className={inputCls} value={form.quantityDefault}
                  onChange={(n) => setForm({ ...form, quantityDefault: Number.isFinite(n) ? n : 1 })} />
              </div>
              <div>
                <label htmlFor="service-unit" className={labelCls}>{t('crm.lineItems.unitLabel', 'Unit')}</label>
                <select id="service-unit" className={selectCls} value={form.unit}
                  onChange={(e) => setForm({ ...form, unit: e.target.value as LineUnit | '' })}>
                  <option value="">{t('crm.lineItems.unitNone', '—')}</option>
                  {UNITS.map((u) => <option key={u} value={u}>{t(`crm.lineItems.unitOption.${u}`, u)}</option>)}
                </select>
              </div>
            </div>
            {/* Shown once output VAT codes exist (Settings → Accounting), or to keep a stored one visible. */}
            {(vatCodes.length > 0 || form.vatCode) && (
              <div>
                <label htmlFor="service-vat-code" className={labelCls}>{t('quotes.catalog.field.vatCode', 'Output VAT code')}</label>
                <select id="service-vat-code" className={selectCls} value={form.vatCode}
                  onChange={(e) => setForm({ ...form, vatCode: e.target.value })}>
                  <option value="">{t('quotes.catalog.field.vatCodeNone', 'None')}</option>
                  {form.vatCode && !vatCodes.some((c) => c.code === form.vatCode) && (
                    <option value={form.vatCode}>
                      {t('quotes.catalog.field.vatCodeMissing', '{{code}} (not configured)', { code: form.vatCode })}
                    </option>
                  )}
                  {vatCodes.map((c) => (
                    <option key={c.id} value={c.code}>{c.name} ({formatRate(c.rate)}%)</option>
                  ))}
                </select>
                <p className="mt-1 text-xs text-muted">
                  {t('quotes.catalog.field.vatCodeHint', 'Needed when print sales or album product orders bill this service. Quotes and invoices you write use the VAT rate chosen on the document.')}
                </p>
              </div>
            )}
            <div className="md:col-span-2">
              <label htmlFor="service-description" className={labelCls}>{t('quotes.catalog.field.description', 'Description')}</label>
              <textarea id="service-description" rows={2} className={inputCls} value={form.description}
                onChange={(e) => setForm({ ...form, description: e.target.value })} />
            </div>
            <div className="md:col-span-2">
              <label htmlFor="service-details" className={labelCls}>{t('quotes.catalog.field.detailsText', 'Notes under the line')}</label>
              <textarea id="service-details" rows={2} className={inputCls} value={form.detailsText}
                onChange={(e) => setForm({ ...form, detailsText: e.target.value })} />
            </div>
            {bookingOn && (
              <fieldset className="md:col-span-2 grid grid-cols-1 md:grid-cols-3 gap-3 items-end">
                <legend className={labelCls}>{t('booking.service.legend', 'Online booking')}</legend>
                <label className="flex items-center gap-2 text-sm text-body pb-2">
                  <input type="checkbox" checked={form.bookable} onChange={(e) => setForm({ ...form, bookable: e.target.checked })} />
                  {t('booking.service.bookable', 'Clients can book this online')}
                </label>
                {form.bookable && (
                  <>
                    <div>
                      <label htmlFor="service-duration-factor" className={labelCls}>{t('booking.service.durationFrom', 'Slot length')}</label>
                      <select id="service-duration-factor" className={selectCls} value={form.bookingDurationFactorId ?? ''}
                        onChange={(e) => setForm({ ...form, bookingDurationFactorId: e.target.value ? Number(e.target.value) : null })}>
                        <option value="">{t('booking.service.durationFixed', 'Fixed length')}</option>
                        {factors.filter((f) => f.inputType === 'number' && form.factorIds.includes(f.id)).map((f) => (
                          <option key={f.id} value={f.id}>{t('booking.service.durationFromFactor', 'From "{{name}}" (hours)', { name: f.name })}</option>
                        ))}
                      </select>
                    </div>
                    {!form.bookingDurationFactorId && (
                      <div>
                        <label htmlFor="service-duration" className={labelCls}>{t('booking.service.durationMinutes', 'Length (minutes)')}</label>
                        <DecimalInput id="service-duration" className={inputCls} value={form.bookingDurationMinutes} fractionDigits={0}
                          onChange={(n) => setForm({ ...form, bookingDurationMinutes: Number.isFinite(n) ? Math.round(n) : 60 })} />
                      </div>
                    )}
                    <div>
                      <label htmlFor="service-deposit-type" className={labelCls}>{t('booking.service.deposit', 'Deposit at booking')}</label>
                      <select id="service-deposit-type" className={selectCls} value={form.bookingDepositType}
                        onChange={(e) => setForm({ ...form, bookingDepositType: e.target.value as ServiceForm['bookingDepositType'] })}>
                        <option value="none">{t('booking.service.depositNone', 'None')}</option>
                        <option value="percent">{t('booking.service.depositPercent', 'Percent of the estimate')}</option>
                        <option value="fixed">{t('booking.service.depositFixed', 'Fixed amount')}</option>
                      </select>
                    </div>
                    {form.bookingDepositType === 'percent' && (
                      <div>
                        <label htmlFor="service-deposit-percent" className={labelCls}>{t('quotes.factors.field.percent', 'Percent')}</label>
                        <DecimalInput id="service-deposit-percent" className={inputCls} value={form.bookingDepositPercent} fractionDigits={2}
                          onChange={(n) => setForm({ ...form, bookingDepositPercent: n })} />
                      </div>
                    )}
                    {form.bookingDepositType === 'fixed' && (
                      <div>
                        <label htmlFor="service-deposit-amount" className={labelCls}>{t('quotes.factors.field.amount', 'Amount')}</label>
                        <DecimalInput id="service-deposit-amount" className={inputCls} value={form.bookingDepositAmount} fractionDigits={2}
                          onChange={(n) => setForm({ ...form, bookingDepositAmount: n })} />
                      </div>
                    )}
                    <div>
                      <label htmlFor="service-gallery-unlock" className={labelCls}>{t('booking.service.galleryUnlock', 'Gallery opens')}</label>
                      <select id="service-gallery-unlock" className={selectCls} value={form.galleryUnlock}
                        onChange={(e) => setForm({ ...form, galleryUnlock: e.target.value as ServiceForm['galleryUnlock'] })}>
                        <option value="full_payment">{t('booking.service.unlockFull', 'When every invoice is paid')}</option>
                        <option value="deposit">{t('booking.service.unlockDeposit', 'Once the deposit is paid')}</option>
                        <option value="off">{t('booking.service.unlockOff', 'Right away')}</option>
                      </select>
                    </div>
                    {form.galleryUnlock === 'full_payment' && (
                      <p className="md:col-span-3 text-xs text-muted">
                        {t('booking.service.unlockFullHint', 'Counts the invoices of the deal in PicPeak. If you invoice elsewhere, choose "Right away" or open the gallery by hand under CRM → Bookings.')}
                      </p>
                    )}
                    {form.bookingDepositType !== 'none' && (
                      <p className="md:col-span-3 text-xs text-muted">
                        {t('booking.service.depositHint', 'Paid by card through the Stripe account under Settings → Payments. Without Stripe set up, requests come in without a deposit.')}
                        {depositMinimum > 0 && ` ${t('booking.service.depositMinimum', 'Stripe charges at least {{amount}}: a smaller deposit is raised to that, at most to the estimate, and an estimate below it takes no deposit.', { amount: formatMoneyMinor(depositMinimum, form.currency) })}`}
                        {depositAtBase != null && ` ${t('booking.service.depositAtBase', 'At the base price of {{price}}, the client pays {{amount}}.', {
                          price: formatMoneyMinor(baseMinor, form.currency), amount: formatMoneyMinor(depositAtBase, form.currency),
                        })}`}
                      </p>
                    )}
                  </>
                )}
              </fieldset>
            )}
            <ServiceOptionPicker
              candidates={optionCandidates}
              selected={form.optionPresetIds}
              dropped={form.optionPresetIds
                .filter((id) => !optionCandidates.some((p) => p.id === id))
                .map((id) => presets.find((p) => p.id === id)?.name
                  || t('quotes.catalog.options.missing', 'Service #{{id}}', { id }))}
              onChange={(optionPresetIds) => setForm({ ...form, optionPresetIds })}
            />
            {!form.productId && (
              <ServiceFactorPicker
                factors={factors.filter((f) => f.currency === form.currency && (f.isActive || form.factorIds.includes(f.id)))}
                selected={form.factorIds}
                onChange={(factorIds) => setForm({ ...form, factorIds })}
              />
            )}
          </div>
          <div className="mt-4 flex justify-end gap-2">
            <Button variant="outline" onClick={() => setForm(null)}>{t('common.cancel', 'Cancel')}</Button>
            <Button onClick={save} disabled={!form.name.trim()}>{t('common.save', 'Save')}</Button>
          </div>
        </Card>
      )}

      <Card padding="lg">
        {presets.length === 0 ? (
          <p className="text-sm text-muted">{t('quotes.catalog.emptyServices', 'No services yet.')}</p>
        ) : (
          <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <tbody>
              {presets.map((p, idx) => (
                <tr key={p.id} className={`border-b border-line-faint ${p.isActive ? '' : 'opacity-60'}`}>
                  <td className="py-2">
                    <span className="font-medium">{p.name}</span>
                    {!p.isActive && <ArchivedBadge />}
                    {(p.category || p.vatCode) && (
                      <div className="text-xs text-muted">
                        {p.category}
                        {p.category && p.vatCode && ' · '}
                        {p.vatCode && t('quotes.catalog.vatCodeBadge', 'VAT: {{code}}', { code: p.vatCode })}
                      </div>
                    )}
                    {(p.factorIds?.length ?? 0) > 0 && (
                      <div className="text-xs text-muted">
                        {t('quotes.factors.attachedCount', '{{count}} pricing factors', { count: p.factorIds!.length })}
                      </div>
                    )}
                    {(p.optionPresetIds?.length ?? 0) > 0 && (
                      <div className="text-xs text-muted">
                        {t('quotes.catalog.options.count', 'Options: {{names}}', {
                          names: p.optionPresetIds!.map((id) => {
                            const option = presets.find((o) => o.id === id);
                            if (!option) return t('quotes.catalog.options.missing', 'Service #{{id}}', { id });
                            return fitsAsOption(option, p.currency)
                              ? option.name
                              : t('quotes.catalog.options.noLongerFits', '{{name}} (no longer fits)', { name: option.name });
                          }).join(', '),
                        })}
                      </div>
                    )}
                  </td>
                  <td className="py-2 text-right tabular-nums">{priceLabel(p)}</td>
                  <td className="py-2">
                    <div className="flex flex-wrap justify-end items-center gap-2">
                      <ReorderButtons
                        name={p.name}
                        canMoveUp={idx > 0}
                        canMoveDown={idx < presets.length - 1}
                        disabled={reordering}
                        onMoveUp={() => reorder(idx, -1)}
                        onMoveDown={() => reorder(idx, 1)}
                      />
                      <RowActions active={p.isActive} onEdit={() => edit(p)}
                        onArchive={() => setActive(p, false)} onRestore={() => setActive(p, true)} />
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        )}
      </Card>
    </div>
  );
};

// ---------------------------------------------------------------------
// Packages
// ---------------------------------------------------------------------

interface PackageForm {
  id?: number;
  name: string;
  description: string;
  currency: string;
  pricingMode: 'sum' | 'fixed';
  fixedPrice: number;
  items: Array<{ presetId: number; quantity: number; boundTo: BoundTo | '' }>;
}

const PackagesTab: React.FC = () => {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { data: packages = [], isLoading } = useQuery({
    queryKey: ['quote-catalog', 'packages', 'all'],
    queryFn: () => quoteCatalogService.listPackages(),
  });
  const { data: presetData } = useQuery({
    queryKey: ['line-item-presets'],
    queryFn: () => quotesService.listLineItemPresets(),
  });
  const presets = presetData?.presets || [];
  const [form, setForm] = useState<PackageForm | null>(null);
  const [reordering, setReordering] = useState(false);

  const refresh = () => qc.invalidateQueries({ queryKey: ['quote-catalog', 'packages'] });

  const edit = (p: QuotePackage) => setForm({
    id: p.id,
    name: p.name,
    description: p.description || '',
    currency: p.currency,
    pricingMode: p.pricingMode === 'fixed' ? 'fixed' : 'sum',
    fixedPrice: p.fixedPriceMinor != null ? p.fixedPriceMinor / 100 : NaN,
    items: p.items.map((it) => ({ presetId: it.presetId, quantity: it.quantity ?? NaN, boundTo: it.boundTo || '' })),
  });

  const setItems = (items: PackageForm['items']) => form && setForm({ ...form, items });

  const moveItem = (idx: number, dir: -1 | 1) => {
    if (!form) return;
    const other = idx + dir;
    if (other < 0 || other >= form.items.length) return;
    const items = [...form.items];
    [items[idx], items[other]] = [items[other], items[idx]];
    setItems(items);
  };

  const save = async () => {
    if (!form || !form.name.trim()) return;
    if (form.pricingMode === 'fixed' && (!Number.isFinite(form.fixedPrice) || form.fixedPrice < 0)) return;
    const payload = {
      name: form.name.trim(),
      description: form.description || null,
      currency: form.currency,
      pricingMode: form.pricingMode,
      fixedPriceMinor: form.pricingMode === 'fixed' ? toMinor(form.fixedPrice) : null,
      items: form.items.map((it) => ({
        presetId: it.presetId,
        quantity: Number.isFinite(it.quantity) ? it.quantity : null,
        boundTo: it.boundTo || null,
      })),
    };
    try {
      if (form.id) await quoteCatalogService.updatePackage(form.id, payload);
      else await quoteCatalogService.createPackage(payload);
      setForm(null);
      refresh();
      toast.success(t('quotes.catalog.savedToast', 'Saved.'));
    } catch (err) {
      toast.error(errorText(err));
    }
  };

  const setActive = async (p: QuotePackage, isActive: boolean) => {
    try {
      if (isActive) await quoteCatalogService.updatePackage(p.id, { isActive: true });
      else await quoteCatalogService.archivePackage(p.id);
      refresh();
    } catch (err) {
      toast.error(errorText(err));
    }
  };

  const reorder = async (idx: number, dir: -1 | 1) => {
    const ids = swappedIds(packages, idx, dir);
    if (!ids) return;
    setReordering(true);
    try {
      await quoteCatalogService.reorderPackages(ids);
      await refresh();
    } catch (err) {
      toast.error(errorText(err));
    } finally {
      setReordering(false);
    }
  };

  if (isLoading) return <Loading />;

  const fixedPriceInvalid = Boolean(form && form.pricingMode === 'fixed' && (!Number.isFinite(form.fixedPrice) || form.fixedPrice < 0));

  return (
    <div className="space-y-4">
      <div className="flex justify-between items-center">
        <p className="text-sm text-soft">
          {t('quotes.catalog.packagesIntro', 'Bundles of catalogue services. Price a package as the sum of its items, or set a fixed package price where included items are listed without individual prices.')}
        </p>
        <PermissionGate permission="quotes.manage">
          <Button onClick={() => setForm({ name: '', description: '', currency: 'CHF', pricingMode: 'sum', fixedPrice: NaN, items: [] })}>
            <Plus className="w-4 h-4 mr-1" />{t('quotes.catalog.newPackage', 'New package')}
          </Button>
        </PermissionGate>
      </div>

      {form && (
        <Card padding="lg">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <Input label={t('quotes.catalog.field.name', 'Name') as string} value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })} />
            <div>
              <label htmlFor="package-currency" className={labelCls}>{t('quotes.field.currency', 'Currency')}</label>
              <select id="package-currency" className={selectCls} value={form.currency}
                onChange={(e) => setForm({ ...form, currency: e.target.value })}>
                {CURRENCIES.map((c) => <option key={c}>{c}</option>)}
              </select>
            </div>
            <div>
              <label htmlFor="package-pricing-mode" className={labelCls}>{t('quotes.catalog.field.pricingMode', 'Pricing')}</label>
              <select id="package-pricing-mode" className={selectCls} value={form.pricingMode}
                onChange={(e) => setForm({ ...form, pricingMode: e.target.value as 'sum' | 'fixed' })}>
                <option value="sum">{t('quotes.catalog.pricingMode.sum', 'Sum of items')}</option>
                <option value="fixed">{t('quotes.catalog.pricingMode.fixed', 'Fixed package price')}</option>
              </select>
            </div>
            {form.pricingMode === 'fixed' && (
              <div>
                <label htmlFor="package-fixed-price" className={labelCls}>{t('quotes.catalog.field.fixedPrice', 'Package price')}</label>
                <DecimalInput
                  id="package-fixed-price"
                  className={inputCls}
                  value={form.fixedPrice}
                  fractionDigits={2}
                  aria-invalid={fixedPriceInvalid}
                  aria-describedby="package-fixed-price-hint"
                  onChange={(n) => setForm({ ...form, fixedPrice: n })}
                />
                <p id="package-fixed-price-hint" className={`mt-1 text-xs ${fixedPriceInvalid ? 'text-danger-text' : 'text-muted'}`}>
                  {fixedPriceInvalid
                    ? t('quotes.catalog.field.fixedPriceRequired', 'Enter a non-negative package price in {{currency}}.', { currency: form.currency })
                    : t('quotes.catalog.field.fixedPriceHint', 'Shown on the package line; included items appear below without individual prices.')}
                </p>
              </div>
            )}
            <div className="md:col-span-2">
              <label htmlFor="package-description" className={labelCls}>{t('quotes.catalog.field.description', 'Description')}</label>
              <textarea id="package-description" rows={2} className={inputCls} value={form.description}
                onChange={(e) => setForm({ ...form, description: e.target.value })} />
            </div>
          </div>

          <h4 className="mt-4 mb-2 text-sm font-semibold">{t('quotes.catalog.packageItems', 'Items')}</h4>
          <div className="space-y-2">
            {form.items.map((it, idx) => {
              const preset = presets.find((p) => p.id === it.presetId);
              const rateBased = preset?.priceMode === 'hour' || preset?.priceMode === 'day';
              return (
                <div key={idx} className="flex flex-wrap items-center gap-2">
                  <select aria-label={t('quotes.catalog.packageItem', 'Item') as string} className={`${selectCls} flex-1 min-w-[12rem]`} value={it.presetId}
                    onChange={(e) => setItems(form.items.map((x, i) => (i === idx ? { ...x, presetId: Number(e.target.value), boundTo: '' } : x)))}>
                    {!preset && <option value={it.presetId}>#{it.presetId}</option>}
                    {presets.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </select>
                  <DecimalInput aria-label={t('crm.lineItems.quantity', 'Qty') as string} className={`${inputCls} w-24`} value={it.quantity}
                    placeholder={preset ? String(preset.quantityDefault) : ''}
                    onChange={(n) => setItems(form.items.map((x, i) => (i === idx ? { ...x, quantity: n } : x)))} />
                  {rateBased && (
                    <select aria-label={t('quotes.catalog.boundTo', 'Quantity') as string} className={`${selectCls} w-auto`} value={it.boundTo}
                      onChange={(e) => setItems(form.items.map((x, i) => (i === idx ? { ...x, boundTo: e.target.value as BoundTo | '' } : x)))}>
                      <option value="">{t('quotes.catalog.boundToNone', 'Fixed quantity')}</option>
                      <option value="hours">{t('crm.lineItems.followsHours', 'Follows the quote hours')}</option>
                      <option value="days">{t('crm.lineItems.followsDays', 'Follows the quote days')}</option>
                    </select>
                  )}
                  <button type="button" onClick={() => moveItem(idx, -1)} aria-label="Move up" className="p-1 rounded hover:bg-hover"><ArrowUp className="w-4 h-4" /></button>
                  <button type="button" onClick={() => moveItem(idx, 1)} aria-label="Move down" className="p-1 rounded hover:bg-hover"><ArrowDown className="w-4 h-4" /></button>
                  <button type="button" onClick={() => setItems(form.items.filter((_, i) => i !== idx))} aria-label="Remove"
                    className="p-1 rounded hover:bg-danger-soft text-danger-text"><X className="w-4 h-4" /></button>
                </div>
              );
            })}
            {presets.length > 0 && (
              <Button variant="outline" size="sm"
                onClick={() => setItems([...form.items, { presetId: presets[0].id, quantity: NaN, boundTo: '' }])}>
                <Plus className="w-4 h-4 mr-1" />{t('quotes.catalog.addItem', 'Add item')}
              </Button>
            )}
          </div>
          <div className="mt-4 flex justify-end gap-2">
            <Button variant="outline" onClick={() => setForm(null)}>{t('common.cancel', 'Cancel')}</Button>
            <Button onClick={save} disabled={!form.name.trim() || form.items.length === 0 || fixedPriceInvalid}>{t('common.save', 'Save')}</Button>
          </div>
        </Card>
      )}

      <Card padding="lg">
        {packages.length === 0 ? (
          <p className="text-sm text-muted">{t('quotes.catalog.emptyPackages', 'No packages yet.')}</p>
        ) : (
          <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <tbody>
              {packages.map((p, idx) => (
                <tr key={p.id} className={`border-b border-line-faint ${p.isActive ? '' : 'opacity-60'}`}>
                  <td className="py-2">
                    <span className="font-medium">{p.name}</span>
                    {!p.isActive && <ArchivedBadge />}
                    <div className="text-xs text-muted">{p.items.map((it) => it.presetName).join(' · ')}</div>
                  </td>
                  <td className="py-2 text-right tabular-nums whitespace-nowrap">
                    {p.pricingMode === 'fixed' && p.fixedPriceMinor != null ? (
                      <>
                        <span>{formatMoneyMinor(p.fixedPriceMinor, p.currency)}</span>
                        <span className="ml-2 rounded bg-fill px-1.5 py-0.5 text-[11px] text-muted">
                          {t('quotes.catalog.pricingMode.fixedShort', 'Fixed')}
                        </span>
                      </>
                    ) : (
                      <span className="text-xs text-muted">{t('quotes.catalog.pricingMode.sum', 'Sum of items')}</span>
                    )}
                  </td>
                  <td className="py-2">
                    <div className="flex flex-wrap justify-end items-center gap-2">
                      <ReorderButtons
                        name={p.name}
                        canMoveUp={idx > 0}
                        canMoveDown={idx < packages.length - 1}
                        disabled={reordering}
                        onMoveUp={() => reorder(idx, -1)}
                        onMoveDown={() => reorder(idx, 1)}
                      />
                      <RowActions active={p.isActive} onEdit={() => edit(p)}
                        onArchive={() => setActive(p, false)} onRestore={() => setActive(p, true)} />
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        )}
      </Card>
    </div>
  );
};

// ---------------------------------------------------------------------
// Promotions
// ---------------------------------------------------------------------

interface PromotionForm {
  id?: number;
  name: string;
  description: string;
  type: 'percent' | 'fixed';
  percent: number;
  value: number;
  currency: string;
  validFrom: string;
  validUntil: string;
}

const PromotionsTab: React.FC = () => {
  const { t } = useTranslation();
  const { format: fmtDate } = useLocalizedDate();
  const qc = useQueryClient();
  const { data: promotions = [], isLoading } = useQuery({
    queryKey: ['quote-catalog', 'promotions', 'all'],
    queryFn: () => quoteCatalogService.listPromotions(),
  });
  const [form, setForm] = useState<PromotionForm | null>(null);
  const [reordering, setReordering] = useState(false);
  const refresh = () => qc.invalidateQueries({ queryKey: ['quote-catalog', 'promotions'] });

  const edit = (p: QuotePromotion) => setForm({
    id: p.id,
    name: p.name,
    description: p.description || '',
    type: p.type,
    percent: p.percent ?? NaN,
    value: p.valueMinor != null ? p.valueMinor / 100 : NaN,
    currency: p.currency || 'CHF',
    validFrom: p.validFrom || '',
    validUntil: p.validUntil || '',
  });

  const save = async () => {
    if (!form || !form.name.trim()) return;
    const payload = {
      name: form.name.trim(),
      description: form.description || null,
      type: form.type,
      // A promotion always subtracts, so "-300" and "300" both mean a 300 discount.
      percent: form.type === 'percent' && Number.isFinite(form.percent) ? Math.abs(form.percent) : null,
      valueMinor: form.type === 'fixed' && Number.isFinite(form.value) ? Math.abs(toMinor(form.value)) : null,
      currency: form.type === 'fixed' ? form.currency : null,
      validFrom: form.validFrom || null,
      validUntil: form.validUntil || null,
    };
    try {
      if (form.id) await quoteCatalogService.updatePromotion(form.id, payload);
      else await quoteCatalogService.createPromotion(payload);
      setForm(null);
      refresh();
      toast.success(t('quotes.catalog.savedToast', 'Saved.'));
    } catch (err) {
      toast.error(errorText(err));
    }
  };

  const setActive = async (p: QuotePromotion, isActive: boolean) => {
    try {
      if (isActive) await quoteCatalogService.updatePromotion(p.id, { isActive: true });
      else await quoteCatalogService.archivePromotion(p.id);
      refresh();
    } catch (err) {
      toast.error(errorText(err));
    }
  };

  const reorder = async (idx: number, dir: -1 | 1) => {
    const ids = swappedIds(promotions, idx, dir);
    if (!ids) return;
    setReordering(true);
    try {
      await quoteCatalogService.reorderPromotions(ids);
      await refresh();
    } catch (err) {
      toast.error(errorText(err));
    } finally {
      setReordering(false);
    }
  };

  if (isLoading) return <Loading />;

  const valueLabel = (p: QuotePromotion) => (p.type === 'percent'
    ? `−${p.percent} %`
    : `−${formatMoneyMinor(Number(p.valueMinor || 0), p.currency || 'CHF')}`);

  return (
    <div className="space-y-4">
      <div className="flex justify-between items-center">
        <p className="text-sm text-soft">
          {t('quotes.catalog.promotionsIntro', 'Ticked in the quote editor. Percentages apply first, then fixed amounts, before VAT — never more than the subtotal.')}
        </p>
        <PermissionGate permission="quotes.manage">
          <Button onClick={() => setForm({ name: '', description: '', type: 'fixed', percent: NaN, value: NaN, currency: 'CHF', validFrom: '', validUntil: '' })}>
            <Plus className="w-4 h-4 mr-1" />{t('quotes.catalog.newPromotion', 'New promotion')}
          </Button>
        </PermissionGate>
      </div>

      {form && (
        <Card padding="lg">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <Input label={t('quotes.catalog.field.name', 'Name') as string} value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })} />
            <div>
              <label htmlFor="promotion-type" className={labelCls}>{t('quotes.catalog.field.promotionType', 'Type')}</label>
              <select id="promotion-type" className={selectCls} value={form.type}
                onChange={(e) => setForm({ ...form, type: e.target.value as PromotionForm['type'] })}>
                <option value="fixed">{t('quotes.catalog.promotionType.fixed', 'Fixed amount')}</option>
                <option value="percent">{t('quotes.catalog.promotionType.percent', 'Percentage')}</option>
              </select>
            </div>
            {form.type === 'percent' ? (
              <div>
                <label htmlFor="promotion-percent" className={labelCls}>{t('quotes.catalog.field.percent', 'Percent')}</label>
                <DecimalInput id="promotion-percent" className={inputCls} value={form.percent}
                  aria-describedby="promotion-percent-hint" onChange={(n) => setForm({ ...form, percent: n })} />
                <p id="promotion-percent-hint" className="mt-1 text-xs text-muted">
                  {t('quotes.catalog.promotionPercentHint', 'The percentage to subtract, e.g. 10 for −10 %.')}
                </p>
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="promotion-value" className={labelCls}>{t('quotes.catalog.field.amount', 'Amount')}</label>
                  <DecimalInput id="promotion-value" className={inputCls} value={form.value} fractionDigits={2}
                    aria-describedby="promotion-value-hint" onChange={(n) => setForm({ ...form, value: n })} />
                  <p id="promotion-value-hint" className="mt-1 text-xs text-muted">
                    {t('quotes.catalog.promotionAmountHint', 'The amount to subtract, e.g. 300 for −300.')}
                  </p>
                </div>
                <div>
                  <label htmlFor="promotion-currency" className={labelCls}>{t('quotes.field.currency', 'Currency')}</label>
                  <select id="promotion-currency" className={selectCls} value={form.currency}
                    onChange={(e) => setForm({ ...form, currency: e.target.value })}>
                    {CURRENCIES.map((c) => <option key={c}>{c}</option>)}
                  </select>
                </div>
              </div>
            )}
            <div className="grid grid-cols-2 gap-3">
              <LocalizedDateInput label={t('quotes.catalog.field.validFrom', 'Valid from') as string} value={form.validFrom}
                onChange={(iso) => setForm({ ...form, validFrom: iso })} />
              <div>
                <LocalizedDateInput label={t('quotes.catalog.field.validUntil', 'Valid until') as string} value={form.validUntil}
                  onChange={(iso) => setForm({ ...form, validUntil: iso })} />
                <p className="mt-1 text-xs text-muted">
                  {t('quotes.catalog.noEndDateHint', 'Leave empty for no end date.')}
                </p>
              </div>
            </div>
            <div className="md:col-span-2">
              <label htmlFor="promotion-description" className={labelCls}>{t('quotes.catalog.field.description', 'Description')}</label>
              <textarea id="promotion-description" rows={2} className={inputCls} value={form.description}
                aria-describedby="promotion-description-hint"
                onChange={(e) => setForm({ ...form, description: e.target.value })} />
              <p id="promotion-description-hint" className="mt-1 text-xs text-muted">
                {t('quotes.catalog.promotionDescriptionHint', 'Shown on the quote under the discount.')}
              </p>
            </div>
          </div>
          <div className="mt-4 flex justify-end gap-2">
            <Button variant="outline" onClick={() => setForm(null)}>{t('common.cancel', 'Cancel')}</Button>
            <Button onClick={save} disabled={!form.name.trim()}>{t('common.save', 'Save')}</Button>
          </div>
        </Card>
      )}

      <Card padding="lg">
        {promotions.length === 0 ? (
          <p className="text-sm text-muted">{t('quotes.catalog.emptyPromotions', 'No promotions yet.')}</p>
        ) : (
          <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <tbody>
              {promotions.map((p, idx) => (
                <tr key={p.id} className={`border-b border-line-faint ${p.isActive ? '' : 'opacity-60'}`}>
                  <td className="py-2">
                    <span className="font-medium">{p.name}</span>
                    {!p.isActive && <ArchivedBadge />}
                    <div className="text-xs text-muted">
                      {p.validUntil
                        ? `${p.validFrom ? `${fmtDate(p.validFrom)} – ` : `${t('quotes.catalog.validUntilOnly', 'Until')} `}${fmtDate(p.validUntil)}`
                        : p.validFrom
                          ? t('quotes.catalog.validFromNoEnd', 'From {{date}}, no end date', { date: fmtDate(p.validFrom) })
                          : t('quotes.catalog.noEndDate', 'No end date')}
                    </div>
                  </td>
                  <td className="py-2 text-right tabular-nums">{valueLabel(p)}</td>
                  <td className="py-2">
                    <div className="flex flex-wrap justify-end items-center gap-2">
                      <ReorderButtons
                        name={p.name}
                        canMoveUp={idx > 0}
                        canMoveDown={idx < promotions.length - 1}
                        disabled={reordering}
                        onMoveUp={() => reorder(idx, -1)}
                        onMoveDown={() => reorder(idx, 1)}
                      />
                      <RowActions active={p.isActive} onEdit={() => edit(p)}
                        onArchive={() => setActive(p, false)} onRestore={() => setActive(p, true)} />
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        )}
      </Card>
    </div>
  );
};

// ---------------------------------------------------------------------
// Text blocks
// ---------------------------------------------------------------------

interface TextBlockForm {
  id?: number;
  kind: TextBlockKind;
  language: string;
  name: string;
  body: string;
}

const TextBlocksTab: React.FC = () => {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { data: blocks = [], isLoading } = useQuery({
    queryKey: ['quote-catalog', 'text-blocks', 'all'],
    queryFn: () => quoteCatalogService.listTextBlocks(),
  });
  const [form, setForm] = useState<TextBlockForm | null>(null);
  const [reordering, setReordering] = useState(false);
  const refresh = () => qc.invalidateQueries({ queryKey: ['quote-catalog', 'text-blocks'] });

  const save = async () => {
    if (!form || !form.name.trim() || !form.body.trim()) return;
    const payload = { kind: form.kind, language: form.language, name: form.name.trim(), body: form.body };
    try {
      if (form.id) await quoteCatalogService.updateTextBlock(form.id, payload);
      else await quoteCatalogService.createTextBlock(payload);
      setForm(null);
      refresh();
      toast.success(t('quotes.catalog.savedToast', 'Saved.'));
    } catch (err) {
      toast.error(errorText(err));
    }
  };

  const setActive = async (b: QuoteTextBlock, isActive: boolean) => {
    try {
      if (isActive) await quoteCatalogService.updateTextBlock(b.id, { isActive: true });
      else await quoteCatalogService.archiveTextBlock(b.id);
      refresh();
    } catch (err) {
      toast.error(errorText(err));
    }
  };

  const reorderWithinKind = async (kindRows: QuoteTextBlock[], kindIdx: number, dir: -1 | 1) => {
    const ids = swappedIds(kindRows, kindIdx, dir);
    if (!ids) return;
    setReordering(true);
    try {
      await quoteCatalogService.reorderTextBlocks(ids);
      await refresh();
    } catch (err) {
      toast.error(errorText(err));
    } finally {
      setReordering(false);
    }
  };

  if (isLoading) return <Loading />;

  return (
    <div className="space-y-4">
      <div className="flex justify-between items-center">
        <p className="text-sm text-soft">
          {t('quotes.catalog.textBlocksIntro', 'Reusable texts for the quote intro and outro. Placeholders are filled in when the quote is saved.')}
        </p>
        <PermissionGate permission="quotes.manage">
          <Button onClick={() => setForm({ kind: 'intro', language: 'de', name: '', body: '' })}>
            <Plus className="w-4 h-4 mr-1" />{t('quotes.catalog.newTextBlock', 'New text block')}
          </Button>
        </PermissionGate>
      </div>

      {form && (
        <Card padding="lg">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <Input label={t('quotes.catalog.field.name', 'Name') as string} value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })} />
            <div>
              <label htmlFor="text-block-kind" className={labelCls}>{t('quotes.catalog.field.kind', 'Kind')}</label>
              <select id="text-block-kind" className={selectCls} value={form.kind}
                onChange={(e) => setForm({ ...form, kind: e.target.value as TextBlockKind })}>
                {TEXT_BLOCK_KINDS.map((k) => <option key={k} value={k}>{t(`quotes.catalog.textBlockKind.${k}`, k)}</option>)}
              </select>
            </div>
            <div>
              <label htmlFor="text-block-language" className={labelCls}>{t('quotes.catalog.field.language', 'Language')}</label>
              <select id="text-block-language" className={selectCls} value={form.language}
                onChange={(e) => setForm({ ...form, language: e.target.value })}>
                {LANGUAGES.map((l) => <option key={l} value={l}>{l.toUpperCase()}</option>)}
              </select>
            </div>
            <div className="md:col-span-3">
              <label htmlFor="text-block-body" className={labelCls}>{t('quotes.catalog.field.body', 'Text')}</label>
              <textarea id="text-block-body" rows={5} className={inputCls} value={form.body}
                onChange={(e) => setForm({ ...form, body: e.target.value })} />
              <p className="mt-1 text-xs text-muted">
                {t('quotes.catalog.placeholdersHint', 'Placeholders:')}{' '}
                <span className="font-mono">{PLACEHOLDERS.map((p) => `{{${p}}}`).join(' ')}</span>
              </p>
            </div>
          </div>
          <div className="mt-4 flex justify-end gap-2">
            <Button variant="outline" onClick={() => setForm(null)}>{t('common.cancel', 'Cancel')}</Button>
            <Button onClick={save} disabled={!form.name.trim() || !form.body.trim()}>{t('common.save', 'Save')}</Button>
          </div>
        </Card>
      )}

      <Card padding="lg">
        {blocks.length === 0 ? (
          <p className="text-sm text-muted">{t('quotes.catalog.emptyTextBlocks', 'No text blocks yet.')}</p>
        ) : (
          <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <tbody>
              {blocks.map((b) => {
                const kindRows = blocks.filter((row) => row.kind === b.kind);
                const kindIdx = kindRows.findIndex((row) => row.id === b.id);
                return (
                <tr key={b.id} className={`border-b border-line-faint ${b.isActive ? '' : 'opacity-60'}`}>
                  <td className="py-2">
                    <span className="font-medium">{b.name}</span>
                    {!b.isActive && <ArchivedBadge />}
                    <div className="text-xs text-muted">
                      {t(`quotes.catalog.textBlockKind.${b.kind}`, b.kind)} · {b.language.toUpperCase()}
                    </div>
                  </td>
                  <td className="py-2">
                    <div className="flex flex-wrap justify-end items-center gap-2">
                      <ReorderButtons
                        name={b.name}
                        canMoveUp={kindIdx > 0}
                        canMoveDown={kindIdx < kindRows.length - 1}
                        disabled={reordering}
                        onMoveUp={() => reorderWithinKind(kindRows, kindIdx, -1)}
                        onMoveDown={() => reorderWithinKind(kindRows, kindIdx, 1)}
                      />
                      <RowActions active={b.isActive}
                        onEdit={() => setForm({ id: b.id, kind: b.kind, language: b.language, name: b.name, body: b.body })}
                        onArchive={() => setActive(b, false)} onRestore={() => setActive(b, true)} />
                    </div>
                  </td>
                </tr>
                );
              })}
            </tbody>
          </table>
          </div>
        )}
      </Card>
    </div>
  );
};

// ---------------------------------------------------------------------
// Templates
// ---------------------------------------------------------------------

const TemplatesTab: React.FC = () => {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { data: templates = [], isLoading } = useQuery({
    queryKey: ['quote-catalog', 'templates', 'all'],
    queryFn: () => quoteCatalogService.listTemplates(),
  });

  const create = async () => {
    const name = window.prompt(t('quotes.templates.newPrompt', 'Name for the new template'));
    if (!name || !name.trim()) return;
    try {
      const { template } = await quoteCatalogService.createTemplate({ name: name.trim() });
      navigate(`/admin/clients/quotes/catalog/templates/${template.id}`);
    } catch (err) {
      toast.error(errorText(err));
    }
  };

  if (isLoading) return <Loading />;

  const statusLabel = (status: string) => ({
    draft: t('quotes.templates.status.draft', 'Draft'),
    published: t('quotes.templates.status.published', 'Published'),
    archived: t('quotes.templates.status.archived', 'Archived'),
  } as Record<string, string>)[status] || status;

  return (
    <div className="space-y-4">
      <div className="flex justify-between items-center">
        <p className="text-sm text-soft">
          {t('quotes.catalog.templatesIntro', 'A template fills in a new quote. Publishing freezes a version, so later catalogue changes never alter quotes you already created.')}
        </p>
        <PermissionGate permission="quotes.manage">
          <Button onClick={create}><Plus className="w-4 h-4 mr-1" />{t('quotes.templates.newTemplate', 'New template')}</Button>
        </PermissionGate>
      </div>
      <Card padding="lg">
        {templates.length === 0 ? (
          <p className="text-sm text-muted">{t('quotes.catalog.emptyTemplates', 'No templates yet.')}</p>
        ) : (
          <table className="w-full text-sm">
            <tbody>
              {templates.map((tpl) => (
                <tr key={tpl.id} className={`border-b border-line-faint ${tpl.status === 'archived' ? 'opacity-60' : ''}`}>
                  <td className="py-2">
                    <Link to={`/admin/clients/quotes/catalog/templates/${tpl.id}`} className="font-medium hover:underline">{tpl.name}</Link>
                    {tpl.description && <div className="text-xs text-muted">{tpl.description}</div>}
                  </td>
                  <td className="py-2 text-sm text-soft">
                    {statusLabel(tpl.status)}
                    {tpl.currentVersion != null && ` · v${tpl.currentVersion}`}
                  </td>
                  <td className="py-2 text-right">
                    <Link to={`/admin/clients/quotes/catalog/templates/${tpl.id}`}>
                      <Button variant="outline" size="sm"><Pencil className="w-3.5 h-3.5 mr-1" />{t('common.edit', 'Edit')}</Button>
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </div>
  );
};

// ---------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------

export const QuoteCatalogPage: React.FC = () => {
  const { t } = useTranslation();
  const [searchParams, setSearchParams] = useSearchParams();
  const requested = searchParams.get('tab') as Tab | null;
  const tab: Tab = requested && TABS.includes(requested) ? requested : 'services';

  const tabLabel = (key: Tab) => ({
    services: t('quotes.catalog.tab.services', 'Services'),
    factors: t('quotes.catalog.tab.factors', 'Pricing factors'),
    packages: t('quotes.catalog.tab.packages', 'Packages'),
    promotions: t('quotes.catalog.tab.promotions', 'Promotions'),
    textBlocks: t('quotes.catalog.tab.textBlocks', 'Text blocks'),
    templates: t('quotes.catalog.tab.templates', 'Templates'),
  })[key];

  return (
    <div className="space-y-4">
      <h2 className="text-xl font-bold text-heading">{t('quotes.catalog.title', 'Catalogue & templates')}</h2>

      <div role="tablist" className="flex flex-wrap gap-1 border-b border-line">
        {TABS.map((key) => (
          <button
            key={key}
            role="tab"
            aria-selected={tab === key}
            onClick={() => setSearchParams({ tab: key })}
            className={`px-3 py-2 text-sm -mb-px border-b-2 ${tab === key
              ? 'border-accent text-heading font-medium'
              : 'border-transparent text-soft hover:text-heading'}`}
          >
            {tabLabel(key)}
          </button>
        ))}
      </div>

      <p className="text-xs text-muted">
        {t('quotes.catalog.examplesHint', 'Archived entries named "Example: …" show how each part works. Edit one and restore it to use it.')}
      </p>

      {tab === 'services' && <ServicesTab />}
      {tab === 'factors' && <PricingFactorsTab />}
      {tab === 'packages' && <PackagesTab />}
      {tab === 'promotions' && <PromotionsTab />}
      {tab === 'textBlocks' && <TextBlocksTab />}
      {tab === 'templates' && <TemplatesTab />}
    </div>
  );
};
