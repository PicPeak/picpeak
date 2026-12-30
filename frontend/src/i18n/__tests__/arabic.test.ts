import { expect, it } from 'vitest';
import i18n from '../config';
import { formatMoney } from '../../utils/money';
import ar from '../locales/ar.json';
import en from '../locales/en.json';

it('uses the native language detector, Arabic plurals and document direction', async () => {
  const previous = i18n.language;
  try {
    await i18n.changeLanguage('ar-PS');
    expect(i18n.resolvedLanguage).toBe('ar');
    expect(formatMoney(1250.75, 'USD')).toContain('1,250.75');
    expect(document.documentElement.lang).toBe('ar');
    expect(document.documentElement.dir).toBe('rtl');
    expect(i18n.t('settings.general.customerLanguage')).toBe('لغة المعرض والضيوف');
    expect(i18n.t('events.languages.default')).toBe('لغة نصوصك');
    expect(i18n.t('photoSales.purchased')).toBe('تم الشراء');
    expect(i18n.t('photoSales.linkedCustomer', { id: 123 })).toBe('الزبون رقم 123');
    for (const count of [0, 1, 2, 3, 11, 100]) {
      expect(i18n.t('gallery.downloadSelected', { count })).toContain('تنزيل الصور');
    }
    await i18n.changeLanguage('en');
    expect(document.documentElement.dir).toBe('ltr');
  } finally {
    await i18n.changeLanguage(previous);
  }
});

it('keeps settings, gallery texts and access controls translated', () => {
  function check(source: object, target: object) {
    for (const [key, value] of Object.entries(source)) {
      const translated = target[key as keyof typeof target];
      if (typeof value === 'string') {
        expect(translated).toEqual(expect.stringMatching(/\S/));
        const tokens = (s: string) => (s.match(/{{.*?}}/g) || []).sort();
        expect(tokens(translated)).toEqual(tokens(value));
      } else {
        check(value, translated);
      }
    }
  }
  check(en.events.languages, ar.events.languages);
  check(en.photos, ar.photos);
  check(en.categories, ar.categories);
  check(en.upload, ar.upload);
  check(en.admin.photos, ar.admin.photos);
  check(en.feedback.submissions, ar.feedback.submissions);
  check(en.filter, ar.filter);
  check(en.export, ar.export);
  check(en.settings.general, ar.settings.general);
  check(en.gallery, ar.gallery);
  check(en.customer, ar.customer);
  check(en.customers.photoOrders, ar.customers.photoOrders);
  // The customer orders card shares its status labels with the gallery orders tab.
  check(Object.fromEntries(Object.entries(en.photoSales).filter(([key]) =>
    key.startsWith('status') || key === 'loadingOrders' || key === 'purchasedAt'
  )), ar.photoSales);
  check(en.publicContract, ar.publicContract);
  check(en.contractSigning, ar.contractSigning);
  check(en.quoteResponse, ar.quoteResponse);
  check(en.adminLogin, ar.adminLogin);
  check(en.acceptInvitation, ar.acceptInvitation);
  check(en.userManagement, ar.userManagement);
  check(en.roleEditor, ar.roleEditor);
  check(en.clientAccess, ar.clientAccess);
});

// The admin catalog is partial. Validate every translated entry without requiring
// unrelated admin features added upstream to be translated in the same PR.
it('keeps Arabic placeholders in sync with English, including extra plural forms', () => {
  const tokens = (s: string) => (s.match(/{{.*?}}/g) || []).sort();
  function visit(values: object, source: Record<string, unknown>, prefix: string) {
    for (const [key, value] of Object.entries(values)) {
      const reference = source[key] ?? source[key.replace(/_(zero|two|few|many)$/, '_other')];
      const path = prefix + key;
      if (typeof value === 'string') {
        expect(value, path).toMatch(/\S/);
        expect(reference, path).toBeTypeOf('string');
        expect(tokens(value), path).toEqual(tokens(reference as string));
      } else {
        visit(value, reference as Record<string, unknown>, path + '.');
      }
    }
  }
  visit(ar, en, '');
});
