import React from 'react';
import { useTranslation } from 'react-i18next';
import { Notice } from '../../../../components/common';

/** Own expenses are kept in CHF, so costs and profit in another currency lack them. */
export const ChfExpensesNotice: React.FC<{ currency: string }> = ({ currency }) => {
  const { t } = useTranslation();
  return <Notice tone="warning">{t('statistics.chfExpenses', 'Own expenses are kept in CHF and are not part of the figures in {{currency}}.', { currency })}</Notice>;
};
