/**
 * Settings, Editor (issue 2619): the photo editor's settings for the whole
 * studio, shown while the editor is switched on (Settings, Features). What
 * saving offers, how the editor opens, the Camera RAW develop of uploads,
 * the keyboard, the presets and the filters. Settings are saved as they are
 * changed; they need settings.edit, the presets and filters photos.edit.
 */
import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { SlidersHorizontal } from 'lucide-react';
import { Card, Notice, Switch } from '../../../components/common';
import { useFeatureEnabled } from '../../../contexts/FeatureFlagsContext';
import { usePermission } from '../../../hooks/usePermission';
import { type EditorSettings, photoEditorService } from '../../../services/photoEditor.service';
import { apiErrorText } from '../../../utils/apiErrorText';
import { COMPARE_MODES, type CompareMode } from '../../photo-editor/viewLayout';
import { EditorFiltersCard } from '../components/EditorFiltersCard';
import { EditorPresetsCard } from '../components/EditorPresetsCard';
import { EditorShortcutsCard, overridesOf } from '../components/EditorShortcutsCard';
import { keymapOf } from '../../photo-editor/keymap';
import { RawDevelopCard } from '../components/RawDevelopCard';

export const EditorTab: React.FC = () => {
  const { t } = useTranslation();
  const enabled = useFeatureEnabled('photoEditor');
  const canEdit = usePermission('settings.edit');
  const canEditPhotos = usePermission('photos.edit');
  const [settings, setSettings] = useState<EditorSettings | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  // The settings as the server last answered, and the saves still to send:
  // one at a time, a change worked out over the answer to the one before, so
  // two quick changes of one list (the hidden filters, the keys) both stay.
  const latest = useRef<EditorSettings | null>(null);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  useEffect(() => {
    if (!enabled) return;
    photoEditorService.settings().then((read) => { latest.current = read; setSettings(read); }).catch((error) => setProblem(apiErrorText(error)));
  }, [enabled]);
  if (!enabled) return null;

  const save = (change: Partial<EditorSettings> | ((now: EditorSettings) => Partial<EditorSettings>)) => {
    const run = queue.current.then(async () => {
      setProblem(null);
      const body = typeof change === 'function' ? change(latest.current as EditorSettings) : change;
      const saved = await photoEditorService.saveSettings(body);
      latest.current = saved;
      setSettings(saved);
    });
    queue.current = run.catch(() => {});
    return run;
  };
  const saveNow = (change: Partial<EditorSettings>) => { save(change).catch((error) => setProblem(apiErrorText(error))); };
  const compareLabels: Record<CompareMode, string> = {
    after: t('photoEditor.compare.modes.after', 'After only'),
    before: t('photoEditor.compare.modes.before', 'Before only'),
    'side-lr': t('photoEditor.compare.modes.sideLr', 'Side by side left / right'),
    'split-lr': t('photoEditor.compare.modes.splitLr', 'Split left / right'),
    'side-tb': t('photoEditor.compare.modes.sideTb', 'Side by side top / bottom'),
    'split-tb': t('photoEditor.compare.modes.splitTb', 'Split top / bottom'),
  };

  return (
    <div className="space-y-6">
      {!canEdit && <Notice tone="info">{t('settings.editor.readOnly', 'You can see these settings; changing them needs the permission to edit settings.')}</Notice>}
      {problem && <Notice tone="warning">{problem}</Notice>}
      {settings && (
        <Card padding="md">
          <h2 className="mb-1 flex items-center gap-2 text-lg font-semibold text-heading">
            <SlidersHorizontal className="h-5 w-5 text-accent" />
            {t('settings.editor.general.title', 'Saving and opening')}
          </h2>
          <p className="mb-4 text-sm text-muted">{t('settings.editor.general.help', 'For every admin who edits photos. Saved edits keep applying to what guests see whatever is set here.')}</p>
          <div className="space-y-4">
            <Switch
              checked={settings.offer_duplicate}
              disabled={!canEdit}
              onChange={(next) => saveNow({ offer_duplicate: next })}
              label={t('settings.editor.general.duplicate', 'Offer “Save as duplicate”')}
              description={t('settings.editor.general.duplicateHelp', 'Beside Save: the edit goes onto a new photo placed after the original, which stays as it is. The copy counts against the gallery’s photo limit and storage.')}
            />
            <Switch
              checked={settings.raw_notice}
              disabled={!canEdit}
              onChange={(next) => saveNow({ raw_notice: next })}
              label={t('settings.editor.general.rawNotice', 'Say when a RAW photo is not developed yet')}
              description={t('settings.editor.general.rawNoticeHelp', 'A notice on the picture: guests see the camera’s own preview of a RAW until it is developed.')}
            />
            <Switch
              checked={settings.filmstrip}
              disabled={!canEdit}
              onChange={(next) => saveNow({ filmstrip: next })}
              label={t('settings.editor.general.filmstrip', 'Show the filmstrip')}
              description={t('settings.editor.general.filmstripHelp', 'For an admin who has not switched it on or off in the editor; that choice is their own.')}
            />
            <label className="block text-sm">
              <span className="block font-medium text-heading">{t('settings.editor.general.compare', 'The editor opens with')}</span>
              <select className="input mt-1 max-w-xs" value={settings.compare} disabled={!canEdit} onChange={(e) => saveNow({ compare: e.target.value as CompareMode })}>
                {COMPARE_MODES.map((mode) => <option key={mode} value={mode}>{compareLabels[mode]}</option>)}
              </select>
            </label>
          </div>
        </Card>
      )}
      <RawDevelopCard canEdit={canEdit} />
      {settings && <EditorShortcutsCard shortcuts={settings.shortcuts} notes={settings.shortcut_notes} canEdit={canEdit} onSave={(change) => save((now) => ({ shortcuts: overridesOf(change(keymapOf(now.shortcuts))) }))} />}
      {canEditPhotos ? (
        <>
          <EditorPresetsCard />
          {settings && (
            <EditorFiltersCard
              hidden={settings.hidden_filters}
              canEditSettings={canEdit}
              onHidden={(id, hide) => save((now) => ({
                hidden_filters: hide ? [...now.hidden_filters.filter((one) => one !== id), id] : now.hidden_filters.filter((one) => one !== id),
              }))}
            />
          )}
        </>
      ) : (
        <Notice tone="info">{t('settings.editor.needsPhotosEdit', 'Presets and filters are managed by admins who may edit photos.')}</Notice>
      )}
    </div>
  );
};
