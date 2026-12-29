/**
 * Migration 401 fills pl email-template content on upgraded installs. Same
 * contract as migration 378 (pt): never overwrite a pl row an admin wrote,
 * and never leave a legacy-column-only template with a lone pl row that
 * English and German recipients would then receive.
 */

const path = require('path');
const fs = require('fs');
const os = require('os');
const knexFactory = require('knex');

const migration = require('../../migrations/core/401_pl_email_template_translations');
const { PL_EMAIL_TEMPLATES } = require('../../src/services/plEmailTemplates');
const { GALLERY_DELIVERY_TEMPLATES } = require('../../src/services/galleryDeliveryTemplates');

async function createSchema(db) {
  await db.schema.createTable('email_templates', (t) => {
    t.increments('id').primary();
    t.string('template_key').unique().notNullable();
    for (const lang of ['en', 'de']) {
      t.text(`subject_${lang}`); t.text(`body_html_${lang}`); t.text(`body_text_${lang}`);
    }
    t.text('variables');
  });
  await db.schema.createTable('email_template_translations', (t) => {
    t.increments('id').primary();
    t.integer('template_id').notNullable().references('id').inTable('email_templates').onDelete('CASCADE');
    t.string('language', 10).notNullable();
    t.text('subject'); t.text('body_html'); t.text('body_text');
    t.timestamp('created_at'); t.timestamp('updated_at');
    t.unique(['template_id', 'language']);
  });
}

async function insertTemplate(db, row) {
  const [inserted] = await db('email_templates').insert(row).returning('id');
  return typeof inserted === 'object' ? inserted.id : inserted;
}

const translation = (db, templateId, language) =>
  db('email_template_translations').where({ template_id: templateId, language }).first();

describe('migration 401 — pl email templates (SQLite)', () => {
  let db; let tmpDir; let ids;

  beforeAll(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'picpeak-mig398-'));
    db = knexFactory({ client: 'sqlite3', connection: { filename: path.join(tmpDir, 'db.sqlite') }, useNullAsDefault: true });
    await createSchema(db);
    const now = new Date().toISOString();
    ids = {
      plain: await insertTemplate(db, { template_key: 'gallery_created' }),
      edited: await insertTemplate(db, { template_key: 'gallery_expired' }),
      blank: await insertTemplate(db, { template_key: 'expiration_warning' }),
      legacy: await insertTemplate(db, {
        template_key: 'transfer_ready',
        subject_en: '{{transfer_title}} — your files are ready to download',
        body_html_en: '<p>Hello</p>',
        body_text_en: 'Hello',
        subject_de: '{{transfer_title}} — Ihre Dateien stehen bereit',
        body_html_de: '<p>Hallo</p>',
        body_text_de: 'Hallo',
      }),
    };
    await db('email_template_translations').insert([
      { template_id: ids.plain, language: 'en', subject: 'Ready', body_html: '<p>x</p>', body_text: 'x', created_at: now, updated_at: now },
      { template_id: ids.edited, language: 'en', subject: 'Expired', body_html: '<p>x</p>', body_text: 'x', created_at: now, updated_at: now },
      { template_id: ids.edited, language: 'pl', subject: 'Moja wersja', body_html: '<p>mój tekst</p>', body_text: 'mój tekst', created_at: now, updated_at: now },
      { template_id: ids.blank, language: 'en', subject: 'Expiring', body_html: '<p>x</p>', body_text: 'x', created_at: now, updated_at: now },
      { template_id: ids.blank, language: 'pl', subject: '', body_html: '', body_text: null, created_at: now, updated_at: now },
    ]);
    await migration.up(db);
  }, 60000);

  afterAll(async () => {
    await db.destroy();
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  it('adds the pl row a template lacks', async () => {
    const pl = await translation(db, ids.plain, 'pl');
    expect(pl.subject).toBe(PL_EMAIL_TEMPLATES.gallery_created.subject);
    expect(pl.body_html).toBe(PL_EMAIL_TEMPLATES.gallery_created.body_html);
  });

  it('fills an empty pl row but keeps one an admin wrote', async () => {
    expect((await translation(db, ids.blank, 'pl')).subject).toBe(PL_EMAIL_TEMPLATES.expiration_warning.subject);
    expect((await translation(db, ids.edited, 'pl')).subject).toBe('Moja wersja');
  });

  it('materialises en / de from the legacy columns before adding pl', async () => {
    expect(await translation(db, ids.legacy, 'en')).toMatchObject({ subject: '{{transfer_title}} — your files are ready to download', body_text: 'Hello' });
    expect(await translation(db, ids.legacy, 'de')).toMatchObject({ subject: '{{transfer_title}} — Ihre Dateien stehen bereit', body_text: 'Hallo' });
    expect((await translation(db, ids.legacy, 'pl')).subject).toBe(PL_EMAIL_TEMPLATES.transfer_ready.subject);
  });

  it('is idempotent and skips templates the install does not have', async () => {
    const before = await db('email_template_translations').count({ n: '*' }).first();
    await migration.up(db);
    const after = await db('email_template_translations').count({ n: '*' }).first();
    expect(Number(after.n)).toBe(Number(before.n));
    expect(Number(before.n)).toBe(9);
  });

  it('down() removes only the pl rows it wrote', async () => {
    await migration.down(db);
    expect(await translation(db, ids.plain, 'pl')).toBeUndefined();
    expect(await translation(db, ids.legacy, 'pl')).toBeUndefined();
    expect((await translation(db, ids.edited, 'pl')).subject).toBe('Moja wersja');
    expect(await translation(db, ids.legacy, 'en')).toBeDefined();
  });
});

describe('Polish email template content', () => {
  const tokens = (s) => ((s || '').match(/{{[^}]*}}/g) || []).sort();

  it.each(Object.keys(GALLERY_DELIVERY_TEMPLATES))('%s keeps every token of the English template', (key) => {
    const en = GALLERY_DELIVERY_TEMPLATES[key].en;
    const pl = PL_EMAIL_TEMPLATES[key];
    for (const field of ['subject', 'body_html', 'body_text']) {
      expect(tokens(pl[field])).toEqual(tokens(en[field]));
    }
  });

  it('the migration snapshot matches the seeders\' copy as of migration 401', () => {
    const { PL_EMAIL_TEMPLATES: snapshot } = require('../../migrations/core/snapshots/401_pl_email_templates');
    const addedAfter401 = new Set(['marks_changed', 'goal_reminder']);
    expect(snapshot).not.toHaveProperty('marks_changed');
    expect(Object.keys(snapshot).sort()).toEqual(
      Object.keys(PL_EMAIL_TEMPLATES).filter((k) => !addedAfter401.has(k)).sort(),
    );
  });
});
