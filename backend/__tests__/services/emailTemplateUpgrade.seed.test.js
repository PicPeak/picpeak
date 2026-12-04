/**
 * seedTemplates inserts en, de and pt rows for a missing template. A template
 * with no pt content (no entry in ptEmailTemplates.js) or no German one must
 * still be seeded, and must not stop the templates after it (issue 2617).
 */
const knex = require('knex');
const { seedTemplates } = require('../../src/services/emailTemplateUpgrade');

describe('seedTemplates', () => {
  let db;

  beforeEach(async () => {
    db = knex({ client: 'sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    await db.schema.createTable('email_templates', (t) => {
      t.increments('id');
      t.string('template_key');
      t.text('variables');
      t.string('subject_en');
      t.text('body_html_en');
      t.text('body_text_en');
    });
    await db.schema.createTable('email_template_translations', (t) => {
      t.increments('id');
      t.integer('template_id');
      t.string('language');
      t.string('subject');
      t.text('body_html');
      t.text('body_text');
      t.string('created_at');
      t.string('updated_at');
    });
  });
  afterEach(async () => { await db.destroy(); });

  const content = (subject) => ({ subject, body_html: `<p>${subject}</p>`, body_text: subject });

  it('seeds a template without pt content, and the ones after it', async () => {
    const logger = { info: jest.fn(), error: jest.fn() };
    const result = await seedTemplates(db, logger, {
      test_without_pt: { variables: [], en: content('English'), de: content('Deutsch') },
      test_without_de: { variables: [], en: content('Only English') },
    }, 'test');

    expect(result).toMatchObject({ failed: false, inserted: ['test_without_pt', 'test_without_de'] });
    expect(logger.error).not.toHaveBeenCalled();
    const languages = async (key) => {
      const template = await db('email_templates').where({ template_key: key }).first();
      return (await db('email_template_translations').where({ template_id: template.id }).orderBy('language')).map((row) => row.language);
    };
    expect(await languages('test_without_pt')).toEqual(['de', 'en']);
    expect(await languages('test_without_de')).toEqual(['en']);
  });
});
