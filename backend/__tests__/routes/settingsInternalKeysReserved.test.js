/**
 * Keys the website builder, the photo editor and the beta-only gate keep in
 * app_settings for themselves (markers, seed times, settings with their own
 * route) are never written through the generic settings writers, on either
 * channel. Forging website_draft_legacy_import, for one, would let a
 * settings.security holder have the next editor visit replace an edited
 * website draft with the old landing page.
 */
const request = require('supertest');
const {
  bootCrmDb, seedMinimal, assignAdminRole, mintAdminToken, buildRouteApp,
} = require('../integration/helpers/crmDb');
const { decodeSettingValue } = require('../helpers/settingValue');
const { setBuildChannelOverride } = require('../../src/utils/releaseChannel');

const INTERNAL_KEYS = [
  'website_draft_legacy_import',
  'website_legacy_landing_migrated',
  'website_builder_flag_seeded_at',
  'website_captcha_provider',
  'website_contact_recipients',
  'photo_editor_settings',
  'photo_editor_auto_develop_raw',
];
const WRITERS = ['general', 'security', 'analytics', 'seo'];

describe('internal app_settings keys and the generic settings writers', () => {
  let db; let cleanup; let app; let token;

  beforeAll(async () => {
    ({ db, cleanup } = await bootCrmDb());
    const { adminId } = await seedMinimal(db);
    await assignAdminRole(db, adminId, 'super_admin');
    token = mintAdminToken(adminId);
    app = buildRouteApp('/api/admin/settings', require('../../src/routes/adminSettings'));
  }, 120000);
  afterAll(async () => { setBuildChannelOverride('beta'); if (cleanup) await cleanup(); });

  const storedValue = async (key) => {
    const row = await db('app_settings').where({ setting_key: key }).first();
    return row ? decodeSettingValue(db, row.setting_value) : undefined;
  };

  describe.each(['beta', 'stable'])('on %s', (channel) => {
    beforeAll(async () => {
      setBuildChannelOverride(channel);
      for (const key of INTERNAL_KEYS) {
        // eslint-disable-next-line no-await-in-loop
        await db('app_settings').where({ setting_key: key }).del();
        // eslint-disable-next-line no-await-in-loop
        await db('app_settings').insert({ setting_key: key, setting_value: JSON.stringify('original'), setting_type: 'general', updated_at: new Date().toISOString() });
      }
    });

    test.each(WRITERS)('PUT /%s leaves every internal key as it is', async (writer) => {
      const body = Object.fromEntries(INTERNAL_KEYS.map((key) => [key, 'forged']));
      const res = await request(app).put(`/api/admin/settings/${writer}`).set('Authorization', `Bearer ${token}`).send(body);
      expect([200, 400]).toContain(res.status);
      for (const key of INTERNAL_KEYS) {
        // eslint-disable-next-line no-await-in-loop
        expect([key, await storedValue(key)]).toEqual([key, 'original']);
      }
    });
  });
});
