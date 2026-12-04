/**
 * Beta-only features (photo editor, website builder) on a stable build: the
 * stored flag value is kept, but everything reads them off, Settings ›
 * Features reports them unavailable and they cannot be switched on. On a beta
 * build nothing changes.
 */
const request = require('supertest');
const {
  bootCrmDb, seedMinimal, assignAdminRole, mintAdminToken, buildRouteApp, setFeatureFlags,
} = require('../integration/helpers/crmDb');
const { setBuildChannelOverride } = require('../../src/utils/releaseChannel');

const truthy = (v) => v === true || v === 1 || v === '1';

describe('beta-only feature flags', () => {
  let db; let cleanup; let flagsApp; let presetsApp; let token;
  // Loaded after bootCrmDb: it opens the database connection.
  const isFeatureEnabled = (key) => require('../../src/middleware/requireFeatureFlag').isFeatureEnabled(key);
  const invalidateFeatureFlagCache = () => require('../../src/middleware/requireFeatureFlag').invalidateFeatureFlagCache();

  const auth = (r) => r.set('Authorization', `Bearer ${token}`);
  const stored = async (key) => db('feature_flags').where({ key }).first();
  const useChannel = (channel) => { setBuildChannelOverride(channel); invalidateFeatureFlagCache(); };

  beforeAll(async () => {
    ({ db, cleanup } = await bootCrmDb());
    const { adminId } = await seedMinimal(db);
    await assignAdminRole(db, adminId, 'super_admin');
    token = mintAdminToken(adminId);
    flagsApp = buildRouteApp('/api/admin/feature-flags', require('../../src/routes/adminFeatureFlags'));
    presetsApp = buildRouteApp('/api/admin/photo-edit-presets', require('../../src/routes/adminPhotoEditPresets'));
  }, 120000);

  afterAll(async () => { useChannel('beta'); if (cleanup) await cleanup(); });

  beforeEach(async () => {
    useChannel('beta');
    await setFeatureFlags(db, { photoEditor: true, websiteBuilder: true });
  });

  describe('on stable', () => {
    beforeEach(() => useChannel('stable'));

    it('reads both flags off although they are stored on', async () => {
      expect(await isFeatureEnabled('photoEditor')).toBe(false);
      expect(await isFeatureEnabled('websiteBuilder')).toBe(false);
      expect(await isFeatureEnabled('galleries')).toBe(true);
    });

    it('GET reports them off and unavailable', async () => {
      const res = await auth(request(flagsApp).get('/api/admin/feature-flags'));
      expect(res.status).toBe(200);
      expect(res.body.photoEditor).toBe(false);
      expect(res.body.websiteBuilder).toBe(false);
      expect(res.body.unavailable).toEqual(['photoEditor', 'websiteBuilder']);
    });

    it('PUT refuses to switch one on and leaves the stored value alone', async () => {
      const res = await auth(request(flagsApp).put('/api/admin/feature-flags')).send({ photoEditor: true });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('FEATURE_UNAVAILABLE');
      expect(res.body.flags).toEqual(['photoEditor']);
      expect(truthy((await stored('photoEditor')).value)).toBe(true);
    });

    it('saving the Features tab as GET returned it keeps the stored values', async () => {
      const current = await auth(request(flagsApp).get('/api/admin/feature-flags'));
      const { unavailable, ...flags } = current.body;
      const before = await stored('websiteBuilder');
      const res = await auth(request(flagsApp).put('/api/admin/feature-flags')).send({ ...flags, calendar: !flags.calendar });
      expect(res.status).toBe(200);
      expect(res.body.calendar).toBe(!flags.calendar);
      expect(res.body.photoEditor).toBe(false);
      expect(res.body.websiteBuilder).toBe(false);
      expect(res.body.unavailable).toEqual(['photoEditor', 'websiteBuilder']);
      expect(truthy((await stored('photoEditor')).value)).toBe(true);
      const after = await stored('websiteBuilder');
      expect(truthy(after.value)).toBe(true);
      expect(String(after.updated_at)).toBe(String(before.updated_at));
      // The audit diff does not claim a change that did not happen.
      const log = await db('activity_logs').where({ activity_type: 'feature_flags_updated' }).orderBy('id', 'desc').first();
      const meta = typeof log.metadata === 'string' ? JSON.parse(log.metadata) : log.metadata;
      expect(Object.keys(meta.changed)).toContain('calendar');
      expect(Object.keys(meta.changed)).not.toEqual(expect.arrayContaining(['photoEditor']));
      expect(Object.keys(meta.changed)).not.toEqual(expect.arrayContaining(['websiteBuilder']));
    });

    it('a gated route answers exactly as with the flag off', async () => {
      const onStable = await auth(request(presetsApp).get('/api/admin/photo-edit-presets/settings'));
      useChannel('beta');
      await setFeatureFlags(db, { photoEditor: false });
      const flagOff = await auth(request(presetsApp).get('/api/admin/photo-edit-presets/settings'));
      expect(onStable.status).toBe(403);
      expect(onStable.body).toEqual(flagOff.body);
    });
  });

  describe('on beta', () => {
    it('reads the stored values and offers both flags', async () => {
      expect(await isFeatureEnabled('photoEditor')).toBe(true);
      const res = await auth(request(flagsApp).get('/api/admin/feature-flags'));
      expect(res.body.photoEditor).toBe(true);
      expect(res.body.websiteBuilder).toBe(true);
      expect(res.body.unavailable).toEqual([]);
      const settings = await auth(request(presetsApp).get('/api/admin/photo-edit-presets/settings'));
      expect(settings.status).toBe(200);
    });

    it('PUT switches them as before', async () => {
      const off = await auth(request(flagsApp).put('/api/admin/feature-flags')).send({ websiteBuilder: false });
      expect(off.status).toBe(200);
      expect(off.body.websiteBuilder).toBe(false);
      expect(truthy((await stored('websiteBuilder')).value)).toBe(false);
      const on = await auth(request(flagsApp).put('/api/admin/feature-flags')).send({ websiteBuilder: true });
      expect(on.status).toBe(200);
      expect(on.body.websiteBuilder).toBe(true);
    });
  });
});
