import { useTranslation } from 'react-i18next';
import { Button, Input, Switch } from '../../components/common';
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
    <section className="rounded-lg border border-line p-4 space-y-4">
      <div className="space-y-1">
        <h2 className="text-lg font-semibold">
          {t('printSales.manualLabsTitle', 'Manual print labs')}
        </h2>
        <p className="text-sm text-muted">
          {t(
            'printSales.manualLabsHelp',
            'Optional directory of manual suppliers used when downloading packs and submitting orders outside PicPeak. No API endpoints or credentials are stored here.'
          )}
        </p>
      </div>

      {labs.length === 0 && (
        <p className="text-sm text-muted">
          {t(
            'printSales.noManualLabs',
            'No manual labs configured. Free-text supplier fields on each print variant remain available.'
          )}
        </p>
      )}

      {labs.map((lab, index) => (
        <article key={lab.id} className="rounded-md border border-line p-3 space-y-3">
          <div className="grid gap-3 sm:grid-cols-2 items-end">
            <Input
              label={t('printSales.manualLabName', 'Lab name')}
              maxLength={120}
              value={lab.name}
              onChange={(e) => updateLab(index, { name: e.target.value })}
            />
            <div className="flex items-center justify-between gap-3">
              <Switch
                label={t('printSales.manualLabActive', 'Active')}
                checked={lab.active}
                onChange={(active) => updateLab(index, { active })}
              />
              <Button variant="ghost" onClick={() => removeLab(index)}>
                {t('printSales.removeManualLab', 'Remove')}
              </Button>
            </div>
          </div>
          <label className="block text-sm">
            {t('printSales.manualLabInstructions', 'Ordering instructions (optional)')}
            <textarea
              className="input w-full h-auto min-h-20"
              rows={2}
              maxLength={2000}
              value={lab.instructions}
              onChange={(e) => updateLab(index, { instructions: e.target.value })}
            />
          </label>
        </article>
      ))}

      <Button
        variant="secondary"
        disabled={labs.length >= 50}
        onClick={addLab}
      >
        {t('printSales.addManualLab', 'Add manual lab')}
      </Button>
    </section>
  );
}
