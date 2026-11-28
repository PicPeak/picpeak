import React, { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, Modal } from '../../components/common';

interface CloseDialogProps {
  open: boolean;
  saving: boolean;
  onSave: () => void;
  onDiscard: () => void;
  /** Also what Escape and a click beside the dialog mean: nothing is lost by dismissing it. */
  onKeep: () => void;
}

/** Closing the photo editor with unsaved changes (issue 2619): save, discard or keep editing. */
export const CloseDialog: React.FC<CloseDialogProps> = ({ open, saving, onSave, onDiscard, onKeep }) => {
  const { t } = useTranslation();
  // Enter after the Escape that asked presses this one: the work is kept.
  const saveRef = useRef<HTMLButtonElement>(null);
  return (
    <Modal
      open={open}
      onClose={onKeep}
      size="sm"
      className="ui-dark"
      title={t('photoEditor.close.title', 'Save the edit?')}
      initialFocusRef={saveRef}
      footer={(
        <>
          <Button variant="ghost" onClick={onKeep}>{t('photoEditor.close.keep', 'Keep editing')}</Button>
          <Button variant="danger" onClick={onDiscard}>{t('photoEditor.close.discard', 'Discard')}</Button>
          <Button ref={saveRef} variant="primary" isLoading={saving} onClick={onSave}>{t('photoEditor.close.save', 'Save and close')}</Button>
        </>
      )}
    >
      <p className="text-sm text-body">{t('photoEditor.close.message', 'This photo has changes that are not saved yet.')}</p>
    </Modal>
  );
};
