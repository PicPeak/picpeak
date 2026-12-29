/**
 * Customer mailbox (hello@) configuration — a second inbound IMAP box beyond
 * the accounting rechnungen@ one, stored in `mail_accounts` under the fixed
 * account_key 'customers'. Its mail feeds Messages → Customers ▸ Inbox (body
 * captured, attachments NOT routed to accounting). Shown when the `messaging`
 * feature flag is on. Styled to match the Incoming Mail card, and like it part
 * of the page's draft: the page's save bar saves it (see saveCard.ts).
 */
import { forwardRef, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Server, User, Lock, Eye, EyeOff, PlugZap, Inbox } from 'lucide-react';
import { Button, Card, ErrorState, Input, Loading } from '../common';
import { emailService, type MailAccount } from '../../services/email.service';
import { useMutationWithToast, useModal } from '../../hooks';
import { useSaveDraft } from '../../hooks/useSaveDraft';
import { mailPolicyError } from '../../utils/mailErrors';
import { useSaveCard, type SaveCardHandle, type SaveCardProps } from './saveCard';

const labelCls = 'block text-sm font-medium text-body mb-1';
const selectCls = 'w-full px-3 py-2 border border-line-strong bg-panel text-heading rounded-lg focus:ring-2 focus:ring-accent focus:border-accent-dark';

const ACCOUNT_KEY = 'customers';

const EMPTY: MailAccount = { account_key: ACCOUNT_KEY, imap_host: '', imap_port: 993, imap_secure: true, imap_user: '', imap_pass: '', imap_folder: 'INBOX', smtp_port: 587, smtp_secure: false, enabled: false };

/** SQLite answers 0/1 for the flags; the fields hold real booleans. */
const on = (v: unknown) => v === true || Number(v) === 1;
const toDraft = (row: MailAccount | undefined): MailAccount => (row
  ? {
    ...row,
    imap_port: row.imap_port ?? 993,
    imap_secure: on(row.imap_secure ?? true),
    imap_pass: row.imap_pass || '',
    imap_folder: row.imap_folder || 'INBOX',
    smtp_port: row.smtp_port ?? 587,
    smtp_secure: on(row.smtp_secure),
    enabled: on(row.enabled),
  }
  : EMPTY);

export const CustomerMailboxCard = forwardRef<SaveCardHandle, SaveCardProps>(({ onStateChange }, ref) => {
  const { t } = useTranslation();
  const { data, isLoading, isRefetching, refetch } = useQuery({ queryKey: ['mail-accounts'], queryFn: () => emailService.listMailAccounts() });
  const server = useMemo(() => (data ? toDraft(data.find((a) => a.account_key === ACCOUNT_KEY)) : null), [data]);
  const { draft: cfg, setDraft, isDirty, discard, markSaved } = useSaveDraft(server);
  const passwordVisibility = useModal();

  const set = (k: keyof MailAccount, v: any) => setDraft({ [k]: v });

  const save = useMutationWithToast({
    mutationFn: (cfg: MailAccount) => {
      if (!cfg.imap_host || !cfg.imap_port || !cfg.imap_user) {
        return Promise.reject(new Error(t('email.customerMailbox.requiredFields', 'Host, port and username are required.')));
      }
      return emailService.saveMailAccount({ ...cfg, account_key: ACCOUNT_KEY, label: 'Customers' });
    },
    successMessage: t('email.customerMailbox.savedToast', 'Customer mailbox saved.'),
    invalidateKeys: [['mail-accounts']],
    onSuccess: (_res, sent) => markSaved(sent),
    // Named, because it can fail next to an SMTP save that went through.
    errorMessage: (e: any) => `${t('email.customerMailbox.title', 'Customer mailbox (hello@)')}: ${mailPolicyError(e, t) || e?.response?.data?.error || e.message || 'Failed'}`,
  });
  useSaveCard(ref, onStateChange, {
    dirty: isDirty,
    saving: save.isPending,
    save: async () => { if (cfg) await save.mutateAsync(cfg); },
    discard,
  });

  const test = useMutationWithToast({
    mutationFn: () => emailService.testMailAccount({ ...cfg, account_key: ACCOUNT_KEY }),
    successMessage: (r) => t('email.customerMailbox.testOk', 'Connected to {{folder}} — {{messages}} messages, {{unseen}} unread.', { folder: r.folder, messages: r.messages, unseen: r.unseen }),
    errorMessage: (e: any) => mailPolicyError(e, t) || e?.response?.data?.error || e.message || t('email.customerMailbox.testFailed', 'Connection failed.'),
  });

  if (isLoading) return <Loading />;
  if (!cfg) {
    return <Card padding="md" className="mt-6"><ErrorState size="inline" onRetry={() => refetch()} retrying={isRefetching} /></Card>;
  }

  return (
    <Card padding="md" className="mt-6">
      <h2 className="text-lg font-semibold text-heading mb-1 flex items-center gap-2">
        <Inbox className="w-5 h-5 text-faint" />
        {t('email.customerMailbox.title', 'Customer mailbox (hello@)')}
      </h2>
      <p className="text-sm text-soft mb-4">
        {t('email.customerMailbox.subtitle', 'A second inbound mailbox for customer conversations. Its mail appears under Messages → Customers; attachments are not routed to Accounting.')}
      </p>

      <div className="space-y-4">
        <label className="flex items-center gap-2 text-sm text-body">
          <input type="checkbox" checked={!!cfg.enabled} onChange={(e) => set('enabled', e.target.checked)} />
          {t('email.customerMailbox.enabled', 'Poll this mailbox every minute')}
        </label>

        <div>
          <label className={labelCls}>{t('email.incoming.host', 'IMAP Host')} <span className="text-danger">*</span></label>
          <Input type="text" value={cfg.imap_host || ''} onChange={(e) => set('imap_host', e.target.value)} placeholder="imap.example.com" leftIcon={<Server className="w-5 h-5 text-faint" />} />
        </div>

        <div className="grid grid-cols-2 gap-4">
          <div>
            <label className={labelCls}>{t('email.incoming.port', 'Port')} <span className="text-danger">*</span></label>
            <Input type="number" value={cfg.imap_port ?? 993} onChange={(e) => set('imap_port', parseInt(e.target.value, 10) || 0)} placeholder="993" />
          </div>
          <div>
            <label className={labelCls}>{t('email.incoming.security', 'Security')}</label>
            <select className={selectCls} value={cfg.imap_secure ? 'ssl' : 'plain'} onChange={(e) => set('imap_secure', e.target.value === 'ssl')}>
              <option value="ssl">{t('email.incoming.ssl', 'SSL/TLS')}</option>
              <option value="plain">{t('email.incoming.plain', 'None / STARTTLS')}</option>
            </select>
          </div>
        </div>

        <div>
          <label className={labelCls}>{t('email.incoming.user', 'Username')} <span className="text-danger">*</span></label>
          <Input type="text" value={cfg.imap_user || ''} onChange={(e) => set('imap_user', e.target.value)} autoComplete="off" placeholder="hello@yourdomain.com" leftIcon={<User className="w-5 h-5 text-faint" />} />
        </div>

        <div>
          <label className={labelCls}>{t('email.incoming.pass', 'Password')}</label>
          <div className="relative">
            <Input type={passwordVisibility.isOpen ? 'text' : 'password'} value={cfg.imap_pass || ''} onChange={(e) => set('imap_pass', e.target.value)} autoComplete="new-password" placeholder={t('email.enterPassword', 'Enter password')} leftIcon={<Lock className="w-5 h-5 text-faint" />} />
            <button type="button" onClick={passwordVisibility.toggle} className="absolute right-3 top-3 text-faint hover:text-soft">
              {passwordVisibility.isOpen ? <EyeOff className="w-5 h-5" /> : <Eye className="w-5 h-5" />}
            </button>
          </div>
        </div>

        <div>
          <label className={labelCls}>{t('email.incoming.folder', 'Folder')}</label>
          <Input type="text" value={cfg.imap_folder || 'INBOX'} onChange={(e) => set('imap_folder', e.target.value)} placeholder="INBOX" />
        </div>

        <div className="pt-4 mt-1 border-t border-line">
          <div className="text-sm font-semibold text-body">
            {t('email.customerMailbox.outgoing', 'Outgoing (SMTP)')}
          </div>
          <p className="text-xs text-muted mt-0.5 mb-3">
            {t('email.customerMailbox.outgoingHint', 'Replies from this mailbox send from here. Leave blank to fall back to the global outgoing address.')}
          </p>
          <div className="space-y-4">
            <div>
              <label className={labelCls}>{t('email.customerMailbox.fromEmail', 'From address')}</label>
              <Input type="text" value={cfg.from_email || ''} onChange={(e) => set('from_email', e.target.value)} placeholder="hello@yourdomain.com" leftIcon={<User className="w-5 h-5 text-faint" />} />
            </div>
            <div>
              <label className={labelCls}>{t('email.customerMailbox.smtpHost', 'SMTP Host')}</label>
              <Input type="text" value={cfg.smtp_host || ''} onChange={(e) => set('smtp_host', e.target.value)} placeholder="smtp.example.com" leftIcon={<Server className="w-5 h-5 text-faint" />} />
            </div>
            <div className="grid grid-cols-2 gap-4">
              <div>
                <label className={labelCls}>{t('email.incoming.port', 'Port')}</label>
                <Input type="number" value={cfg.smtp_port ?? 587} onChange={(e) => set('smtp_port', parseInt(e.target.value, 10) || 0)} placeholder="587" />
              </div>
              <div>
                <label className={labelCls}>{t('email.incoming.security', 'Security')}</label>
                <select className={selectCls} value={cfg.smtp_secure ? 'ssl' : 'starttls'} onChange={(e) => set('smtp_secure', e.target.value === 'ssl')}>
                  <option value="ssl">{t('email.customerMailbox.smtpSsl', 'SSL (465)')}</option>
                  <option value="starttls">{t('email.customerMailbox.smtpStarttls', 'STARTTLS (587)')}</option>
                </select>
              </div>
            </div>
            <div>
              <label className={labelCls}>{t('email.customerMailbox.smtpUser', 'SMTP Username')}</label>
              <Input type="text" value={cfg.smtp_user || ''} onChange={(e) => set('smtp_user', e.target.value)} autoComplete="off" placeholder="hello@yourdomain.com" leftIcon={<User className="w-5 h-5 text-faint" />} />
            </div>
            <div>
              <label className={labelCls}>{t('email.customerMailbox.smtpPass', 'SMTP Password')}</label>
              <Input type={passwordVisibility.isOpen ? 'text' : 'password'} value={cfg.smtp_pass || ''} onChange={(e) => set('smtp_pass', e.target.value)} autoComplete="new-password" placeholder={t('email.enterPassword', 'Enter password')} leftIcon={<Lock className="w-5 h-5 text-faint" />} />
            </div>
          </div>
        </div>

        <div className="flex flex-wrap gap-2">
          <Button variant="outline" onClick={() => test.mutate()} isLoading={test.isPending} disabled={!cfg.imap_host || !cfg.imap_user} leftIcon={<PlugZap className="w-5 h-5" />} className="whitespace-nowrap">
            {t('email.incoming.test', 'Test connection')}
          </Button>
        </div>
      </div>
    </Card>
  );
});

CustomerMailboxCard.displayName = 'CustomerMailboxCard';

export default CustomerMailboxCard;
