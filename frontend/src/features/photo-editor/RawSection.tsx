import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, useConfirm } from '../../components/common';
import { photoEditorService } from '../../services/photoEditor.service';
import { settingsTabHref } from '../settings/settingsNav';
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
  const confirm = useConfirm();
  const [developing, setDeveloping] = useState(false);

  // The whole gallery, not this photo: asked first, with the number it takes.
  const developAll = async () => {
    setDeveloping(true);
    try {
      const count = await photoEditorService.countUndeveloped(eventId);
      if (!count) {
        notify.info(t('photoEditor.raw.noneLeft', 'Every RAW photo of this gallery is developed already.'));
        return;
      }
      const agreed = await confirm({
        title: t('photoEditor.raw.developAllTitle', { count, defaultValue: 'Develop {{count}} RAW photos?' }),
        message: t('photoEditor.raw.developAllMessage', 'Every RAW photo of this gallery that has no edit is developed from its sensor data. That uses the server’s processor for a while; guests then see the developed photos instead of the cameras’ own previews.'),
        confirmLabel: t('photoEditor.raw.developAllConfirm', 'Develop'),
      });
      if (!agreed) return;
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

  return (
    <Section title={t('photoEditor.sections.raw', 'Camera RAW')} onReset={onReset} changed={changed}>
      {children}
      <p className="text-xs text-muted">{t('photoEditor.raw.nrNote', 'The preview does not show noise reduction. It is applied when the photo is saved and developed.')}</p>
      <Button size="sm" variant="secondary" isLoading={developing} onClick={() => void developAll()}>
        {t('photoEditor.raw.developAll', 'Develop all unedited RAW photos…')}
      </Button>
      <p className="text-xs text-muted">
        {t('photoEditor.raw.autoHint', 'New RAW uploads can be developed automatically:')}{' '}
        <a href={settingsTabHref('thumbnails')} target="_blank" rel="noreferrer" className="text-accent underline">{t('photoEditor.raw.autoLink', 'Settings → Thumbnails')}</a>
      </p>
    </Section>
  );
};
