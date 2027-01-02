import React, { createContext, useContext, useLayoutEffect, useRef } from 'react';
import i18n from '../i18n/config';
import { toast } from 'react-toastify';
import { api } from '../config/api';

const endpoint = '/admin/users/me/language';
const LanguageContext = createContext<(code: string) => void>(() => {});
export const useAdminLanguage = () => useContext(LanguageContext);

// Serialize writes from Settings and the header within each validated session.
export function AdminLanguage({ userId, preferredLanguage, children }: {
  userId?: number;
  preferredLanguage?: string | null;
  children: React.ReactNode;
}) {
  const session = useRef<{ saving: boolean; pending?: string } | null>(null);

  useLayoutEffect(() => {
    if (!userId) return;
    const current = { saving: false };
    session.current = current;
    void i18n.changeLanguage(preferredLanguage || undefined);
    return () => {
      session.current = null;
      void i18n.changeLanguage();
    };
  }, [userId, preferredLanguage]);

  const choose = async (language: string) => {
    const current = session.current;
    if (!current) return;
    current.pending = language;
    if (current.saving) return;
    current.saving = true;
    try {
      while (session.current === current && current.pending) {
        const code: string = current.pending;
        current.pending = undefined;
        try {
          await api.put(endpoint, { language: code });
          if (session.current === current) await i18n.changeLanguage(code);
        } catch {
          if (session.current === current) toast.error(i18n.t('toast.saveError'));
        }
      }
    } finally {
      current.saving = false;
    }
  };

  return <LanguageContext.Provider value={choose}>{children}</LanguageContext.Provider>;
}
