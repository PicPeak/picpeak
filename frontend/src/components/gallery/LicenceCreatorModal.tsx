import React, { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { FileCheck2, Info, X } from 'lucide-react';
import { toast } from 'react-toastify';
import { Button, Input, Loading } from '../common';
import { licencesService, type LicenceOptionGroup } from '../../services/licences.service';

export interface LicenceCreatorModalProps {
  isOpen: boolean;
  slug: string;
  photoIds: number[];
  viaCustomer?: boolean;
  onClose: () => void;
  onSubmitted?: () => void;
}

export const LicenceCreatorModal: React.FC<LicenceCreatorModalProps> = ({
  isOpen,
  slug,
  photoIds,
  viaCustomer = false,
  onClose,
  onSubmitted,
}) => {
  const { t } = useTranslation();

  const [selections, setSelections] = useState<Record<string, string[]>>({});
  const [note, setNote] = useState('');
  const [requesterName, setRequesterName] = useState('');
  const [requesterCompany, setRequesterCompany] = useState('');
  const [requesterEmail, setRequesterEmail] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const optionsQuery = useQuery({
    queryKey: ['gallery-licence-options', slug],
    queryFn: () => licencesService.getGalleryLicenceOptions(slug),
    enabled: isOpen && Boolean(slug),
  });

  useEffect(() => {
    if (!isOpen) return undefined;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose, submitting]);

  const groups: LicenceOptionGroup[] = useMemo(() => optionsQuery.data?.groups || [], [optionsQuery.data]);

  const toggleOption = (group: LicenceOptionGroup, optionKey: string) => {
    setSelections((prev) => {
      const current = prev[group.slug] || [];
      if (group.selectionMode === 'single') {
        return { ...prev, [group.slug]: [optionKey] };
      }
      if (current.includes(optionKey)) {
        return { ...prev, [group.slug]: current.filter((k) => k !== optionKey) };
      }
      return { ...prev, [group.slug]: [...current, optionKey] };
    });
  };

  const liveSummaryLines = useMemo(() => {
    const lines: string[] = [
      t('licences.creator.summaryImages', 'Images: {{count}} photo(s)', { count: photoIds.length }),
    ];
    for (const group of groups) {
      const chosenKeys = selections[group.slug] || [];
      if (chosenKeys.length === 0) continue;
      const labels = group.options
        .filter((o) => chosenKeys.includes(o.key))
        .map((o) => o.label);
      if (labels.length > 0) {
        lines.push(`${group.label}: ${labels.join(', ')}`);
      }
    }
    return lines;
  }, [groups, photoIds.length, selections, t]);

  if (!isOpen) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (optionsQuery.isError) return;
    if (photoIds.length === 0) {
      toast.error(t('licences.creator.selectPhotosFirst', 'Please select at least one photo first.'));
      return;
    }

    for (const group of groups) {
      if (group.isRequired && (selections[group.slug] || []).length === 0) {
        toast.error(
          t('licences.creator.missingRequired', 'Please choose an option for "{{label}}".', {
            label: group.label,
          }),
        );
        return;
      }
    }

    if (!viaCustomer) {
      if (!requesterName.trim() || !requesterEmail.trim()) {
        toast.error(t('licences.creator.contactRequired', 'Please enter your name and email address.'));
        return;
      }
    }

    setSubmitting(true);
    try {
      const selectedOptions = Object.entries(selections)
        .filter(([, keys]) => keys.length > 0)
        .map(([groupSlug, optionKeys]) => ({ groupSlug, optionKeys }));

      await licencesService.submitGalleryLicenceRequest(slug, {
        photoIds,
        selectedOptions,
        note: note.trim() || undefined,
        ...(viaCustomer
          ? {}
          : {
              requesterName: requesterName.trim(),
              requesterCompany: requesterCompany.trim() || undefined,
              requesterEmail: requesterEmail.trim(),
            }),
      });

      toast.success(
        t(
          'licences.creator.submitted',
          'Your licence request has been sent. The studio will review it and send you a custom quote.',
        ),
      );
      setSelections({});
      setNote('');
      onSubmitted?.();
      onClose();
    } catch (err: unknown) {
      const msg =
        (err as { response?: { data?: { error?: string } } })?.response?.data?.error ||
        t('licences.creator.submitError', 'Failed to submit licence request.');
      toast.error(msg);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="licence-creator-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <div className="bg-surface border border-border-token rounded-xl shadow-2xl w-full max-w-2xl max-h-[90vh] flex flex-col overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-border-token shrink-0">
          <div className="flex items-center gap-2">
            <FileCheck2 className="w-5 h-5 text-accent" />
            <h2 id="licence-creator-title" className="text-lg font-semibold text-theme">
              {t('licences.creator.title', 'Request Image Usage Licence')}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="text-muted-theme hover:text-theme p-1 rounded"
            aria-label={t('common.close', 'Close')}
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Body */}
        <form onSubmit={handleSubmit} className="overflow-y-auto p-5 space-y-5 flex-1">
          <div className="rounded-lg status-chip hue-info p-3.5 text-xs flex items-start gap-2.5">
            <Info className="w-4 h-4 shrink-0 mt-0.5" />
            <p>
              {t(
                'licences.creator.noPriceNotice',
                'Select your intended usage below. No price is shown here — the studio will review your request and send a tailored quote.',
              )}
            </p>
          </div>

          {optionsQuery.isLoading ? (
            <Loading />
          ) : optionsQuery.isError ? (
            <div className="rounded-lg border border-border-token bg-elevated p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <p className="text-sm text-muted-theme">
                {t('licences.creator.loadError', 'Could not load licence options for this gallery.')}
              </p>
              <Button type="button" variant="outline" size="sm" onClick={() => void optionsQuery.refetch()}>
                {t('common.retry', 'Retry')}
              </Button>
            </div>
          ) : (
            <div className="space-y-4">
              {groups.map((group) => {
                const chosen = selections[group.slug] || [];
                return (
                  <fieldset key={group.id} className="border border-border-token rounded-lg p-3.5 space-y-2">
                    <legend className="px-1 text-sm font-semibold text-theme">
                      {group.label}
                      {group.isRequired && (
                        <span className="text-accent ml-1" aria-hidden="true">*</span>
                      )}
                    </legend>
                    {group.description && <p className="text-xs text-muted-theme">{group.description}</p>}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1">
                      {group.options.map((opt) => {
                        const checked = chosen.includes(opt.key);
                        const inputType = group.selectionMode === 'multiple' ? 'checkbox' : 'radio';
                        return (
                          <label
                            key={opt.key}
                            className={`flex items-start gap-2.5 p-2.5 rounded-md border cursor-pointer transition-colors ${
                              checked
                                ? 'border-accent bg-elevated'
                                : 'border-border-token bg-surface hover:bg-elevated'
                            }`}
                          >
                            <input
                              type={inputType}
                              name={`licence-group-${group.slug}`}
                              checked={checked}
                              onChange={() => toggleOption(group, opt.key)}
                              className="mt-0.5 h-4 w-4 text-accent border-border-token focus:ring-accent"
                            />
                            <span className="text-sm text-theme">{opt.label}</span>
                          </label>
                        );
                      })}
                    </div>
                  </fieldset>
                );
              })}
            </div>
          )}

          {/* Live plain-language summary */}
          <div className="rounded-lg bg-elevated border border-border-token p-3.5 space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-theme">
                {t('licences.creator.summaryTitle', 'Plain-language summary')}
              </h3>
              <span className="text-xs text-muted-theme">
                {t('licences.creator.quotePendingTag', 'Price quoted by studio')}
              </span>
            </div>
            <ul className="text-sm text-theme space-y-1">
              {liveSummaryLines.map((line, i) => (
                <li key={i}>{line}</li>
              ))}
            </ul>
          </div>

          {/* Customer note */}
          <div>
            <label htmlFor="licence-customer-note" className="block text-xs font-medium text-theme mb-1">
              {t('licences.creator.noteLabel', 'Project details or note (optional)')}
            </label>
            <textarea
              id="licence-customer-note"
              rows={3}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder={t(
                'licences.creator.notePlaceholder',
                'Campaign timeline, channels, print run, or any special requirements…',
              )}
              className="w-full rounded-md border border-border-token bg-surface px-3 py-2 text-sm text-theme"
            />
          </div>

          {/* Guest contact fields */}
          {!viaCustomer && (
            <div className="space-y-3 border-t border-border-token pt-4">
              <h3 className="text-sm font-semibold text-theme">
                {t('licences.creator.contactTitle', 'Your contact details')}
              </h3>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor="licence-req-name" className="block text-xs font-medium text-theme mb-1">
                    {t('licences.creator.nameLabel', 'Full name')} <span aria-hidden="true">*</span>
                  </label>
                  <Input
                    id="licence-req-name"
                    value={requesterName}
                    onChange={(e) => setRequesterName(e.target.value)}
                    required
                  />
                </div>
                <div>
                  <label htmlFor="licence-req-company" className="block text-xs font-medium text-theme mb-1">
                    {t('licences.creator.companyLabel', 'Company (optional)')}
                  </label>
                  <Input
                    id="licence-req-company"
                    value={requesterCompany}
                    onChange={(e) => setRequesterCompany(e.target.value)}
                  />
                </div>
              </div>
              <div>
                <label htmlFor="licence-req-email" className="block text-xs font-medium text-theme mb-1">
                  {t('licences.creator.emailLabel', 'Email address')} <span aria-hidden="true">*</span>
                </label>
                <Input
                  id="licence-req-email"
                  type="email"
                  value={requesterEmail}
                  onChange={(e) => setRequesterEmail(e.target.value)}
                  required
                />
              </div>
            </div>
          )}

          {/* Legal notice */}
          {optionsQuery.data?.legalDisclaimer && (
            <p className="text-xs text-muted-theme leading-relaxed">{optionsQuery.data.legalDisclaimer}</p>
          )}

          {/* Actions */}
          <div className="flex items-center justify-end gap-2 pt-2 border-t border-border-token">
            <Button type="button" variant="outline" onClick={onClose} disabled={submitting}>
              {t('common.cancel', 'Cancel')}
            </Button>
            <Button
              type="submit"
              variant="primary"
              isLoading={submitting}
              disabled={optionsQuery.isLoading || optionsQuery.isError}
            >
              {t('licences.creator.submit', 'Request licence quote')}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
};
