import React, { useEffect, useRef, useState } from 'react';
import { Download, ImageDown } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from 'react-toastify';
import { Button, Modal } from '../common';
import { setShareTapHost, type ShareTapRequest } from '../../services/shareTapPrompt';

/**
 * Asks for one more tap when iOS refused the share sheet because the tap
 * that started the download had expired (issue 2787). "Save to Photos" calls
 * navigator.share() inside this tap; the other button hands over the file or
 * the zip instead. Dismissing the share sheet keeps the prompt open.
 */
export const SaveToPhotosPrompt: React.FC = () => {
  const { t } = useTranslation();
  const [request, setRequest] = useState<ShareTapRequest | null>(null);
  // The share sheet is opening (codex review): until it settles, a second
  // tap must not start another share, nor fall back to the zip.
  const [sharing, setSharing] = useState(false);
  const saveRef = useRef<HTMLButtonElement>(null);

  // The request handed to this prompt, set at once rather than on the next
  // render (codex review): one that arrives just before an unmount is still
  // settled by it.
  const pendingRef = useRef<ShareTapRequest | null>(null);
  useEffect(() => () => {
    pendingRef.current?.resolve('dismissed');
    pendingRef.current = null;
  }, []);
  useEffect(() => setShareTapHost({
    show: (next) => {
      if (pendingRef.current) {
        next.resolve('fallback');
        return;
      }
      // One at a time: a second request while one is open falls back (above).
      pendingRef.current = next;
      setRequest(next);
    },
    // The gallery or its access changed: these files are not for the page
    // any more (codex review).
    cancel: () => {
      pendingRef.current?.resolve('dismissed');
      pendingRef.current = null;
      setRequest(null);
      setSharing(false);
    },
    tooLarge: () => toast.info(t('gallery.saveToPhotos.tooLarge', 'These photos are too large to save to Photos at once (over 30 MB), so they come as a zip. Select fewer to save them to Photos.')),
  }), [t]);
  // The request on screen, for the share's late answers (codex review): one
  // cancelled while its sheet was opening must not close the next one.
  const activeRef = useRef<ShareTapRequest | null>(null);
  activeRef.current = request;

  if (!request) return null;

  const close = (choice: 'shared' | 'dismissed' | 'fallback') => {
    request.resolve(choice);
    if (pendingRef.current === request) pendingRef.current = null;
    setRequest(null);
    setSharing(false);
  };

  const save = () => {
    if (sharing) return;
    setSharing(true);
    const mine = request;
    const stillMine = () => activeRef.current === mine;
    // Called inside the click, with nothing awaited before it: this tap is
    // the user gesture share() needs.
    navigator.share({ files: mine.files, ...(mine.title ? { title: mine.title } : {}) })
      .then(() => { if (stillMine()) close('shared'); })
      .catch((error: DOMException) => {
        if (!stillMine()) return;
        // Sheet dismissed: stay here, the guest may still want the zip.
        if (error?.name === 'AbortError') {
          setSharing(false);
          return;
        }
        close('fallback');
      });
  };

  return (
    <Modal
      open
      onClose={() => { if (!sharing) close('dismissed'); }}
      title={t('gallery.saveToPhotos.title', 'Save to Photos')}
      size="sm"
      // Above the gallery's own bands (z-[60]) and its lightbox, like the
      // download-size dialog (codex review).
      layerClassName="z-[10000]"
      initialFocusRef={saveRef}
      footer={
        <>
          <Button variant="outline" onClick={() => close('fallback')} disabled={sharing} leftIcon={<Download className="w-4 h-4" />}>
            {request.fallback === 'zip'
              ? t('gallery.saveToPhotos.zipInstead', 'Download zip instead')
              : t('gallery.saveToPhotos.fileInstead', 'Download file instead')}
          </Button>
          <Button ref={saveRef} variant="primary" onClick={save} disabled={sharing} leftIcon={<ImageDown className="w-4 h-4" />}>
            {t('gallery.saveToPhotos.save', 'Save to Photos')}
          </Button>
        </>
      }
    >
      <p className="text-sm text-body">
        {t('gallery.saveToPhotos.body', 'Your download is ready. Tap Save to Photos, then choose Save Image in the share sheet.')}
      </p>
    </Modal>
  );
};
