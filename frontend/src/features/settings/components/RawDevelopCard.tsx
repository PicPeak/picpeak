import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'react-toastify';
import { Link } from 'react-router-dom';
import { Aperture } from 'lucide-react';
import { Card, Switch } from '../../../components/common';
import { useFeatureEnabled } from '../../../contexts/FeatureFlagsContext';
import { photoEditorService } from '../../../services/photoEditor.service';
import { apiErrorText } from '../../../utils/apiErrorText';
import { settingsTabHref } from '../settingsNav';

/**
 * Camera RAW: whether every new RAW upload is developed from
 * its sensor data. A setting of the whole studio, in Settings, Editor;
 * shown while the editor is switched on. Saved at once.
 */
export const RawDevelopCard: React.FC<{ canEdit: boolean }> = ({ canEdit }) => {
  const { t } = useTranslation();
  const enabled = useFeatureEnabled('photoEditor');
  // null: not read yet, or not readable by this admin.
  const [autoDevelop, setAutoDevelop] = useState<boolean | null>(null);
  useEffect(() => {
    if (!enabled) return;
    photoEditorService.settings().then((s) => setAutoDevelop(s.auto_develop_raw)).catch(() => setAutoDevelop(null));
  }, [enabled]);
  if (!enabled || autoDevelop === null) return null;

  const save = async (next: boolean) => {
    try {
      setAutoDevelop((await photoEditorService.saveSettings({ auto_develop_raw: next })).auto_develop_raw);
    } catch (error) {
      toast.error(apiErrorText(error));
    }
  };
  return (
    <Card padding="md" id="camera-raw">
      <h2 className="text-lg font-semibold text-heading mb-1 flex items-center gap-2">
        <Aperture className="w-5 h-5 text-accent" />
        {t('settings.thumbnails.rawTitle', 'Camera RAW')}
      </h2>
      <p className="text-sm text-muted mb-4">
        {t('settings.thumbnails.rawHelp', 'A RAW photo is shown through the preview its camera stored in it until it is developed from its sensor data, in the photo editor or here for every upload.')}
      </p>
      <Switch
        checked={autoDevelop}
        disabled={!canEdit}
        onChange={(next) => void save(next)}
        label={t('settings.thumbnails.rawAuto', 'Develop new RAW uploads automatically')}
        description={t('settings.thumbnails.rawAutoNote', 'Uses the server’s processor for every RAW upload. Until a RAW is developed, guests see the camera’s own preview.')}
      />
    </Card>
  );
};

/**
 * Where the Camera RAW setting was: Settings, Thumbnails had it until the
 * editor got a settings tab of its own. A pointer there, while the editor is on.
 */
export const RawDevelopMovedCard: React.FC = () => {
  const { t } = useTranslation();
  const enabled = useFeatureEnabled('photoEditor');
  if (!enabled) return null;
  return (
    <Card padding="md">
      <h2 className="text-lg font-semibold text-heading mb-1 flex items-center gap-2">
        <Aperture className="w-5 h-5 text-accent" />
        {t('settings.thumbnails.rawTitle', 'Camera RAW')}
      </h2>
      <p className="text-sm text-muted">
        {t('settings.thumbnails.rawMoved', 'Developing RAW uploads is set with the photo editor’s settings now.')}{' '}
        <Link className="text-accent underline" to={`${settingsTabHref('editor')}#camera-raw`}>{t('settings.thumbnails.rawMovedLink', 'Settings, Photo editor')}</Link>
      </p>
    </Card>
  );
};
