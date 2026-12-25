import { expect, it } from 'vitest';
import i18n from '../config';
import ar from '../locales/ar.json';
import en from '../locales/en.json';

it('uses the native language detector, Arabic plurals and document direction', async () => {
  const previous = i18n.language;
  try {
    await i18n.changeLanguage('ar-PS');
    expect(i18n.resolvedLanguage).toBe('ar');
    expect(document.documentElement.lang).toBe('ar');
    expect(document.documentElement.dir).toBe('rtl');
    expect(i18n.t('settings.general.customerLanguage')).toBe('لغة المعرض والضيوف');
    expect(i18n.t('events.languages.default')).toBe('لغة نصوصك');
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
  check(en.events, ar.events);
  check(en.photos, ar.photos);
  check(en.categories, ar.categories);
  check(en.upload, ar.upload);
  check(en.admin.photos, ar.admin.photos);
  check(en.feedback, ar.feedback);
  check(en.filter, ar.filter);
  check(en.export, ar.export);
  check(en.settings.general, ar.settings.general);
  check(en.gallery, ar.gallery);
  check(en.adminLogin, ar.adminLogin);
  check(en.acceptInvitation, ar.acceptInvitation);
  check(en.userManagement, ar.userManagement);
  check(en.roleEditor, ar.roleEditor);
  check(en.clientAccess, ar.clientAccess);
});
