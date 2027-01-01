import React, { createContext, useContext, useEffect, useRef } from 'react';
import i18n from '../i18n/config';
import { toast } from 'react-toastify';
import { api } from '../config/api';

const endpoint = '/admin/users/me/language';
const LanguageContext = createContext<(code: string) => void>(() => {});
export const useAdminLanguage = () => useContext(LanguageContext);

// Share a single read and write lock across the header and Settings. An
// account is authoritative only after session validation, never from storage.
export function AdminLanguage({ userId, children }: {
  userId?: number;
  children: React.ReactNode;
}) {
  const session = useRef<{ saving: boolean; changed: boolean } | null>(null);

  useEffect(() => {
    if (!userId) return;
    const current = { saving: false, changed: false };
    session.current = current;
    void api.get<{ language: string | null }>(endpoint).then(({ data }) => {
      if (session.current === current && !current.changed) {
        void i18n.changeLanguage(data.language || undefined);
      }
    }).catch(() => {
      // A preference read must never prevent sign-in.
      if (session.current === current && !current.changed) void i18n.changeLanguage();
    });
    return () => {
      session.current = null;
      void i18n.changeLanguage();
    };
  }, [userId]);

  const choose = async (language: string) => {
    const current = session.current;
    if (!current || current.saving) return;
    current.saving = true;
    try {
      await api.put(endpoint, { language });
      if (session.current !== current) return;
      current.changed = true;
      await i18n.changeLanguage(language);
    } catch {
      if (session.current === current) toast.error(i18n.t('toast.saveError'));
    } finally {
      current.saving = false;
    }
  };

  return <LanguageContext.Provider value={choose}>{children}</LanguageContext.Provider>;
}
