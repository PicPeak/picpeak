import React from 'react';
import { useTranslation } from 'react-i18next';

/** One line above a form that this role may see but not change (UX.md § 3). */
export const ReadOnlyNotice: React.FC<{ children?: React.ReactNode }> = ({ children }) => {
  const { t } = useTranslation();
  return (
    <p className="text-sm rounded-lg border border-line bg-inset text-body px-4 py-3">
      {children ?? t('events.settingsTab.readOnly', 'You can see these settings but not change them.')}
    </p>
  );
};
