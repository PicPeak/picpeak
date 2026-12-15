import React from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { Inbox } from 'lucide-react';
import type { InvoiceLineIncomingSource } from '../../services/bills.service';

/**
 * Marks a line that re-bills an incoming invoice and links to that document,
 * so the admin can find the supplier proof without knowing where the line
 * came from. Not a link for an admin without accounting.view, nor for a
 * document the inbox would not open for them (`openable`, the ownership rule).
 */
export const IncomingSourceTag: React.FC<{ source: InvoiceLineIncomingSource; linked: boolean }> = ({ source, linked }) => {
  const { t } = useTranslation();
  const mode = source.mode === 'passthrough'
    ? t('bills.lineSource.passthrough', 'Pass-through item')
    : t('bills.lineSource.rebill', 'Re-billed cost');
  const doc = [source.supplierName || t('bills.lineSource.unknownSupplier', 'Supplier'), source.supplierInvoiceNumber]
    .filter(Boolean).join(' · ');
  const label = t('bills.lineSource.label', '{{mode}} · incoming invoice {{doc}}', { mode, doc });
  const body = (
    <>
      <Inbox className="w-3.5 h-3.5 shrink-0 mt-px" aria-hidden="true" />
      {/* Wraps: German runs long, and the supplier number at the end matters. */}
      <span className="min-w-0 break-words">{label}</span>
    </>
  );
  return linked && source.openable ? (
    <Link
      to={`/admin/accounting/inbox?doc=${source.id}`}
      className="mt-1 flex items-start gap-1 text-xs text-accent hover:underline whitespace-normal"
    >
      {body}
    </Link>
  ) : (
    <span className="mt-1 flex items-start gap-1 text-xs text-muted whitespace-normal">{body}</span>
  );
};
