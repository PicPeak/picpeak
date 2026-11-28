import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, Switch } from '../../components/common';
import { photoEditorService } from '../../services/photoEditor.service';
import { Section } from './controls';
import { notify } from './notify';

interface RawSectionProps {
  eventId: number;
  /** The noise reduction slider, drawn by the panel like its other sliders. */
  children: React.ReactNode;
  /** RAW photos were queued for a develop: their rows are stale. */
  onChanged: () => void;
  /** The ids the server developed, for the open photo's saved state. */
  onDeveloped: (photoIds: number[]) => Promise<void>;
  /** Puts the group's settings back; offered while `changed`. */
  onReset: () => void;
  changed: boolean;
}

/** The panel's Camera RAW group (issue 2619). */
export const RawSection: React.FC<RawSectionProps> = ({ eventId, children, onChanged, onDeveloped, onReset, changed }) => {
  const { t } = useTranslation();
  const [autoDevelop, setAutoDevelop] = useState<boolean | null>(null);
  const [developing, setDeveloping] = useState(false);
  useEffect(() => {
    photoEditorService.settings().then((s) => setAutoDevelop(s.auto_develop_raw)).catch(() => setAutoDevelop(null));
  }, []);

  const developAll = async () => {
    setDeveloping(true);
    try {
      const result = await photoEditorService.developRaw(eventId, { all: true });
      onChanged();
      await onDeveloped(result.photo_ids);
      notify.success(t('photoEditor.raw.queued', { count: result.queued, defaultValue: '{{count}} RAW photos are being developed' }));
    } catch (error) {
      notify.failure(error, t('common.error'));
    } finally {
      setDeveloping(false);
    }
  };
  const saveAutoDevelop = async (next: boolean) => {
    try {
      setAutoDevelop((await photoEditorService.saveSettings({ auto_develop_raw: next })).auto_develop_raw);
    } catch (error) {
      notify.failure(error, t('common.error'));
    }
  };

  return (
    <Section title={t('photoEditor.sections.raw', 'Camera RAW')} onReset={onReset} changed={changed}>
      {children}
      <p className="text-xs text-muted">{t('photoEditor.raw.nrNote', 'Noise reduction is applied in the saved photo; the preview approximates it by leaving it out.')}</p>
      <Button size="sm" variant="secondary" isLoading={developing} onClick={() => void developAll()}>
        {t('photoEditor.raw.developAll', 'Develop all unedited RAW photos')}
      </Button>
      {autoDevelop !== null && (
        <Switch
          size="sm"
          checked={autoDevelop}
          onChange={(next) => void saveAutoDevelop(next)}
          label={t('photoEditor.raw.auto', 'Develop new RAW uploads automatically')}
          description={t('photoEditor.raw.autoNote', 'Uses server CPU for every RAW upload. Until a RAW is developed, guests see the camera’s own preview.')}
        />
      )}
    </Section>
  );
};
