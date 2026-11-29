/**
 * The photo editor's second display (issue 2619): a window with the picture
 * alone, for another screen. It follows the editor that opened it over
 * their channel (displaySync.ts) and draws with a renderer of its own, the
 * picture fetched through the editor's endpoints.
 */
import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';
import { Maximize, Minimize } from 'lucide-react';
import { Button } from '../../components/common';
import { DEFAULT_PARAMS } from './editMath';
import { resolveEditorKey } from './keymap';
import { type DisplayState, openDisplayEnd } from './displaySync';
import { PaneOverlays, StageStatus } from './StageParts';
import { useEditorSettings } from './useEditorSettings';
import { useFullscreen } from './useFullscreen';
import { useMarkings } from './useMarkings';
import { usePhotoEditSession } from './usePhotoEditSession';
import { useStageFrame } from './useStageFrame';
import { type CompareMode, FIT } from './viewLayout';

/** What the window shows: the result, the original, or the comparison the editor is in. */
type DisplayView = 'after' | 'before' | 'editor';
const VIEWS: DisplayView[] = ['after', 'before', 'editor'];
const NO_CLIPPING = { highlights: false, shadows: false };
const nothingToRefresh = () => {};

const DisplayWindow: React.FC = () => {
  const { t } = useTranslation();
  const [query] = useSearchParams();
  const sessionId = query.get('session') || '';
  // What the editor shows; null until it says, and after it closed.
  const [shown, setShown] = useState<DisplayState | null>(null);
  const [view, setView] = useState<DisplayView>('after');
  useEffect(() => {
    if (!sessionId) return undefined;
    const end = openDisplayEnd(sessionId, {
      onState: setShown,
      // The editor closed or let go: a window it opened closes; one that cannot waits for the next.
      onClosed: () => {
        setShown(null);
        window.close();
      },
    });
    // Closing the window unmounts nothing: the page says goodbye.
    window.addEventListener('pagehide', end.close);
    return () => {
      window.removeEventListener('pagehide', end.close);
      end.close();
    };
  }, [sessionId]);

  const session = usePhotoEditSession({ eventId: shown?.eventId ?? 0, photo: shown ? { id: shown.photoId } : undefined, onChanged: nothingToRefresh });
  const compare: CompareMode = !shown || view === 'editor' ? shown?.compare ?? 'after' : view;
  const params = shown?.params ?? DEFAULT_PARAMS;
  const { boxRef, renderer, layout } = useStageFrame(session, {
    params,
    mode: 'edit',
    compare,
    split: shown?.split ?? 0.5,
    // The editor's zoom while this shows what the editor shows; else the whole picture.
    zoom: shown && compare === shown.compare ? shown.zoom : FIT,
    clipping: NO_CLIPPING,
  });
  const markings = useMarkings(shown?.eventId ?? 0, shown?.markings ? shown.photoId : undefined);

  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  const fullscreen = useFullscreen(root);
  const toggleFullscreen = fullscreen.toggle;
  // The studio's keys, as in the editor.
  const { keymap } = useEditorSettings();
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const { key, code, ctrlKey, metaKey, shiftKey, altKey } = event;
      if (resolveEditorKey({ key, code, ctrlKey, metaKey, shiftKey, altKey, inText: false, inRange: false }, keymap) === 'fullscreen') toggleFullscreen();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [toggleFullscreen, keymap]);

  const labels: Record<DisplayView, string> = {
    after: t('photoEditor.display.after', 'After'),
    before: t('photoEditor.display.before', 'Before'),
    editor: t('photoEditor.display.asEditor', 'As in the editor'),
  };
  return (
    <div ref={setRoot} className="ui-dark fixed inset-0 bg-canvas text-body">
      <div ref={boxRef} data-stage-box className="relative h-full w-full select-none overflow-hidden">
        <div
          ref={session.canvasHostRef}
          role="img"
          className={`absolute inset-0 transition-opacity ${shown && session.loadState === 'ready' ? '' : 'opacity-0'}`}
          aria-label={compare === 'before' ? t('photoEditor.canvas.before', 'Original') : t('photoEditor.canvas.after', 'Edited preview')}
          data-backend={session.backend}
        />
        {shown && layout && layout.panes.map((pane) => (
          <PaneOverlays
            key={pane.before ? 'before' : 'after'}
            pane={pane}
            comparing={layout.panes.length > 1}
            markings={markings}
            highlighted={shown.highlighted}
            params={params}
            base={renderer}
            mode="edit"
          />
        ))}
        {shown ? <StageStatus session={session} /> : (
          <div role="status" className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-center text-sm">
            <p className="text-heading">{t('photoEditor.display.waiting', 'Waiting for the editor…')}</p>
            <p className="max-w-sm text-muted">{t('photoEditor.display.waitingHelp', 'Open a photo in the photo editor and choose “Second display” there. This window then shows the photo being edited.')}</p>
          </div>
        )}
      </div>
      {/* Out of the way in fullscreen: back under the pointer or the keyboard. */}
      <div className={`absolute right-3 top-3 flex items-center gap-2 rounded-lg bg-shell p-1 text-xs transition-opacity ${fullscreen.active ? 'opacity-0 focus-within:opacity-100 hover:opacity-100' : ''}`}>
        <div role="radiogroup" aria-label={t('photoEditor.display.show', 'Show')} className="flex items-center rounded-lg border border-line p-0.5">
          {VIEWS.map((one) => (
            <button
              key={one}
              type="button"
              role="radio"
              aria-checked={view === one}
              onClick={() => setView(one)}
              className={`rounded-md px-2 py-1 ${view === one ? 'bg-accent-soft text-heading' : 'text-body hover:bg-hover'}`}
            >
              {labels[one]}
            </button>
          ))}
        </div>
        {fullscreen.supported && (
          <Button size="sm" variant="ghost" leftIcon={fullscreen.active ? <Minimize className="h-4 w-4" /> : <Maximize className="h-4 w-4" />} onClick={toggleFullscreen}>
            {fullscreen.active ? t('photoEditor.display.leaveFullscreen', 'Leave fullscreen (F)') : t('photoEditor.display.fullscreen', 'Fullscreen (F)')}
          </Button>
        )}
      </div>
    </div>
  );
};

export default DisplayWindow;
