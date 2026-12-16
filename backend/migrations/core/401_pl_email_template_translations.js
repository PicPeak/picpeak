/**
 * Migration: Polish (pl) content for every email template PicPeak seeds:
 * gallery, customer account, photo sales, PicTransfer, website, system and
 * CRM (quotes, invoices, contracts, bookings, documents, event reminders).
 *
 * Before this, a pl recipient got the English mail for every template. The
 * boot seeders insert the content of src/services/plEmailTemplates.js with
 * every template they create; this migration covers templates that already
 * exist, from a snapshot of that content (snapshots/401_pl_email_templates.js).
 *
 * Same rules as migration 378 (pt), whose logic this mirrors:
 *   - A pl row with any content → the template is left alone (an admin
 *     wrote it).
 *   - No pl row → insert one; a pl row whose subject and both bodies are
 *     empty → fill it.
 *   - Where a template has no English row, what English and German
 *     recipients are served today is pinned down first, so the new pl row
 *     cannot become the renderer's "any row" fallback for them.
 *
 * Idempotent: a second run finds the pl rows filled and an English row in
 * place.
 */

// A snapshot, not the application's code: the content as of this migration,
// so down() matches what up() wrote whatever the seeders' copy says later.
const { PL_EMAIL_TEMPLATES } = require('./snapshots/401_pl_email_templates');

const FIELDS = ['subject', 'body_html', 'body_text'];
const isBlank = (row) => FIELDS.every((field) => !String(row[field] || '').trim());
const sameFields = (a, b) => FIELDS.every((field) => a[field] === b[field]);
const hasContent = (fields) => Boolean(fields.subject || fields.body_html);

// What the legacy columns give a language, field by field: the German column
// for German, else the English one, else the unsuffixed column. A column the
// install does not have reads as undefined and is skipped like an empty one.
function legacyFields(template, language) {
  const fields = {};
  for (const field of FIELDS) {
    const names = [language === 'de' ? `${field}_de` : `${field}_en`, `${field}_en`, field];
    fields[field] = names.map((name) => template[name]).find(Boolean) || '';
  }
  return fields;
}

// Mirrors emailProcessor.processTemplate: what it sends for `language` as the
// rows stand. The language's own row, else the English one, else `anyRow`;
// the legacy columns when that row has no subject and no HTML.
function rendered(template, rows, anyRow, language) {
  const row = rows.find((candidate) => candidate.language === language)
    || rows.find((candidate) => candidate.language === 'en')
    || anyRow;
  if (row && hasContent(row)) {
    return { subject: row.subject || '', body_html: row.body_html || '', body_text: row.body_text || '' };
  }
  return legacyFields(template, language);
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('email_templates'))) return;
  if (!(await knex.schema.hasTable('email_template_translations'))) return;
  // ISO strings, not Date objects: they store the same way on SQLite and PG.
  const now = new Date().toISOString();
  const insert = (templateId, language, fields) => knex('email_template_translations').insert({
    template_id: templateId,
    language,
    subject: fields.subject,
    body_html: fields.body_html,
    body_text: fields.body_text,
    created_at: now,
    updated_at: now,
  });

  for (const [templateKey, pl] of Object.entries(PL_EMAIL_TEMPLATES)) {
    const template = await knex('email_templates').where({ template_key: templateKey }).first();
    if (!template) continue;
    const rows = await knex('email_template_translations').where({ template_id: template.id });
    const existing = rows.find((row) => row.language === 'pl');
    if (existing && !isBlank(existing)) continue;

    if (!rows.some((row) => row.language === 'en')) {
      // The renderer's "any row" step (emailProcessor.processTemplate): the
      // unordered query, passing over pl while any other row exists. Asking
      // the same question keeps whatever it answers on this engine.
      const anyRow = await knex('email_template_translations')
        .where({ template_id: template.id })
        .whereNot({ language: 'pl' })
        .first()
        || await knex('email_template_translations').where({ template_id: template.id }).first();
      const english = rendered(template, rows, anyRow, 'en');
      const german = rendered(template, rows, anyRow, 'de');
      if (hasContent(english)) await insert(template.id, 'en', english);
      // German falls back to the English row from here on; it needs its own
      // only where it was served something else.
      const germanFollowsEnglish = hasContent(english) && sameFields(german, english);
      if (!rows.some((row) => row.language === 'de') && hasContent(german) && !germanFollowsEnglish) {
        await insert(template.id, 'de', german);
      }
    }

    if (existing) {
      await knex('email_template_translations').where({ id: existing.id }).update({
        subject: pl.subject, body_html: pl.body_html, body_text: pl.body_text, updated_at: now,
      });
    } else {
      await insert(template.id, 'pl', pl);
    }
  }
};

// Removes only pl rows that still hold the content above; an edited one stays.
// en / de rows pinned down by up() stay too: they hold what the renderer
// already sent for those languages.
exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('email_templates'))) return;
  if (!(await knex.schema.hasTable('email_template_translations'))) return;
  for (const [templateKey, pl] of Object.entries(PL_EMAIL_TEMPLATES)) {
    const template = await knex('email_templates').where({ template_key: templateKey }).first();
    if (!template) continue;
    await knex('email_template_translations')
      .where({ template_id: template.id, language: 'pl', subject: pl.subject, body_html: pl.body_html, body_text: pl.body_text })
      .del();
  }
};
