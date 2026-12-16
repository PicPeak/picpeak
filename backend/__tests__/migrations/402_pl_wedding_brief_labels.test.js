/**
 * Migration 402 adds Polish labels to the wedding brief template that
 * migration 376 seeded, without touching a field the studio changed.
 */
const { bootCrmDb } = require('../integration/helpers/crmDb');
const migration = require('../../migrations/core/402_pl_wedding_brief_labels');

jest.setTimeout(120000);

let db; let cleanup;
beforeAll(async () => { ({ db, cleanup } = await bootCrmDb()); });
afterAll(async () => { if (cleanup) await cleanup(); });

const labels = async (label) => JSON.parse(
  (await db('project_brief_fields').where({ occasion: 'wedding', label }).first('label_translations')).label_translations,
);

test('the full migration chain gives every seeded wedding field a Polish label', async () => {
  const fields = await db('project_brief_fields').where({ occasion: 'wedding' });
  expect(fields).toHaveLength(Object.keys(migration.PL_LABELS).length);
  for (const field of fields) {
    expect(JSON.parse(field.label_translations).pl).toBe(migration.PL_LABELS[field.label]);
  }
});

test('keeps a Polish label the studio wrote, skips a renamed field, and re-runs cleanly', async () => {
  const own = await labels('Guest count');
  await db('project_brief_fields').where({ occasion: 'wedding', label: 'Guest count' })
    .update({ label_translations: JSON.stringify({ ...own, pl: 'Ilu gości?' }) });
  await db('project_brief_fields').where({ occasion: 'wedding', label: 'Backup location' })
    .update({ label: 'Plan B', label_translations: JSON.stringify({ de: 'Plan B' }) });

  await migration.up(db);
  await migration.up(db);

  expect((await labels('Guest count')).pl).toBe('Ilu gości?');
  expect((await labels('Plan B')).pl).toBeUndefined();
  expect((await labels('Wedding date')).pl).toBe('Data ślubu');
});

test('down() removes only the labels it wrote', async () => {
  await migration.down(db);
  expect((await labels('Wedding date')).pl).toBeUndefined();
  expect((await labels('Wedding date')).de).toBe('Hochzeitsdatum');
  expect((await labels('Guest count')).pl).toBe('Ilu gości?');
});
