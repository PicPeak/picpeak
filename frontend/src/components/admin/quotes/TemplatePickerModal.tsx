/**
 * "New quote" chooser (#1451): start blank, or pick a published template
 * (filtered by event type, price range, and contents), the customer and the
 * event basics — the server creates a draft quote from the template and the
 * editor opens on it, fully editable.
 */
import React, { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { toast } from 'react-toastify';
import { Button, Input, LocalizedDateInput, Modal } from '../../common';
import { DecimalInput } from '../../common/DecimalInput';
import { CustomerPicker } from '../CustomerPicker';
import { PermissionGate } from '../PermissionGate';
import { quoteCatalogService, type QuoteTemplate } from '../../../services/quoteCatalog.service';
import { eventTypesService } from '../../../services/eventTypes.service';
import { formatMoneyMinor, toMinor } from '../../../utils/money';
import { quoteErrorText } from '../../../utils/quoteErrors';

interface Props {
  open: boolean;
  onClose: () => void;
}

const controlCls = 'w-full px-3 py-2 rounded-md border border-line-strong bg-panel text-heading text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-panel';
const selectControlCls = `${controlCls} h-10`;

export const TemplatePickerModal: React.FC<Props> = ({ open, onClose }) => {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [templateId, setTemplateId] = useState<number | null>(null);
  const [customer, setCustomer] = useState<{ id: number | null; label: string; isPassive: boolean }>({ id: null, label: '', isPassive: false });
  const [eventName, setEventName] = useState('');
  const [eventDate, setEventDate] = useState('');
  const [hours, setHours] = useState<number>(NaN);
  const [busy, setBusy] = useState(false);

  // Filter controls (#1451)
  const [eventTypeFilter, setEventTypeFilter] = useState('');
  const [minPrice, setMinPrice] = useState<number>(NaN);
  const [maxPrice, setMaxPrice] = useState<number>(NaN);
  const [containsFilter, setContainsFilter] = useState('');

  const { data: templates = [], isLoading } = useQuery({
    queryKey: ['quote-catalog', 'templates', 'published'],
    queryFn: () => quoteCatalogService.listTemplates({ publishedOnly: true }),
    enabled: open,
  });

  const { data: eventTypes = [] } = useQuery({
    queryKey: ['event-types-active'],
    queryFn: () => eventTypesService.getActiveEventTypes(),
    enabled: open,
  });

  const eventTypeLabels = useMemo(() => {
    const map = new Map<string, string>();
    for (const et of eventTypes) map.set(et.slug_prefix, et.name);
    return map;
  }, [eventTypes]);

  const availableEventTypes = useMemo(() => {
    const seen = new Map<string, string>();
    for (const et of eventTypes) seen.set(et.slug_prefix, et.name);
    for (const tpl of templates) {
      if (tpl.eventType && !seen.has(tpl.eventType)) {
        seen.set(tpl.eventType, tpl.eventType);
      }
    }
    return [...seen.entries()].map(([value, label]) => ({ value, label }));
  }, [eventTypes, templates]);

  const currencies = useMemo(() => {
    const set = new Set<string>();
    for (const tpl of templates) set.add((tpl.currency || 'CHF').toUpperCase());
    return [...set];
  }, [templates]);
  const singleCurrency = currencies.length === 1 ? currencies[0] : null;
  const hasMixedCurrencies = currencies.length > 1;

  const hasFilters = Boolean(
    eventTypeFilter
    || Number.isFinite(minPrice)
    || Number.isFinite(maxPrice)
    || containsFilter.trim(),
  );

  const filteredTemplates = useMemo(() => {
    const minMinor = Number.isFinite(minPrice) ? toMinor(minPrice) : null;
    const maxMinor = Number.isFinite(maxPrice) ? toMinor(maxPrice) : null;
    const needle = containsFilter.trim().toLowerCase();

    return templates.filter((tpl) => {
      if (eventTypeFilter && tpl.eventType !== eventTypeFilter) return false;
      if (minMinor != null || maxMinor != null) {
        const total = tpl.summary?.estimatedTotalMinor ?? null;
        if (total == null) return false;
        if (minMinor != null && total < minMinor) return false;
        if (maxMinor != null && total > maxMinor) return false;
      }
      if (needle) {
        const haystack = [
          tpl.name,
          tpl.description,
          ...(tpl.summary?.contentItems || []),
        ].filter(Boolean).join(' ').toLowerCase();
        if (!haystack.includes(needle)) return false;
      }
      return true;
    });
  }, [templates, eventTypeFilter, minPrice, maxPrice, containsFilter]);

  // Clear selection if active filters hide the selected template so widening
  // filters later doesn't abruptly re-select it.
  useEffect(() => {
    if (templateId != null && !filteredTemplates.some((tpl) => tpl.id === templateId)) {
      setTemplateId(null);
    }
  }, [filteredTemplates, templateId]);

  // Reset filters and selection when modal closes.
  useEffect(() => {
    if (!open) {
      setTemplateId(null);
      setEventTypeFilter('');
      setMinPrice(NaN);
      setMaxPrice(NaN);
      setContainsFilter('');
    }
  }, [open]);

  if (!open) return null;

  const selected = filteredTemplates.find((tpl) => tpl.id === templateId) || null;

  const clearFilters = () => {
    setEventTypeFilter('');
    setMinPrice(NaN);
    setMaxPrice(NaN);
    setContainsFilter('');
  };

  const formatSummaryPrice = (tpl: QuoteTemplate) => {
    const summary = tpl.summary;
    if (!summary || summary.estimatedTotalMinor == null) {
      if (summary?.hasRateBasedItems) {
        return t('quotes.templates.rateBasedPrice', 'Rate-based');
      }
      return null;
    }
    const base = formatMoneyMinor(summary.estimatedTotalMinor, tpl.currency || 'CHF');
    const amount = summary.hasAddOns ? `${base}+` : base;
    return t('quotes.templates.netEstimate', '{{amount}} (net, estimate)', { amount });
  };

  const create = async () => {
    if (!selected || !customer.id) return;
    setBusy(true);
    try {
      const result = await quoteCatalogService.createQuoteFromTemplate(selected.id, {
        customerAccountId: customer.id,
        eventName: eventName || undefined,
        eventDate: eventDate || undefined,
        hours: Number.isFinite(hours) ? hours : null,
      });
      if (result.skippedPromotions.length > 0) {
        toast.info(t('quotes.templates.skippedPromotions', 'Not applied (not valid today): {{names}}', {
          names: result.skippedPromotions.join(', '),
        }));
      }
      onClose();
      navigate(`/admin/clients/quotes/${result.quoteId}`);
    } catch (err: any) {
      toast.error(quoteErrorText(err, t, 'Failed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      closeOnBackdrop={false}
      size="md"
      title={t('quotes.new', 'New quote')}
      footer={
        <>
          <Button variant="outline" onClick={onClose}>{t('common.cancel', 'Cancel')}</Button>
          {selected ? (
            <PermissionGate permission="quotes.manage">
              <Button onClick={create} disabled={busy || !customer.id}>
                {t('quotes.templates.createFromTemplate', 'Create quote')}
              </Button>
            </PermissionGate>
          ) : (
            <Button onClick={() => { onClose(); navigate('/admin/clients/quotes/new'); }}>
              {t('quotes.templates.startBlank', 'Start blank')}
            </Button>
          )}
        </>
      }
    >
      <div className="space-y-4">
        {templates.length > 0 && (
          <div className="space-y-2 rounded-md border border-line bg-fill p-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <div>
                <label htmlFor="template-filter-event-type" className="block text-xs font-medium text-muted mb-1">
                  {t('quotes.templates.filterEventType', 'Event type')}
                </label>
                <select
                  id="template-filter-event-type"
                  value={eventTypeFilter}
                  onChange={(e) => setEventTypeFilter(e.target.value)}
                  className={selectControlCls}
                >
                  <option value="">{t('quotes.templates.allEventTypes', 'All event types')}</option>
                  {availableEventTypes.map((et) => (
                    <option key={et.value} value={et.value}>{et.label}</option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="template-filter-contains" className="block text-xs font-medium text-muted mb-1">
                  {t('quotes.templates.filterContains', 'Contains')}
                </label>
                <input
                  id="template-filter-contains"
                  type="search"
                  value={containsFilter}
                  onChange={(e) => setContainsFilter(e.target.value)}
                  placeholder={t('quotes.templates.filterContainsPlaceholder', 'Search name or items…') as string}
                  className={controlCls}
                />
              </div>
              <div>
                <label htmlFor="template-filter-min-price" className="block text-xs font-medium text-muted mb-1">
                  {singleCurrency
                    ? t('quotes.templates.filterMinPriceCurrency', 'Min price ({{currency}})', { currency: singleCurrency })
                    : t('quotes.templates.filterMinPrice', 'Min price')}
                </label>
                <DecimalInput
                  id="template-filter-min-price"
                  value={minPrice}
                  fractionDigits={2}
                  onChange={setMinPrice}
                  className={controlCls}
                />
              </div>
              <div>
                <label htmlFor="template-filter-max-price" className="block text-xs font-medium text-muted mb-1">
                  {singleCurrency
                    ? t('quotes.templates.filterMaxPriceCurrency', 'Max price ({{currency}})', { currency: singleCurrency })
                    : t('quotes.templates.filterMaxPrice', 'Max price')}
                </label>
                <DecimalInput
                  id="template-filter-max-price"
                  value={maxPrice}
                  fractionDigits={2}
                  onChange={setMaxPrice}
                  className={controlCls}
                />
              </div>
            </div>
            {hasMixedCurrencies && (
              <p className="text-[11px] text-muted">
                {t('quotes.templates.filterMixedCurrenciesHint', 'Templates use multiple currencies; price bounds compare numeric totals.')}
              </p>
            )}
            {hasFilters && filteredTemplates.length > 0 && (
              <div className="flex items-center justify-between text-xs">
                <span className="text-muted">
                  {t('quotes.templates.filterMatchCount', 'Showing {{shown}} of {{total}}', {
                    shown: filteredTemplates.length,
                    total: templates.length,
                  })}
                </span>
                <button
                  type="button"
                  onClick={clearFilters}
                  className="text-accent hover:underline"
                >
                  {t('quotes.templates.clearFilters', 'Clear filters')}
                </button>
              </div>
            )}
          </div>
        )}

        <div>
          <span className="block text-sm font-medium text-body mb-1">
            {t('quotes.templates.pickLabel', 'Start from')}
          </span>
          <div role="radiogroup" aria-label={t('quotes.templates.pickLabel', 'Start from') as string} className="space-y-1.5 max-h-60 overflow-y-auto">
            <label
              className={`flex items-start gap-2 rounded-md border p-2.5 cursor-pointer text-sm ${
                selected === null ? 'border-accent bg-accent/5' : 'border-line hover:bg-hover'
              }`}
            >
              <input
                type="radio"
                name="quote-template-choice"
                checked={selected === null}
                onChange={() => setTemplateId(null)}
                className="mt-0.5"
              />
              <span className="font-medium text-heading">{t('quotes.templates.blankQuote', 'Blank quote')}</span>
            </label>

            {filteredTemplates.map((tpl) => {
              const priceText = formatSummaryPrice(tpl);
              const eventLabel = tpl.eventType ? (eventTypeLabels.get(tpl.eventType) || tpl.eventType) : null;
              const itemsPreview = tpl.summary?.contentItems?.slice(0, 4).join(' · ') || '';
              return (
                <label
                  key={tpl.id}
                  className={`flex items-start gap-2 rounded-md border p-2.5 cursor-pointer text-sm ${
                    selected?.id === tpl.id ? 'border-accent bg-accent/5' : 'border-line hover:bg-hover'
                  }`}
                >
                  <input
                    type="radio"
                    name="quote-template-choice"
                    checked={selected?.id === tpl.id}
                    onChange={() => setTemplateId(tpl.id)}
                    className="mt-0.5"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="font-medium text-heading truncate">{tpl.name}</span>
                      {priceText && (
                        <span className="text-xs font-medium text-body tabular-nums shrink-0">{priceText}</span>
                      )}
                    </div>
                    <div className="flex flex-wrap gap-x-2 text-xs text-muted">
                      {eventLabel && <span>{eventLabel}</span>}
                      {tpl.summary?.hasRateBasedItems && tpl.summary.estimatedTotalMinor != null && (
                        <span>{t('quotes.templates.includesRateItems', 'Includes rate-based items')}</span>
                      )}
                      {tpl.summary?.hasAddOns && (
                        <span>{t('quotes.templates.hasAddOns', 'Optional add-ons available')}</span>
                      )}
                    </div>
                    {tpl.description && <p className="mt-0.5 text-xs text-muted">{tpl.description}</p>}
                    {itemsPreview && <p className="mt-0.5 text-xs text-soft truncate">{itemsPreview}</p>}
                  </div>
                </label>
              );
            })}
          </div>

          {!isLoading && templates.length === 0 && (
            <p className="mt-1 text-xs text-muted">
              {t('quotes.templates.noneYet', 'No published templates yet — create one under Catalogue & templates.')}
            </p>
          )}
          {!isLoading && templates.length > 0 && filteredTemplates.length === 0 && (
            <div className="mt-2 rounded-md border border-line-faint p-3 text-center text-xs text-muted space-y-1">
              <p>{t('quotes.templates.noFilterMatches', 'No templates match your filters.')}</p>
              <button type="button" onClick={clearFilters} className="text-accent hover:underline">
                {t('quotes.templates.clearFilters', 'Clear filters')}
              </button>
            </div>
          )}
        </div>

        {selected && (
          <>
            <CustomerPicker
              value={customer.id}
              label={customer.label}
              isPassive={customer.isPassive}
              onSelect={(c) => setCustomer({ id: c.id, label: c.companyName || c.displayName || c.email, isPassive: Boolean(c.isPassive) })}
              onCreate={(c) => setCustomer({ id: c.id, label: c.companyName || c.displayName || c.email, isPassive: Boolean(c.isPassive) })}
              onClear={() => setCustomer({ id: null, label: '', isPassive: false })}
              searchPlaceholder={t('quotes.customerSearch', 'Search customer by email or company…') as string}
            />
            <Input label={t('quotes.field.eventName', 'Event') as string} value={eventName}
              onChange={(e) => setEventName(e.target.value)} />
            <LocalizedDateInput label={t('quotes.field.eventDate', 'Event date') as string} value={eventDate}
              onChange={(iso) => setEventDate(iso)} />
            <div>
              <label htmlFor="template-picker-hours" className="block text-sm font-medium text-body mb-1">{t('quotes.field.hours', 'Hours')}</label>
              <DecimalInput id="template-picker-hours" value={hours} onChange={setHours} fractionDigits={2}
                placeholder={selected.draft.hours != null ? String(selected.draft.hours) : ''}
                className={controlCls} />
              <p className="mt-1 text-xs text-muted">
                {t('quotes.templates.hoursHint', 'Leave blank to use the template\'s hours.')}
              </p>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
};
