import React, { createContext, useContext, useState, useEffect } from 'react';
import type { ReactNode } from 'react';
import { api } from '../config/api';
import { noteRestoreSignOut } from '../utils/restoreRelogin';
import { authService } from '../services';
import { AdminLanguage } from './AdminLanguage';
import type { AdminUser } from '../types';

interface AdminAuthContextType {
  isAuthenticated: boolean;
  user: AdminUser | null;
  login: (user: AdminUser) => void;
  logout: () => void;
  isLoading: boolean;
  mustChangePassword: boolean;
  updateUserProfile: (updates: Partial<AdminUser>) => void;
}

const AdminAuthContext = createContext<AdminAuthContextType | undefined>(undefined);

export const useAdminAuth = () => {
  const context = useContext(AdminAuthContext);
  if (!context) {
    throw new Error('useAdminAuth must be used within an AdminAuthProvider');
  }
  return context;
};

interface AdminAuthProviderProps {
  children: ReactNode;
}

export const AdminAuthProvider: React.FC<AdminAuthProviderProps> = ({ children }) => {
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [user, setUser] = useState<AdminUser | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [mustChangePassword, setMustChangePassword] = useState(false);

  useEffect(() => {
    // Check if user has a valid token on mount
    const checkAuth = async () => {
      try {
        const storedUser = sessionStorage.getItem('admin_user');
        if (storedUser) {
          try {
            setUser(JSON.parse(storedUser));
          } catch {
            sessionStorage.removeItem('admin_user');
          }
        }

        const response = await api.get<{ valid: boolean; type: string; adminUsername?: string; user?: string; adminUser?: AdminUser | null }>(
          '/auth/session'
        );

        if (response.data?.valid && response.data.type === 'admin') {
          setIsAuthenticated(true);
          // Redirect-established sessions (SSO, #798) never went through
          // login(), so sessionStorage has no user — hydrate from the
          // session payload. Server truth also refreshes stale local copies.
          if (response.data.adminUser) {
            setUser(response.data.adminUser);
            // Only login() used to set this, so a flagged admin arriving on a
            // fresh page load (a reload, or the gallery preview's notice
            // link) got no password-change dialog and a 403 on every call.
            setMustChangePassword(!!response.data.adminUser.mustChangePassword);
            sessionStorage.setItem('admin_user', JSON.stringify(response.data.adminUser));
          }
        } else {
          // A restore started in this tab may have ended the session before
          // any admin request saw the 401 (a reload in between).
          noteRestoreSignOut();
          sessionStorage.removeItem('admin_user');
          setIsAuthenticated(false);
          setUser(null);
        }
      } catch {
        // Auth check failed - user needs to login
        sessionStorage.removeItem('admin_user');
        setIsAuthenticated(false);
        setUser(null);
      } finally {
        setIsLoading(false);
      }
    };
    
    checkAuth();
  }, []);

  const login = (user: AdminUser) => {
    // The session itself is the cookie the login response set.
    setUser(user);
    setIsAuthenticated(true);
    setMustChangePassword(user.mustChangePassword || false);
    sessionStorage.setItem('admin_user', JSON.stringify(user));
  };

  const logout = () => {
    sessionStorage.removeItem('admin_user');
    authService.adminLogout();
    setIsAuthenticated(false);
    setUser(null);
    setMustChangePassword(false);
  };

  const updateUserProfile = (updates: Partial<AdminUser>) => {
    setUser((prev) => {
      if (!prev) {
        return prev;
      }
      const nextUser = { ...prev, ...updates };
      sessionStorage.setItem('admin_user', JSON.stringify(nextUser));
      return nextUser;
    });
  };

  return (
    <AdminAuthContext.Provider
      value={{
        isAuthenticated,
        user,
        login,
        logout,
        isLoading,
        mustChangePassword,
        updateUserProfile,
      }}
    >
      <AdminLanguage preferredLanguage={user?.preferredLanguage} userId={isAuthenticated ? user?.id : undefined}>{children}</AdminLanguage>
    </AdminAuthContext.Provider>
  );
};
