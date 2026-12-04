/**
 * The photo editor's toolbar (issue 2619): the photo's name and place in the
 * list, moving on, the compare modes, undo, copying settings, saving.
 */
import React, { useContext, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ChevronDown, ChevronLeft, ChevronRight, ClipboardPaste, Columns2, Copy, Film, Grid3X3, Image as ImageIcon, Keyboard, Layers, Maximize, Minimize,
  MonitorUp, PanelRightClose, PencilLine, Redo2, Rows2, Save, SplitSquareHorizontal, SplitSquareVertical, Square, SquareDashed, Undo2, X,
} from 'lucide-react';
import { Badge, Button } from '../../components/common';
import { EditorIsTop } from './editorLayer';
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
  /** Save the edit as a new photo next to this one; null where the studio does not offer it. */
  onSaveDuplicate: (() => void) | null;
  /** The working edit changes something: there is an edit to put on a copy. */
  canDuplicate: boolean;
  /** The single view or the grid of all photos. */
  view: 'loupe' | 'grid';
  onView: (view: 'loupe' | 'grid') => void;
  /** Whether the filmstrip shows. */
  filmstrip: boolean;
  onFilmstrip: () => void;
}

/**
 * Save, with "Save as duplicate" beside it in a menu: the edit goes onto
 * this photo (the default), or onto a copy of it while it stays as it is.
 */
const SaveButton: React.FC<{
  disabled: boolean; duplicateDisabled: boolean; saving: boolean; onSave: () => void; onSaveDuplicate: (() => void) | null;
}> = ({ disabled, duplicateDisabled, saving, onSave, onSaveDuplicate }) => {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  const editorIsTop = useContext(EditorIsTop);
  useEffect(() => {
    if (!open) return undefined;
    const away = (event: PointerEvent) => { if (!boxRef.current?.contains(event.target as Node)) setOpen(false); };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      // A dialog over the editor takes its Escape; under it the menu is what Escape closes first.
      if (!editorIsTop()) return;
      event.stopPropagation();
      setOpen(false);
    };
    document.addEventListener('pointerdown', away);
    window.addEventListener('keydown', escape, true);
    return () => {
      document.removeEventListener('pointerdown', away);
      window.removeEventListener('keydown', escape, true);
    };
  }, [open, editorIsTop]);
  const save = <Button variant="primary" size="sm" isLoading={saving} disabled={disabled} leftIcon={<Save className="h-4 w-4" />} onClick={onSave} className={onSaveDuplicate ? 'rounded-r-none' : undefined}>{t('photoEditor.actions.save', 'Save')}</Button>;
  if (!onSaveDuplicate) return save;
  const choose = (action: () => void) => () => { setOpen(false); action(); };
  return (
    <div ref={boxRef} className="relative flex">
      {save}
      <Button
        variant="primary"
        size="icon-sm"
        className="ml-px rounded-l-none"
        aria-label={t('photoEditor.save.more', 'More ways to save')}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={(disabled && duplicateDisabled) || saving}
        onClick={() => setOpen((now) => !now)}
      >
        <ChevronDown className="h-4 w-4" />
      </Button>
      {open && (
        <div role="menu" className="absolute right-0 top-full z-20 mt-1 w-64 rounded-lg border border-line bg-panel p-1 shadow-large">
          <button type="button" role="menuitem" disabled={disabled} className="block w-full rounded-md px-3 py-2 text-left text-sm hover:bg-hover disabled:opacity-50" onClick={choose(onSave)}>
            <span className="block text-heading">{t('photoEditor.save.overwrite', 'Save')}</span>
            <span className="block text-xs text-muted">{t('photoEditor.save.overwriteHelp', 'The edit goes onto this photo.')}</span>
          </button>
          <button type="button" role="menuitem" disabled={duplicateDisabled} className="block w-full rounded-md px-3 py-2 text-left text-sm hover:bg-hover disabled:opacity-50" onClick={choose(onSaveDuplicate)}>
            <span className="block text-heading">{t('photoEditor.save.duplicate', 'Save as duplicate')}</span>
            <span className="block text-xs text-muted">{t('photoEditor.save.duplicateHelp', 'A new photo with the edit, right after this one. This photo stays as it is.')}</span>
          </button>
        </div>
      )}
    </div>
  );
};

export const EditorToolbar: React.FC<EditorToolbarProps> = ({
  name, raw, position, gone, dirty, ready, saving, canUndo, canRedo, canPaste, compare, markings, shortcutsOpen, fullscreen, secondDisplay,
  onSecondDisplay, onFullscreen, onHidePanels, onCompare, onMarkings, onClose, onStep, onUndo, onRedo, onCopy, onPaste, onCopyTo, onShortcuts, onSave,
  onSaveDuplicate, canDuplicate, view, onView, filmstrip, onFilmstrip,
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
        <div role="radiogroup" aria-label={t('photoEditor.view.label', 'View')} className="mr-1 flex items-center rounded-lg border border-line p-0.5">
          {(['loupe', 'grid'] as const).map((one) => (
            <button
              key={one}
              type="button"
              role="radio"
              aria-checked={view === one}
              aria-label={one === 'grid' ? t('photoEditor.view.grid', 'All photos (grid)') : t('photoEditor.view.loupe', 'Single photo')}
              title={one === 'grid' ? t('photoEditor.view.grid', 'All photos (grid)') : t('photoEditor.view.loupe', 'Single photo')}
              onClick={() => onView(one)}
              className={`rounded-md p-1.5 ${view === one ? 'bg-accent-soft text-heading' : 'text-body hover:bg-hover'}`}
            >
              {one === 'grid' ? <Grid3X3 className="h-4 w-4" /> : <ImageIcon className="h-4 w-4" />}
            </button>
          ))}
        </div>
        {view === 'loupe' && (
        <>
        {icon(t('photoEditor.actions.previous', 'Previous photo'), <ChevronLeft className="h-4 w-4" />, () => onStep(-1))}
        {icon(t('photoEditor.actions.next', 'Next photo'), <ChevronRight className="h-4 w-4" />, () => onStep(1))}
        <button
          type="button"
          aria-pressed={filmstrip}
          aria-label={t('photoEditor.filmstrip.toggle', 'Filmstrip')}
          title={t('photoEditor.filmstrip.toggle', 'Filmstrip')}
          onClick={onFilmstrip}
          className={`rounded-md p-1.5 ${filmstrip ? 'bg-accent-soft text-heading' : 'text-body hover:bg-hover'}`}
        >
          <Film className="h-4 w-4" />
        </button>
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
        </>
        )}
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
        {view === 'loupe' && <SaveButton disabled={!ready || !dirty} duplicateDisabled={!ready || !canDuplicate} saving={saving} onSave={onSave} onSaveDuplicate={onSaveDuplicate} />}
      </div>
    </header>
  );
};
