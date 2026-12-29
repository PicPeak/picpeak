import React from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowDown, ArrowUp } from 'lucide-react';
import { PermissionGate } from '../../../../components/admin/PermissionGate';

interface ReorderButtonsProps {
  name: string;
  canMoveUp: boolean;
  canMoveDown: boolean;
  disabled: boolean;
  onMoveUp: () => void;
  onMoveDown: () => void;
}

const btnCls = 'p-1.5 rounded hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-30 disabled:cursor-not-allowed';

export const ReorderButtons: React.FC<ReorderButtonsProps> = ({
  name,
  canMoveUp,
  canMoveDown,
  disabled,
  onMoveUp,
  onMoveDown,
}) => {
  const { t } = useTranslation();
  return (
    <PermissionGate permission="quotes.manage">
      <div className="inline-flex items-center gap-0.5">
        <button
          type="button"
          onClick={onMoveUp}
          disabled={disabled || !canMoveUp}
          aria-label={t('quotes.catalog.moveUp', 'Move {{name}} up', { name }) as string}
          className={btnCls}
        >
          <ArrowUp className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          onClick={onMoveDown}
          disabled={disabled || !canMoveDown}
          aria-label={t('quotes.catalog.moveDown', 'Move {{name}} down', { name }) as string}
          className={btnCls}
        >
          <ArrowDown className="w-3.5 h-3.5" />
        </button>
      </div>
    </PermissionGate>
  );
};
