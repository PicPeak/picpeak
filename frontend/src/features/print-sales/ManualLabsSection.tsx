import { useTranslation } from 'react-i18next';
import { Package, Plus, Trash2 } from 'lucide-react';
import { Badge, Button, EmptyState, Input, Switch } from '../../components/common';
import type { ManualLab, Settings } from './model';

export function ManualLabsSection({
  value,
  onChange,
}: {
  value: Settings;
  onChange: (next: Settings) => void;
}) {
  const { t } = useTranslation();
  const labs = value.manualLabs ?? [];

  const updateLab = (index: number, patch: Partial<ManualLab>) => {
    const nextLabs = labs.map((lab, i) => (i === index ? { ...lab, ...patch } : lab));
    onChange({ ...value, manualLabs: nextLabs });
  };

  const addLab = () => {
    const next: ManualLab = {
      id: crypto.randomUUID(),
      name: '',
      instructions: '',
      active: true,
    };
    onChange({ ...value, manualLabs: [...labs, next] });
  };

  const removeLab = (index: number) => {
    const removedId = labs[index]?.id;
    const nextLabs = labs.filter((_, i) => i !== index);
    const nextProfiles = value.profiles.map((profile) => {
      if (profile.definition.manualLabId !== removedId) return profile;
      const { manualLabId: _removed, ...restDefinition } = profile.definition;
      return { ...profile, definition: restDefinition };
    });
    onChange({ ...value, manualLabs: nextLabs, profiles: nextProfiles });
  };

  return (
    <section className="rounded-xl border border-line bg-panel p-5 space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
        <div className="flex items-start gap-3 min-w-0 flex-1">
          <span
            className="mt-0.5 inline-flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-lg bg-inset text-body"
            aria-hidden="true"
          >
            <Package className="w-5 h-5" />
          </span>
          <div className="space-y-1 min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-semibold text-heading">
                {t('printSales.manualLabsTitle', 'Manual print labs')}
              </h2>
              <Badge tone="neutral" appearance="outline">
                {t('printSales.manualWorkflowTag', 'Manual workflow')}
              </Badge>
            </div>
            <p className="text-sm text-muted">
              {t(
                'printSales.manualLabsHelp',
                'Optional directory of manual suppliers used when downloading packs and submitting orders outside PicPeak. No API endpoints or credentials are stored here.'
              )}
            </p>
          </div>
        </div>
        {labs.length > 0 && (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={labs.length >= 50}
            leftIcon={<Plus className="w-4 h-4" />}
            onClick={addLab}
          >
            {t('printSales.addManualLab', 'Add manual lab')}
          </Button>
        )}
      </div>

      {labs.length === 0 ? (
        <EmptyState
          size="inline"
          className="rounded-lg border border-dashed border-line bg-subtle"
          icon={<Package />}
          title={t('printSales.noManualLabsTitle', 'No manual labs in your directory yet')}
          description={t(
            'printSales.noManualLabs',
            'Add a lab to reuse ordering notes across print variants, or leave this empty and use the free-text supplier fields on each variant.'
          )}
          action={
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={labs.length >= 50}
              leftIcon={<Plus className="w-4 h-4" />}
              onClick={addLab}
            >
              {t('printSales.addManualLab', 'Add manual lab')}
            </Button>
          }
        />
      ) : (
        <div className="space-y-3">
          {labs.map((lab, index) => (
            <article key={lab.id} className="rounded-lg border border-line bg-subtle p-4 space-y-3">
              <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_auto] items-end">
                <Input
                  label={t('printSales.manualLabName', 'Lab name')}
                  placeholder={t('printSales.manualLabNamePlaceholder', 'e.g. Local Fine Art Lab')}
                  maxLength={120}
                  value={lab.name}
                  onChange={(e) => updateLab(index, { name: e.target.value })}
                />
                <div className="flex flex-wrap items-center justify-between sm:justify-end gap-3 pb-1">
                  <Switch
                    label={t('printSales.manualLabActive', 'Active')}
                    checked={lab.active}
                    onChange={(active) => updateLab(index, { active })}
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    leftIcon={<Trash2 className="w-4 h-4" />}
                    onClick={() => removeLab(index)}
                  >
                    {t('printSales.removeManualLab', 'Remove')}
                  </Button>
                </div>
              </div>
              <label className="block text-sm font-medium text-body">
                {t('printSales.manualLabInstructions', 'Ordering instructions (optional)')}
                <textarea
                  className="input mt-1.5 w-full h-auto min-h-20 font-normal"
                  rows={2}
                  maxLength={2000}
                  placeholder={t('printSales.manualLabInstructionsPlaceholder', 'Portal URL, paper stock notes, turnaround expectations, or packing reminders')}
                  value={lab.instructions}
                  onChange={(e) => updateLab(index, { instructions: e.target.value })}
                />
              </label>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
