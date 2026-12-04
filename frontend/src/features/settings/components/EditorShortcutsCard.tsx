/**
 * Settings, Editor: the photo editor's keyboard shortcuts (issue 2619), the
 * same for every admin. Each command with its keys; a key is changed by
 * pressing it, a key another command has is refused with that command
 * named, one command or all go back to their defaults. The editor and its
 * help read the map from here.
 */
import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Keyboard, Plus, RotateCcw, X } from 'lucide-react';
import { Button, Card, Notice } from '../../../components/common';
import {
  type EditorCommand, type KeyCombo, type Keymap, DEFAULT_KEYMAP, EDITOR_COMMANDS, FIXED_COMMANDS, MAX_COMBOS, comboFromEvent, comboTokens,
  conflictOf, keymapOf, reservedReason,
} from '../../photo-editor/keymap';
import { KeyCaps, useLayoutLabels } from '../../photo-editor/ShortcutsHelp';

interface EditorShortcutsCardProps {
  /** The commands the studio gave other keys. */
  shortcuts: Partial<Record<string, KeyCombo[]>>;
  /** Commands that lost a default key to a stored one (a command an upgrade added), and to which. */
  notes?: Partial<Record<string, { taken_by: string }>>;
  canEdit: boolean;
  /**
   * Stores a change of the map, given as what it does to the map: applied to
   * the studio's map as it is when the change is saved, so two quick changes
   * both stay.
   */
  onSave: (change: (map: Keymap) => Keymap) => Promise<void>;
}

const same = (a: KeyCombo[], b: KeyCombo[]) => JSON.stringify(a) === JSON.stringify(b);

/** The commands of `map` that differ from their defaults: what the server stores. */
export function overridesOf(map: Keymap): Partial<Record<string, KeyCombo[]>> {
  return Object.fromEntries(EDITOR_COMMANDS.filter((command) => !same(map[command], DEFAULT_KEYMAP[command])).map((command) => [command, map[command]]));
}

export const EditorShortcutsCard: React.FC<EditorShortcutsCardProps> = ({ shortcuts, notes = {}, canEdit, onSave }) => {
  const { t } = useTranslation();
  const layout = useLayoutLabels();
  const map = keymapOf(shortcuts);
  // The key being captured: the command and which of its keys (its count: a new one).
  const [capturing, setCapturing] = useState<{ command: EditorCommand; index: number } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const label = (command: EditorCommand) => t(`photoEditor.shortcuts.${command}`);

  const store = async (change: (now: Keymap) => Keymap) => {
    setProblem(null);
    try {
      await onSave(change);
    } catch (error) {
      const message = (error as { response?: { data?: { error?: string } } }).response?.data?.error;
      setProblem(message || t('common.error'));
    }
  };

  useEffect(() => {
    if (!capturing) return undefined;
    const onKey = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Escape') { setCapturing(null); return; }
      const combo = comboFromEvent(event);
      if (!combo) return;
      const { command, index } = capturing;
      setCapturing(null);
      const reserved = reservedReason(command, combo);
      if (reserved) {
        const keys = comboTokens(combo).map((token) => (typeof token === 'string' ? token : token.label)).join(' + ');
        setProblem(t('settings.editor.keys.reserved', {
          keys, what: t(`settings.editor.keys.reservedFor.${reserved}`, reserved), defaultValue: '{{keys}} belongs to the browser or the system ({{what}}). Choose another key.',
        }));
        return;
      }
      const others = { ...map, [command]: map[command].filter((_, i) => i !== index) };
      const taken = conflictOf(others, command, combo);
      if (taken) {
        setProblem(t('settings.editor.keys.taken', { command: label(taken), defaultValue: 'That key is already “{{command}}”. Give that command another key first.' }));
        return;
      }
      // The key it replaces, found again in the map as it is when this is saved.
      const replaced = map[command][index];
      void store((now) => {
        const combos = [...now[command]];
        const at = replaced ? combos.findIndex((one) => same([one], [replaced])) : -1;
        if (at >= 0) combos[at] = combo;
        else combos.push(combo);
        return { ...now, [command]: combos };
      });
    };
    // Before the page's own keys: the key pressed is the binding, nothing else.
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [capturing]);

  const changed = EDITOR_COMMANDS.some((command) => !same(map[command], DEFAULT_KEYMAP[command]));
  return (
    <Card padding="md">
      <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-lg font-semibold text-heading">
          <Keyboard className="h-5 w-5 text-accent" />
          {t('settings.editor.keys.title', 'Keyboard shortcuts')}
        </h2>
        {canEdit && changed && (
          <Button size="sm" variant="ghost" leftIcon={<RotateCcw className="h-4 w-4" />} onClick={() => void store(() => DEFAULT_KEYMAP)}>
            {t('settings.editor.keys.resetAll', 'Reset all')}
          </Button>
        )}
      </div>
      <p className="mb-4 text-sm text-muted">{t('settings.editor.keys.help', 'The keys of the photo editor, the same for every admin. Choose a key and press the one it should be; a key works on every keyboard layout as it types.')}</p>
      {problem && <Notice tone="warning" size="sm" className="mb-3">{problem}</Notice>}
      <table className="w-full text-sm">
        <thead className="sr-only">
          <tr><th>{t('settings.editor.keys.command', 'Command')}</th><th>{t('settings.editor.keys.keys', 'Keys')}</th><th>{t('settings.editor.keys.actions', 'Actions')}</th></tr>
        </thead>
        <tbody className="divide-y divide-line">
          {EDITOR_COMMANDS.map((command) => {
            const fixed = FIXED_COMMANDS.includes(command);
            const combos = map[command];
            return (
              <tr key={command}>
                <td className="py-2 pr-3 text-body">
                  {label(command)}
                  {notes[command] && (
                    <span className="block text-xs text-warning-text">
                      {t('settings.editor.keys.takenNote', { command: label(notes[command]!.taken_by as EditorCommand), defaultValue: 'Its key is “{{command}}”’s now: give it another.' })}
                    </span>
                  )}
                </td>
                <td className="py-2 pr-3">
                  <div className="flex flex-wrap items-center gap-2">
                    {combos.length === 0 && <span className="text-xs text-muted">{t('settings.editor.keys.none', 'No key')}</span>}
                    {combos.map((combo, index) => (
                      <span key={JSON.stringify(combo)} className="inline-flex items-center gap-1">
                        {capturing?.command === command && capturing.index === index ? (
                          <span role="status" className="rounded border border-accent-strong px-2 py-0.5 text-xs text-heading">{t('settings.editor.keys.press', 'Press a key… (Esc: cancel)')}</span>
                        ) : (
                          <button
                            type="button"
                            disabled={!canEdit || fixed}
                            className="rounded disabled:cursor-default"
                            aria-label={t('settings.editor.keys.change', { command: label(command), defaultValue: 'Change a key of “{{command}}”' })}
                            onClick={() => setCapturing({ command, index })}
                          >
                            <KeyCaps tokens={comboTokens(combo)} layout={layout} />
                          </button>
                        )}
                        {canEdit && !fixed && (
                          <Button size="icon-sm" variant="ghost" aria-label={t('settings.editor.keys.remove', { command: label(command), defaultValue: 'Remove a key of “{{command}}”' })} onClick={() => void store((now) => ({ ...now, [command]: now[command].filter((one) => !same([one], [combo])) }))}>
                            <X className="h-3.5 w-3.5" />
                          </Button>
                        )}
                      </span>
                    ))}
                    {capturing?.command === command && capturing.index === combos.length && (
                      <span role="status" className="rounded border border-accent-strong px-2 py-0.5 text-xs text-heading">{t('settings.editor.keys.press', 'Press a key… (Esc: cancel)')}</span>
                    )}
                  </div>
                </td>
                <td className="py-2 text-right whitespace-nowrap">
                  {canEdit && !fixed && combos.length < MAX_COMBOS && (
                    <Button size="icon-sm" variant="ghost" aria-label={t('settings.editor.keys.add', { command: label(command), defaultValue: 'Add a key to “{{command}}”' })} onClick={() => setCapturing({ command, index: combos.length })}>
                      <Plus className="h-4 w-4" />
                    </Button>
                  )}
                  {canEdit && !fixed && !same(combos, DEFAULT_KEYMAP[command]) && (
                    <Button size="icon-sm" variant="ghost" aria-label={t('settings.editor.keys.reset', { command: label(command), defaultValue: 'Back to the default keys of “{{command}}”' })} onClick={() => void store((now) => ({ ...now, [command]: DEFAULT_KEYMAP[command] }))}>
                      <RotateCcw className="h-4 w-4" />
                    </Button>
                  )}
                  {fixed && <span className="text-xs text-muted">{t('settings.editor.keys.fixed', 'Fixed')}</span>}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </Card>
  );
};
