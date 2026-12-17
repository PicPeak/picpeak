/**
 * Migration: Polish (pl) labels for the wedding brief template seeded by
 * migration 376.
 *
 * 376 seeded the wedding fields with labels in eight languages; a Polish
 * customer saw the default (English) label instead. Per field still holding
 * the label 376 seeded, a pl entry is added to label_translations. A field
 * the studio renamed, or one that already has a pl label, is left alone.
 * Briefs already sent keep the labels they were sent with (they are
 * snapshots), as for every other template change.
 *
 * Idempotent; down() removes only the pl labels this migration wrote.
 */

const PL_LABELS = {
  'Bride\'s name': 'Imię panny młodej',
  'Groom\'s name': 'Imię pana młodego',
  'Wedding date': 'Data ślubu',
  'Bride pickup': 'Odbiór panny młodej',
  'Registry office': 'Urząd stanu cywilnego',
  'Getting ready': 'Przygotowania',
  'Outdoor shoot': 'Sesja plenerowa',
  'Backup location': 'Miejsce zapasowe',
  'Guest count': 'Liczba gości',
  'Plus-one allowed until': 'Osoba towarzysząca możliwa do',
};

const parse = (value) => {
  try {
    const parsed = JSON.parse(value || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (_) {
    return {};
  }
};

async function weddingFields(knex) {
  if (!(await knex.schema.hasTable('project_brief_fields'))) return [];
  return knex('project_brief_fields')
    .where({ occasion: 'wedding' })
    .whereIn('label', Object.keys(PL_LABELS))
    .select('id', 'label', 'label_translations');
}

exports.up = async function up(knex) {
  for (const field of await weddingFields(knex)) {
    const labels = parse(field.label_translations);
    if (labels.pl) continue;
    labels.pl = PL_LABELS[field.label];
    await knex('project_brief_fields').where({ id: field.id })
      .update({ label_translations: JSON.stringify(labels) });
  }
};

exports.down = async function down(knex) {
  for (const field of await weddingFields(knex)) {
    const labels = parse(field.label_translations);
    if (labels.pl !== PL_LABELS[field.label]) continue;
    delete labels.pl;
    await knex('project_brief_fields').where({ id: field.id })
      .update({ label_translations: JSON.stringify(labels) });
  }
};

exports.PL_LABELS = PL_LABELS;
