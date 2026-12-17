import React, { useEffect, useId, useRef, useState } from 'react';
import { Check, Copy, Facebook, Link2, Mail, MessageCircle, Share2, Twitter } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { copyText } from '../../utils/clipboard';

/**
 * "Share" button in the gallery header, next to Download.
 *
 * It hands out the gallery's own share link (the one the photographer sends
 * the client), so it gives nobody access the link does not already give. On a
 * touch device it opens the system share sheet (every app installed on the
 * phone); elsewhere, or when the sheet fails, a small panel: copy link, email
 * and the common apps. The panel is a plain disclosure (a button that shows
 * and hides a list), not an ARIA menu: Tab moves through it like any links,
 * and Escape closes it and puts focus back on the button.
 */

interface ShareButtonProps {
  /** Absolute gallery URL to share. */
  url: string;
  /** Gallery title: the share text and the email subject. */
  title: string;
}

type ShareTarget = { id: 'email' | 'whatsapp' | 'facebook' | 'x' | 'threads'; href: string };

export const buildShareTargets = (url: string, title: string): ShareTarget[] => {
  const u = encodeURIComponent(url);
  const text = encodeURIComponent(`${title} ${url}`);
  return [
    { id: 'email', href: `mailto:?subject=${encodeURIComponent(title)}&body=${u}` },
    { id: 'whatsapp', href: `https://wa.me/?text=${text}` },
    { id: 'facebook', href: `https://www.facebook.com/sharer/sharer.php?u=${u}` },
    { id: 'x', href: `https://x.com/intent/post?text=${encodeURIComponent(title)}&url=${u}` },
    { id: 'threads', href: `https://www.threads.net/intent/post?text=${text}` },
  ];
};

const TARGET_ICONS: Record<ShareTarget['id'], React.ReactNode> = {
  email: <Mail className="w-4 h-4" />,
  whatsapp: <MessageCircle className="w-4 h-4" />,
  facebook: <Facebook className="w-4 h-4" />,
  x: <Twitter className="w-4 h-4" />,
  threads: <Share2 className="w-4 h-4" />,
};

// The share sheet only on a touch screen: desktop browsers that have one
// (Safari, Edge on Windows) show a sheet without a copy action.
const isTouchDevice = () =>
  typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;

export const ShareButton: React.FC<ShareButtonProps> = ({ url, title }) => {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();

  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setOpen(false);
      buttonRef.current?.focus();
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  useEffect(() => {
    if (!copied) return undefined;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  const handleClick = async () => {
    if (!open && isTouchDevice() && typeof navigator.share === 'function') {
      try {
        await navigator.share({ title, url });
        return;
      } catch (err) {
        // The visitor closed the sheet: done. Anything else: the panel.
        if ((err as Error)?.name === 'AbortError') return;
      }
    }
    setOpen((o) => !o);
  };

  const handleCopy = async () => {
    try {
      await copyText(url);
      setCopied(true);
    } catch {
      // The link stays readable in the panel to copy by hand.
    }
  };

  const itemClass = 'w-full flex items-center gap-3 px-4 py-2 text-sm text-left text-theme hover-surface';

  return (
    <div ref={ref} className="relative">
      <button
        ref={buttonRef}
        type="button"
        onClick={handleClick}
        aria-label={t('gallery.share.button', 'Share')}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        className="gallery-btn gallery-btn-share inline-flex items-center gap-2 px-2 sm:px-3 h-9 text-sm font-medium rounded-lg border border-border-token bg-surface text-theme hover-surface focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2"
      >
        <Share2 className="w-4 h-4" />
        <span className="hidden sm:inline">{t('gallery.share.button', 'Share')}</span>
      </button>
      {open && (
        <div
          id={panelId}
          className="absolute right-0 mt-2 w-60 max-w-[calc(100vw-1rem)] bg-surface rounded-lg shadow-lg border border-border-token py-1 z-50"
        >
          <div className="flex items-center gap-2 px-4 py-2 text-xs text-muted-theme">
            <Link2 className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate" title={url}>{url}</span>
          </div>
          <ul>
            <li>
              <button type="button" onClick={handleCopy} className={itemClass}>
                {copied ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
                {copied ? t('gallery.share.copied', 'Link copied') : t('gallery.share.copyLink', 'Copy link')}
              </button>
            </li>
            {buildShareTargets(url, title).map((target) => (
              <li key={target.id}>
                <a
                  href={target.href}
                  target={target.id === 'email' ? undefined : '_blank'}
                  rel="noopener noreferrer"
                  onClick={() => setOpen(false)}
                  className={itemClass}
                >
                  {TARGET_ICONS[target.id]}
                  {target.id === 'email'
                    ? t('gallery.share.email', 'Email')
                    : { whatsapp: 'WhatsApp', facebook: 'Facebook', x: 'X', threads: 'Threads' }[target.id]}
                </a>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
};
