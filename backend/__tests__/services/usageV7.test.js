/**
 * usage.v7 (issue 1636): installation totals, 30-day activity totals, the
 * fixed website-block and project-part lists, the 30-day recency bit per
 * used signal, the Folio layout, and the presence checks of the new keys.
 *
 * Timestamps are written as ISO strings (CLAUDE.md: Dates under Jest+SQLite
 * are stored as "[object Object]").
 */
const fs = require('fs');
const path = require('path');
const knex = require('knex');
const { UsageService } = require('../../src/usage/UsageService');
const p = require('../../src/usage/protocol.cjs');
const { expandSnapshot } = require('../../src/usage/expandedSnapshot');
const { capabilityKeys } = require('../../src/usage/capabilityRules');

const now = Date.parse('2026-12-08T12:00:00.000Z');
const daysAgo = (days) => new Date(now - days * 24 * 60 * 60 * 1000).toISOString();
const migrations = path.resolve(__dirname, '../../migrations/core');

async function bootDb() {
  const db = knex({ client: 'sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  for (const file of fs.readdirSync(migrations).filter((name) => /^\d+_product_usage/.test(name)).sort())
    await require(path.join(migrations, file)).up(db);
  const table = (name, build) => db.schema.createTable(name, (t) => { t.increments('id'); build(t); });
  await db.schema.createTable('app_settings', (t) => { t.string('setting_key').primary(); t.text('setting_value'); });
  await db.schema.createTable('feature_flags', (t) => { t.string('key').primary(); t.boolean('value'); });
  await table('events', (t) => {
    t.text('color_theme'); t.string('external_path'); t.integer('css_template_id');
    t.boolean('allow_downloads').defaultTo(true); t.integer('download_limit');
    t.string('guest_name_mode').defaultTo('off'); t.boolean('show_credits_to_guests').defaultTo(false);
    t.boolean('external_watch').defaultTo(false); t.boolean('moderate_guest_uploads').defaultTo(false);
    t.string('embed_token'); t.string('access_code'); t.boolean('is_priced').defaultTo(false);
    t.boolean('print_sales_enabled').defaultTo(false); t.string('default_photo_sort');
  });
  await table('photos', (t) => { t.integer('event_id'); t.string('media_type'); t.timestamp('deleted_at'); });
  await table('css_templates', (t) => { t.boolean('is_enabled'); });
  for (const name of ['email_configs', 'mail_accounts']) await table(name, (t) => t.string('smtp_host'));
  await table('whatsapp_configs', (t) => { t.boolean('enabled'); t.string('phone_number_id'); t.string('access_token'); });
  await table('customer_accounts', (t) => t.boolean('is_active'));
  await table('projects', (t) => t.string('created_at'));
  await table('website_documents', (t) => { t.string('state'); t.text('document'); });
  await table('access_logs', (t) => { t.string('action'); t.string('photo_id'); t.string('timestamp'); t.string('ip_address'); });
  await table('activity_logs', (t) => { t.string('activity_type'); t.integer('actor_id'); t.string('actor_name'); t.string('created_at'); });
  for (const name of ['project_briefs', 'customer_hour_entries', 'quotes', 'contracts', 'invoices', 'customer_documents', 'booking_requests'])
    await table(name, (t) => t.integer('project_id'));
  await table('customer_groups', (t) => t.boolean('is_archived'));
  await table('contract_templates', (t) => t.string('status'));
  await table('contract_signers', (t) => t.integer('contract_id'));
  await table('quote_line_item_presets', (t) => t.boolean('is_active'));
  await table('quote_templates', (t) => t.string('status'));
  await table('pricing_factors', (t) => t.boolean('is_active'));
  await table('pdf_fonts', (t) => t.boolean('is_active'));
  await table('customer_contacts', (t) => { t.integer('customer_account_id'); t.boolean('is_active'); t.string('email'); });
  await table('customer_logins', (t) => { t.string('email'); t.string('password_hash'); });
  await table('event_admin_assignments', (t) => t.integer('event_id'));
  await table('admin_webauthn_credentials', (t) => t.string('name'));
  return db;
}

const consent = (db, version) =>
  db('product_usage_state').where({ id: 1 }).update({ status: 'active', consent_version: p.CONSENT_VERSIONS[version] });

describe('usage.v7', () => {
  let db, client, clock;
  beforeEach(async () => {
    db = await bootDb();
    clock = now;
    client = new UsageService(db, { now: () => clock, secret: 'v7-test-only-secret'.repeat(3) });
    await consent(db, 'usage.v7');
  });
  afterEach(async () => db?.destroy());

  test('a v7 report carries exact totals, activity, lists and validates against the wire schema', async () => {
    await db('events').insert([
      { allow_downloads: false }, { download_limit: 5 }, { color_theme: 'galleryFolio' },
    ]);
    await db('photos').insert([
      { event_id: 1, media_type: 'image' }, { event_id: 1, media_type: null },
      { event_id: 2, media_type: 'video' }, { event_id: 2, media_type: 'video', deleted_at: daysAgo(1) },
    ]);
    await db('customer_accounts').insert([{ is_active: true }, { is_active: true }, { is_active: false }]);
    await db('projects').insert([{ created_at: daysAgo(3) }, { created_at: daysAgo(31) }]);
    await db('website_documents').insert({ state: 'draft', document: JSON.stringify({
      pages: [
        { blocks: [{ type: 'hero', text: 'PRIVATE headline' }, { type: 'faq' }, { type: 'PRIVATE-unknown' }] },
        { blocks: [{ type: 'hero' }, { type: 'customHtml' }] },
      ],
      menu: { items: [{ label: 'PRIVATE' }, {}, {}] },
    }) });
    await db('access_logs').insert([
      { action: 'download', photo_id: '7', timestamp: daysAgo(1), ip_address: '203.0.113.9' },
      { action: 'download', photo_id: '8', timestamp: daysAgo(29) },
      { action: 'download', photo_id: '9', timestamp: daysAgo(40) },
      { action: 'download', photo_id: null, timestamp: daysAgo(2) },
      { action: 'download_all', timestamp: daysAgo(2) },
      { action: 'download_selected', timestamp: daysAgo(5) },
      { action: 'download_all_presigned', timestamp: daysAgo(45) },
      { action: 'view', timestamp: daysAgo(1) },
    ]);
    await db('activity_logs').insert([
      { activity_type: 'customer_login', actor_id: 1, actor_name: 'PRIVATE@example.test', created_at: daysAgo(1) },
      { activity_type: 'customer_login', actor_id: 1, created_at: daysAgo(2) },
      { activity_type: 'customer_login', actor_id: 2, created_at: daysAgo(10) },
      { activity_type: 'customer_login', actor_id: 3, created_at: daysAgo(60) },
      { activity_type: 'event_created', actor_id: 9, created_at: daysAgo(1) },
    ]);
    await db('quotes').insert([{ project_id: 1 }, { project_id: null }]);
    await db('project_briefs').insert({ project_id: 2 });
    await db('booking_requests').insert({ project_id: null });

    const report = await client.snapshot();
    expect(report.inventory).toEqual({
      galleries: 3, photos: 2, videos: 1, customers: 2, projects: 2,
      galleries_downloads_disabled: 1, galleries_download_limit: 1, website_pages: 2, website_menu_items: 3,
    });
    expect(Object.keys(report.inventory)).toEqual(p.inventoryKeysFor('usage.v7'));
    expect(report.activity).toEqual({
      guest_downloads: 2, guest_zip_downloads: 3, portal_logins: 3, portal_customers: 2, projects_created: 1,
    });
    expect(report.website_blocks).toEqual(['customHtml', 'faq', 'hero']);
    expect(report.project_parts).toEqual(['brief', 'quotes']);
    expect(report.gallery_layouts).toContain('gallery-folio');
    expect(Object.keys(report.features)).toHaveLength(119);
    expect(JSON.stringify(report)).not.toMatch(/PRIVATE|203\.0\.113/);
    const identity = p.generateIdentity();
    const envelope = p.signPacket(p.makePacket(identity, 'report', 1, report, 'usage.v7'), identity, new Date(now));
    expect(p.verifyEnvelope(envelope, now).payload).toEqual(report);
  });

  test('an empty installation without the optional tables still reports zeros', async () => {
    for (const name of ['website_documents', 'access_logs', 'activity_logs', 'projects', 'booking_requests'])
      await db.schema.dropTable(name);
    const report = await client.preview();
    expect(report.inventory.website_pages).toBe(0);
    expect(report.inventory.projects).toBe(0);
    expect(report.activity).toEqual({ guest_downloads: 0, guest_zip_downloads: 0, portal_logins: 0, portal_customers: 0, projects_created: 0 });
    expect(report.website_blocks).toEqual([]);
    expect(report.project_parts).toEqual([]);
  });

  test('a v6 report keeps exactly its v6 shape and reports Folio as other', async () => {
    await consent(db, 'usage.v6');
    await db('events').insert({ color_theme: 'galleryFolio' });
    await db('access_logs').insert({ action: 'download', photo_id: '1', timestamp: daysAgo(1) });
    const queries = [];
    db.on('query', (q) => queries.push(q.sql));
    await client.markUsed(['crm', 'photo_editor']);
    const report = await client.snapshot();
    expect(Object.keys(report).sort()).toEqual(['features', 'gallery_layouts', 'generated_at', 'inventory', 'picpeak_version', 'report_date']);
    expect(report.inventory).toEqual({ galleries: 1, photos: 0 });
    expect(report.gallery_layouts).toEqual(['other']);
    expect(Object.keys(report.features)).toEqual(p.featureKeysFor('usage.v6'));
    expect(report.features.crm).toEqual({ configured: false, used: true });
    expect(report.features).not.toHaveProperty('photo_editor');
    // No day is kept under a consent that promised no action time.
    expect(await db('product_usage_markers').select('feature', 'last_used_day')).toEqual([{ feature: 'crm', last_used_day: null }]);
    expect(queries.some((sql) => /access_logs|activity_logs/.test(sql))).toBe(false);
    const identity = p.generateIdentity();
    const envelope = p.signPacket(p.makePacket(identity, 'report', 1, report, 'usage.v6'), identity, new Date(now));
    expect(p.verifyEnvelope(envelope, now).payload).toEqual(report);
  });

  test('used_30d follows the day of the last observation and ignores markers without one', async () => {
    clock = Date.parse('2026-11-01T08:00:00.000Z');
    await client.markUsed(['crm_quotes']);
    clock = Date.parse('2026-11-09T23:59:00.000Z');
    await client.markUsed(['crm_invoices']);
    clock = now;
    await client.markUsed(['crm']);
    // A marker from before migration 393.
    await db('product_usage_markers').insert({ feature: 'crm_contracts' });
    expect(await db('product_usage_markers').where({ feature: 'crm' }).first('last_used_day'))
      .toEqual({ last_used_day: '2026-12-08' });
    const { features } = await client.preview();
    expect(features.crm).toEqual({ configured: false, used: true, used_30d: true });
    expect(features.crm_invoices).toEqual({ configured: false, used: true, used_30d: true }); // day 29
    expect(features.crm_quotes).toEqual({ configured: false, used: true, used_30d: false }); // day 37
    expect(features.crm_contracts).toEqual({ configured: false, used: true, used_30d: false });
    expect(features.contract_multi_signer).toEqual({ configured: false });
    // Same-day use writes nothing; a later day moves the marker forward only.
    clock = now + 60 * 60 * 1000;
    const queries = [];
    db.on('query', (q) => queries.push(q.sql));
    await client.markUsed(['crm']);
    expect(queries.find((sql) => /insert into/.test(sql))).toMatch(/last_used_day < excluded/);
    clock = Date.parse('2026-12-07T10:00:00.000Z');
    await client.markUsed(['crm']);
    expect(await db('product_usage_markers').where({ feature: 'crm' }).first('last_used_day'))
      .toEqual({ last_used_day: '2026-12-08' });
  });

  test('applied custom CSS counts as used in the last 30 days', async () => {
    await db('app_settings').insert({ setting_key: 'general_custom_css', setting_value: JSON.stringify('body{}') });
    expect((await client.preview()).features.custom_css).toEqual({ configured: true, used: true, used_30d: true });
  });

  test('a backup to the configured rsync destination is rsync use, only under v7', async () => {
    await db('app_settings').insert({ setting_key: 'backup_destination_type', setting_value: JSON.stringify('rsync') });
    await client.markUsed(['backup'], { legacyFeatures: ['backup'], destinationBackup: true });
    expect((await db('product_usage_markers').pluck('feature')).sort()).toEqual(['backup', 'rsync_backups']);
    await db('product_usage_markers').delete();
    await consent(db, 'usage.v6');
    await client.markUsed(['backup'], { legacyFeatures: ['backup'], destinationBackup: true });
    expect(await db('product_usage_markers').pluck('feature')).toEqual(['backup']);
  });

  test('presence checks answer only whether something exists', async () => {
    const snap = (flags = {}) => expandSnapshot(db, {
      features: p.emptyFeatures('usage.v1'), flags, used: new Set(), recent: new Set(), now, version: 'usage.v7',
    });
    const before = await snap();
    for (const key of ['crm_customer_groups', 'contract_templates', 'contract_multi_signer', 'crm_quote_catalog',
      'crm_pricing_factors', 'pdf_custom_fonts', 'crm_project_brief', 'customer_portal_multi_login', 'gallery_download_limit',
      'gallery_default_download_limit', 'gallery_photo_credits', 'gallery_password_recovery', 'share_mount_watch', 'gallery_team',
      'guest_upload_moderation', 'gallery_embed', 'gallery_event_code', 'photo_sales', 'print_sales', 'website_published',
      'analytics_umami', 'analytics_rybbit', 'analytics_provider_api', 'admin_passkeys', 'rsync_backups'])
      expect([key, before[key].configured]).toEqual([key, false]);
    expect(before.contract_signing_reminders.configured).toBe(true);

    await db('customer_groups').insert([{ is_archived: true }]);
    await db('contract_templates').insert({ status: 'draft' });
    await db('contract_signers').insert([{ contract_id: 1 }, { contract_id: 2 }]);
    await db('quote_templates').insert({ status: 'archived' });
    await db('pricing_factors').insert({ is_active: false });
    await db('customer_contacts').insert({ customer_account_id: 99, is_active: true, email: 'orphan@example.test' });
    await db('events').insert({ embed_token: 'PRIVATE', print_sales_enabled: true });
    expect(await snap()).toEqual(before); // archived, draft, single-signer, orphan contact, switch off

    await db('customer_groups').insert({ is_archived: false });
    await db('contract_templates').insert({ status: 'published' });
    await db('contract_signers').insert({ contract_id: 1 });
    await db('quote_line_item_presets').insert({ is_active: true });
    await db('pricing_factors').insert({ is_active: true });
    await db('pdf_fonts').insert({ is_active: true });
    await db('project_briefs').insert({ project_id: 4 });
    await db('customer_accounts').insert({ is_active: true });
    // A contact without its own password is not a second login.
    await db('customer_contacts').insert({ customer_account_id: 1, is_active: true, email: 'Second@example.test' });
    expect((await snap()).customer_portal_multi_login.configured).toBe(false);
    await db('customer_logins').insert({ email: 'second@example.test', password_hash: 'x' });
    await db('events').insert({ download_limit: 3, guest_name_mode: 'optional', external_watch: true,
      moderate_guest_uploads: true, access_code: 'PRIVATE', is_priced: true });
    await db('event_admin_assignments').insert({ event_id: 1 });
    await db('admin_webauthn_credentials').insert({ name: 'PRIVATE' });
    await db('website_documents').insert({ state: 'published', document: '{}' });
    await db('app_settings').insert([
      { setting_key: 'event_default_download_limit', setting_value: '10' },
      { setting_key: 'security_gallery_password_recoverable', setting_value: 'true' },
      { setting_key: 'backup_destination_type', setting_value: JSON.stringify('rsync') },
      { setting_key: 'backup_rsync_host', setting_value: JSON.stringify('PRIVATE.example.test') },
      { setting_key: 'analytics_rybbit_api_key', setting_value: JSON.stringify('PRIVATE') },
      // Read from the report's own database, never the global connection.
      { setting_key: 'analytics_tracker_provider', setting_value: JSON.stringify('rybbit') },
      { setting_key: 'analytics_rybbit_url', setting_value: JSON.stringify('https://PRIVATE.example.test') },
      { setting_key: 'analytics_rybbit_website_id', setting_value: JSON.stringify('PRIVATE') },
    ]);
    const after = await snap({ embed: true, printSales: true });
    for (const key of ['crm_customer_groups', 'contract_templates', 'contract_multi_signer', 'crm_quote_catalog',
      'crm_pricing_factors', 'pdf_custom_fonts', 'crm_project_brief', 'customer_portal_multi_login', 'gallery_download_limit',
      'gallery_default_download_limit', 'gallery_photo_credits', 'gallery_password_recovery', 'share_mount_watch', 'gallery_team',
      'guest_upload_moderation', 'gallery_embed', 'gallery_event_code', 'photo_sales', 'print_sales', 'website_published',
      'analytics_rybbit', 'analytics_provider_api', 'admin_passkeys', 'rsync_backups'])
      expect([key, after[key].configured]).toEqual([key, true]);
    expect(after.analytics_umami.configured).toBe(false);
    expect(JSON.stringify(after)).not.toContain('PRIVATE');
  });

  test('beta-only switches are not effective on a stable build', async () => {
    const channel = require('../../src/utils/releaseChannel');
    channel.setBuildChannelOverride('stable');
    try {
      const result = await expandSnapshot(db, {
        features: p.emptyFeatures('usage.v1'), flags: { photoEditor: true, websiteBuilder: true, albumProducts: true },
        used: new Set(), now, version: 'usage.v7',
      });
      expect(result.photo_editor.configured).toBe(false);
      expect(result.website_builder.configured).toBe(false);
      expect(result.album_products.configured).toBe(true);
    } finally {
      channel.setBuildChannelOverride(null);
    }
  });

  test('the upgrade invitation is recorded per schema', async () => {
    await consent(db, 'usage.v6');
    expect(await client.status()).toMatchObject({ consent_update_available: true, upgrade_prompt_shown: false });
    await client.markPromptShown();
    expect(await client.status()).toMatchObject({ consent_update_available: true, upgrade_prompt_shown: true });
    expect(await db('product_usage_state').where({ id: 1 }).first('consent_prompt_version'))
      .toEqual({ consent_prompt_version: 'usage.v7' });
  });

  test('migration 393 is idempotent and reversible', async () => {
    const migration = require(path.join(migrations, '393_product_usage_v7.js'));
    await migration.up(db);
    await migration.down(db);
    expect(await db.schema.hasColumn('product_usage_markers', 'last_used_day')).toBe(false);
    expect(await db.schema.hasColumn('product_usage_state', 'consent_prompt_version')).toBe(false);
    await migration.down(db);
    await migration.up(db);
    expect(await db.schema.hasColumn('product_usage_markers', 'last_used_day')).toBe(true);
  });
});

test('layoutsFor adds gallery-folio from usage.v7 only', () => {
  expect(p.layoutsFor('usage.v7')).toContain('gallery-folio');
  for (const version of ['usage.v2', 'usage.v6']) expect(p.layoutsFor(version)).not.toContain('gallery-folio');
});

test.each([
  ['PUT', '/photos/1/photos/2/edit', ['photo_management', 'photo_editor']],
  ['POST', '/photos/1/photos/moderation', ['photo_management', 'guest_upload_moderation']],
  ['POST', '/quote-catalog/templates/1/quotes', ['crm', 'crm_quotes', 'document_templates']],
  ['POST', '/contract-templates/1/preview', ['document_templates']],
])('v7 route rules keep the v6 meaning of %s %s', (method, url, keys) => {
  expect(capabilityKeys(method, url).sort()).toEqual([...keys].sort());
});
