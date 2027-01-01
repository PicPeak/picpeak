import { Archive, Download } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button, Modal } from '../common';
import { formatFileSize } from '../../utils/fileSize';
import { MAX_WEB_SHARE_FILES, MAX_WEB_SHARE_BYTES, type MobileChoice, type DownloadAction } from '../../utils/selectionDownload';

// Keep the value and unit together in RTL text.
const fileSize = (bytes: number) => `\u2066${formatFileSize(bytes)}\u2069`;

export function MobileDownloadDialog({ choice, choose }: {
  choice: MobileChoice;
  choose: (action: DownloadAction) => void;
}) {
  const { t } = useTranslation();
  const { mode, total, bytes, mixed } = choice;
  const direct = mode === 'ios' || mode === 'android';
  const done = mode === 'started';
  const hint = mode === 'ios' && mixed ? 'media' : mode;
  return (
    <Modal open size="sm" galleryTheme layerClassName="z-[10000]"
      title={direct ? t('gallery.mobileDownload.title') : t('gallery.download')}
      onClose={() => choose(done ? 'done' : 'cancel')}>
      <div className="space-y-4 text-start text-sm text-theme">
        <p className="font-semibold">
          {t('gallery.mobileDownload.items', { total })}
          {bytes && <> · {t('gallery.mobileDownload.about', { size: fileSize(bytes) })}</>}
        </p>
        <p>{t(`gallery.mobileDownload.${hint}`, {
          total, limit: MAX_WEB_SHARE_FILES, max: fileSize(MAX_WEB_SHARE_BYTES),
        })}</p>
        <div className="flex flex-col gap-2">
          {direct && <Button className="whitespace-normal" onClick={() => choose('direct')} leftIcon={<Download size={16} />}>
            {mode === 'ios' ? t('gallery.saveToPhotos.save') : t('gallery.mobileDownload.individual')}
          </Button>}
          {done && <Button onClick={() => choose('done')}>{t('common.done')}</Button>}
          <Button className="whitespace-normal" variant={direct || done ? 'outline' : 'primary'}
            onClick={() => choose('zip')} leftIcon={<Archive size={16} />}>
            {t('gallery.mobileDownload.zip')}
          </Button>
          {!done && <Button variant="ghost" onClick={() => choose('cancel')}>{t('common.cancel')}</Button>}
        </div>
      </div>
    </Modal>
  );
}
