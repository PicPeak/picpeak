import { rememberBrowserLanguage } from '../browserDetector';
import { afterEach, describe, expect, it } from 'vitest';
import { createMemoryRouter } from 'react-router-dom';
import i18n, { syncLanguageScope } from '../config';

const previousLanguage = i18n.language;
afterEach(async () => {
  syncLanguageScope(window.location.pathname);
  await i18n.changeLanguage(previousLanguage);
  for (const key of ['i18nextLng', 'picpeakGuestLng']) localStorage.removeItem(key);
  for (const key of ['i18next', 'picpeakGuestLng']) document.cookie = key + '=; Max-Age=0; path=/';
});

describe('admin and guest language preferences', () => {
  it('restores English and LTR on Back and Arabic and RTL on Forward', async () => {
    const router = createMemoryRouter([{ path: '*' }], { initialEntries: ['/admin/events'] });
    syncLanguageScope(router.state.location.pathname);
    router.subscribe(({ location }) => syncLanguageScope(location.pathname));
    try {
      rememberBrowserLanguage('en');
      await i18n.changeLanguage('en');
      await router.navigate('/gallery/wedding');
      rememberBrowserLanguage('ar');
      await i18n.changeLanguage('ar');
      expect(document.documentElement.dir).toBe('rtl');
      expect(localStorage.getItem('i18nextLng')).toBe('en');
      expect(document.cookie).toContain('i18next=en');
      await router.navigate(-1);
      expect(i18n.resolvedLanguage).toBe('en');
      expect(document.documentElement.lang).toBe('en');
      expect(document.documentElement.dir).toBe('ltr');
      await router.navigate(1);
      expect(i18n.resolvedLanguage).toBe('ar');
      expect(document.documentElement.dir).toBe('rtl');
    } finally {
      router.dispose();
    }
  });

  it('preserves a pre-existing admin preference across public pages', async () => {
    localStorage.setItem('i18nextLng', 'ar');
    rememberBrowserLanguage('en');
    await i18n.changeLanguage('en');
    syncLanguageScope('/customer/dashboard');
    syncLanguageScope('/admin/login');
    expect(i18n.resolvedLanguage).toBe('ar');
    syncLanguageScope('/gallery/test');
    expect(i18n.resolvedLanguage).toBe('en');
  });

  it('uses separate cookies when the local storage entries are missing', async () => {
    syncLanguageScope('/admin/settings');
    rememberBrowserLanguage('de');
    await i18n.changeLanguage('de');
    syncLanguageScope('/gallery/test');
    rememberBrowserLanguage('ar');
    await i18n.changeLanguage('ar');
    localStorage.removeItem('i18nextLng');
    localStorage.removeItem('picpeakGuestLng');
    syncLanguageScope('/admin');
    expect(i18n.resolvedLanguage).toBe('de');
    syncLanguageScope('/customer/login');
    expect(i18n.resolvedLanguage).toBe('ar');
  });
});
