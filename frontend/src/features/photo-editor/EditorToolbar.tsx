/**
 * The photo editor's toolbar (issue 2619): the photo's name and place in the
 * list, moving on, the compare modes, undo, copying settings, saving.
 */
import React from 'react';
import { useTranslation } from 'react-i18next';
import {
  ChevronLeft, ChevronRight, ClipboardPaste, Columns2, Copy, Keyboard, Layers, Maximize, Minimize, MonitorUp, PanelRightClose, PencilLine, Redo2, Rows2,
  Save, SplitSquareHorizontal, SplitSquareVertical, Square, SquareDashed, Undo2, X,
} from 'lucide-react';
import { Badge, Button } from '../../components/common';
import { COMPARE_MODES, type CompareMode } from './viewLayout';

const COMPARE_ICONS: Record<CompareMode, React.ReactNode> = {
  after: <Square className="h-4 w-4" />,
  before: <SquareDashed className="h-4 w-4" />,
  'side-lr': <Columns2 className="h-4 w-4" />,
  'split-lr': <SplitSquareHorizontal className="h-4 w-4" />,
  'side-tb': <Rows2 className="h-4 w-4" />,
  'split-tb': <SplitSquareVertical className="h-4 w-4" />,
};

interface EditorToolbarProps {
  name: string;
  raw: boolean;
  position: string;
  /** The photo left the list; its edit can still be saved. */
  gone: boolean;
  dirty: boolean;
  ready: boolean;
  saving: boolean;
  canUndo: boolean;
  canRedo: boolean;
  canPaste: boolean;
  compare: CompareMode;
  /** Guests' drawings on this photo: how many, and whether they are shown. None: no button. */
  markings: { count: number; on: boolean };
  shortcutsOpen: boolean;
  /** Whether the editor fills the screen; null where the browser has no fullscreen. */
  fullscreen: boolean | null;
  /** A display window is following the editor. */
  secondDisplay: boolean;
  onSecondDisplay: () => void;
  onFullscreen: () => void;
  onHidePanels: () => void;
  onCompare: (mode: CompareMode) => void;
  onMarkings: () => void;
  onClose: () => void;
  onStep: (step: 1 | -1) => void;
  onUndo: () => void;
  onRedo: () => void;
  onCopy: () => void;
  onPaste: () => void;
  onCopyTo: () => void;
  onShortcuts: () => void;
  onSave: () => void;
}

export const EditorToolbar: React.FC<EditorToolbarProps> = ({
  name, raw, position, gone, dirty, ready, saving, canUndo, canRedo, canPaste, compare, markings, shortcutsOpen, fullscreen, secondDisplay,
  onSecondDisplay, onFullscreen, onHidePanels, onCompare, onMarkings, onClose, onStep, onUndo, onRedo, onCopy, onPaste, onCopyTo, onShortcuts, onSave,
}) => {
  const { t } = useTranslation();
  const icon = (label: string, node: React.ReactNode, onClick: () => void, extra: { disabled?: boolean; expanded?: boolean } = {}) => (
    <Button variant="ghost" size="icon-sm" aria-label={label} title={label} disabled={extra.disabled} aria-expanded={extra.expanded} onClick={onClick}>{node}</Button>
  );
  const compareLabels: Record<CompareMode, string> = {
    after: t('photoEditor.compare.modes.after', 'After only'),
    before: t('photoEditor.compare.modes.before', 'Before only'),
    'side-lr': t('photoEditor.compare.modes.sideLr', 'Side by side left / right'),
    'split-lr': t('photoEditor.compare.modes.splitLr', 'Split left / right'),
    'side-tb': t('photoEditor.compare.modes.sideTb', 'Side by side top / bottom'),
    'split-tb': t('photoEditor.compare.modes.splitTb', 'Split top / bottom'),
  };
  return (
    <header className="flex flex-wrap items-center gap-2 border-b border-line bg-shell px-4 py-2">
      {icon(t('photoEditor.actions.close', 'Close'), <X className="h-4 w-4" />, onClose)}
      <div className="min-w-0 flex-1">
        <h2 className="flex items-center gap-2 truncate text-sm font-medium text-heading">
          <span className="truncate">{name}</span>
          {raw && <Badge tone="info" appearance="outline">RAW</Badge>}
        </h2>
        <p className="text-xs text-muted">
          {position}
          {gone && <span role="status" className="ml-2 text-warning-text">{t('photoEditor.gone', 'This photo is no longer in the gallery’s list. You can still save your changes to it; closing without saving discards them.')}</span>}
          {dirty && <span className="ml-2 inline-flex items-center gap-1 text-warning-text"><span className="h-1.5 w-1.5 rounded-full bg-warning" />{t('photoEditor.unsaved', 'Not saved')}</span>}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-1">
        {icon(t('photoEditor.actions.previous', 'Previous photo'), <ChevronLeft className="h-4 w-4" />, () => onStep(-1))}
        {icon(t('photoEditor.actions.next', 'Next photo'), <ChevronRight className="h-4 w-4" />, () => onStep(1))}
        <div role="radiogroup" aria-label={t('photoEditor.compare.label', 'Before and after')} className="mx-1 flex items-center rounded-lg border border-line p-0.5">
          {COMPARE_MODES.map((mode) => (
            <button
              key={mode}
              type="button"
              role="radio"
              aria-checked={compare === mode}
              aria-label={compareLabels[mode]}
              title={compareLabels[mode]}
              onClick={() => onCompare(mode)}
              className={`rounded-md p-1.5 ${compare === mode ? 'bg-accent-soft text-heading' : 'text-body hover:bg-hover'}`}
            >
              {COMPARE_ICONS[mode]}
            </button>
          ))}
        </div>
        {markings.count > 0 && (
          <Button variant={markings.on ? 'secondary' : 'ghost'} size="sm" aria-pressed={markings.on} leftIcon={<PencilLine className="h-4 w-4" />} onClick={onMarkings}>
            {t('photoEditor.markings.toggle', { count: markings.count, defaultValue: 'Markings ({{count}})' })}
          </Button>
        )}
        {icon(t('photoEditor.actions.undo', 'Undo'), <Undo2 className="h-4 w-4" />, onUndo, { disabled: !canUndo || !ready })}
        {icon(t('photoEditor.actions.redo', 'Redo'), <Redo2 className="h-4 w-4" />, onRedo, { disabled: !canRedo || !ready })}
        {icon(t('photoEditor.actions.copy', 'Copy settings'), <Copy className="h-4 w-4" />, onCopy, { disabled: !ready })}
        {icon(t('photoEditor.actions.paste', 'Paste settings'), <ClipboardPaste className="h-4 w-4" />, onPaste, { disabled: !canPaste || !ready })}
        <Button variant="ghost" size="sm" leftIcon={<Layers className="h-4 w-4" />} disabled={!ready} onClick={onCopyTo}>
          {t('photoEditor.actions.copyTo', 'Copy to photos…')}
        </Button>
        {icon(t('photoEditor.actions.hidePanels', 'Hide panels'), <PanelRightClose className="h-4 w-4" />, onHidePanels)}
        {fullscreen !== null && icon(
          fullscreen ? t('photoEditor.actions.leaveFullscreen', 'Leave fullscreen') : t('photoEditor.actions.fullscreen', 'Fullscreen'),
          fullscreen ? <Minimize className="h-4 w-4" /> : <Maximize className="h-4 w-4" />,
          onFullscreen,
        )}
        <Button
          variant={secondDisplay ? 'secondary' : 'ghost'}
          size="icon-sm"
          aria-pressed={secondDisplay}
          aria-label={t('photoEditor.actions.secondDisplay', 'Second display')}
          title={t('photoEditor.actions.secondDisplayTitle', 'Second display: the photo large in a window of its own, for another screen')}
          onClick={onSecondDisplay}
        >
          <MonitorUp className="h-4 w-4" />
        </Button>
        {icon(t('photoEditor.actions.shortcuts', 'Keyboard shortcuts'), <Keyboard className="h-4 w-4" />, onShortcuts, { expanded: shortcutsOpen })}
        <Button variant="primary" size="sm" isLoading={saving} disabled={!dirty || !ready} leftIcon={<Save className="h-4 w-4" />} onClick={onSave}>
          {t('photoEditor.actions.save', 'Save')}
        </Button>
      </div>
    </header>
  );
};
