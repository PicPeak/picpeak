/**
 * Real-DB integration test for PR #2903 (Privacy-safe anonymized support bundle):
 * - Verifies `config.json` reads real `feature_flags` (`key`/`value`) and
 *   preserves `security_session_timeout_minutes` without over-redaction.
 * - Verifies `migrations.json` reads real `migrations` (`filename`/`applied_at`).
 * - Verifies `support_bundles_single_pending_idx` enforces a single pending row
 *   across replicas at the DB level.
 */
'use strict';

const fs = require('fs');
const StreamZip = require('node-stream-zip');

const { bootCrmDb, seedMinimal, setFeatureFlags } = require('./helpers/crmDb');

describe('support bundle real-DB collection & multi-replica uniqueness', () => {
  let db;
  let cleanup;
  let adminId;
  let supportBundleService;

  beforeAll(async () => {
    ({ db, cleanup } = await bootCrmDb());
    ({ adminId } = await seedMinimal(db));
    supportBundleService = require('../../src/services/supportBundleService');
  }, 120000);

  afterAll(async () => {
    if (cleanup) await cleanup();
  });

  test('collects real feature_flags (key/value), migrations (filename), and preserves security_session_timeout_minutes', async () => {
    await setFeatureFlags(db, { contracts: true, documents: false });
    await db('app_settings')
      .insert({
        setting_key: 'security_session_timeout_minutes',
        setting_value: '90',
        setting_type: 'security',
      })
      .onConflict('setting_key')
      .merge();

    const { bundle, buildPromise } = await supportBundleService.createSupportBundle({
      admin: { id: adminId, username: 'admin' },
      timeWindowHours: 24,
      components: ['config', 'migrations'],
    });
    await buildPromise;

    const row = await db('support_bundles').where({ id: bundle.id }).first();
    expect(row.status).toBe('ready');
    expect(row.file_path).toBeTruthy();
    expect(fs.existsSync(row.file_path)).toBe(true);

    const zip = new StreamZip.async({ file: row.file_path });
    try {
      const configJson = JSON.parse((await zip.entryData('config.json')).toString('utf8'));
      expect(configJson.featureFlags.contracts).toBe(true);
      expect(configJson.featureFlags.documents).toBe(false);
      expect(configJson.appSettings.security_session_timeout_minutes).toBe(90);

      const migrationsJson = JSON.parse((await zip.entryData('migrations.json')).toString('utf8'));
      expect(migrationsJson.count).toBeGreaterThan(0);
      expect(migrationsJson.migrations.some((m) => m.filename === '412_support_bundles.js')).toBe(true);
    } finally {
      await zip.close();
    }

    await supportBundleService.deleteSupportBundle(bundle.id, { id: adminId, username: 'admin' });
  });

  test('partial unique index prevents two concurrent pending rows at the database level', async () => {
    const nowIso = new Date().toISOString();
    const expIso = new Date(Date.now() + 3600000).toISOString();
    const firstId = 'sb_aaaaaaaaaaaaaaaa';
    const secondId = 'sb_bbbbbbbbbbbbbbbb';

    await db('support_bundles').insert({
      id: firstId,
      status: 'pending',
      options_json: '{}',
      created_at: nowIso,
      expires_at: expIso,
    });

    await expect(
      db('support_bundles').insert({
        id: secondId,
        status: 'pending',
        options_json: '{}',
        created_at: nowIso,
        expires_at: expIso,
      }),
    ).rejects.toThrow();

    // Clean up pending row
    await db('support_bundles').where({ id: firstId }).del();
  });
});
