/**
 * The studio's editor settings (issue 2619, Settings, Editor) as the editor
 * reads them: its keys, what saving offers, whether the RAW notice and the
 * filmstrip show. Read once per editor; the defaults stand until they are
 * here (and when they cannot be read), so the editor never waits for them.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { type EditorSettings, photoEditorService } from '../../services/photoEditor.service';
import { type Keymap, keymapOf } from './keymap';

export const DEFAULT_EDITOR_SETTINGS: EditorSettings = {
  auto_develop_raw: false, offer_duplicate: true, raw_notice: true, filmstrip: true, compare: 'after', shortcuts: {}, hidden_filters: [],
};

export function useEditorSettings(): { settings: EditorSettings; keymap: Keymap; update: (change: Partial<EditorSettings>) => Promise<void> } {
  const [settings, setSettings] = useState<EditorSettings>(DEFAULT_EDITOR_SETTINGS);
  useEffect(() => {
    let live = true;
    photoEditorService.settings()
      .then((read) => { if (live) setSettings({ ...DEFAULT_EDITOR_SETTINGS, ...read }); })
      .catch(() => {});
    return () => { live = false; };
  }, []);
  const keymap = useMemo(() => keymapOf(settings.shortcuts), [settings.shortcuts]);
  /** Change a setting for the whole studio (needs settings.edit; throws otherwise). */
  const update = useCallback(async (change: Partial<EditorSettings>) => {
    const saved = await photoEditorService.saveSettings(change);
    setSettings({ ...DEFAULT_EDITOR_SETTINGS, ...saved });
  }, []);
  return { settings, keymap, update };
}
