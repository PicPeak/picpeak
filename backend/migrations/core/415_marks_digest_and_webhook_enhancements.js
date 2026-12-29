'use strict';

/**
 * Migration 415: Marks-changed debounced digest, upload batch notification dedup,
 * and webhook PII exclusion + preset metadata (#2893).
 */

exports.up = async function up(knex) {
  if (await knex.schema.hasTable('event_feedback_settings')) {
    const hasNotifyMarksChanged = await knex.schema.hasColumn('event_feedback_settings', 'notify_marks_changed');
    const hasNotifyMarksDelay = await knex.schema.hasColumn('event_feedback_settings', 'notify_marks_delay_seconds');
    if (!hasNotifyMarksChanged || !hasNotifyMarksDelay) {
      await knex.schema.alterTable('event_feedback_settings', (table) => {
        if (!hasNotifyMarksChanged) {
          table.boolean('notify_marks_changed').notNullable().defaultTo(false);
        }
        if (!hasNotifyMarksDelay) {
          table.integer('notify_marks_delay_seconds').notNullable().defaultTo(120);
        }
      });
    }
  }

  if (!(await knex.schema.hasTable('guest_mark_snapshots'))) {
    await knex.schema.createTable('guest_mark_snapshots', (table) => {
      table.increments('id').primary();
      table.integer('event_id').unsigned().notNullable()
        .references('id').inTable('events').onDelete('CASCADE').index();
      table.integer('guest_id').unsigned().nullable()
        .references('id').inTable('gallery_guests').onDelete('SET NULL').index();
      table.string('guest_identifier', 128).notNullable();
      table.string('guest_name', 255).nullable();
      table.text('marked_photo_ids').notNullable().defaultTo('[]');
      table.string('last_changed_at', 64).nullable().index();
      table.string('last_notified_at', 64).nullable();
      table.string('claim_token', 64).nullable();
      table.string('claimed_at', 64).nullable();
      table.string('created_at', 64).notNullable();
      table.string('updated_at', 64).notNullable();

      table.unique(['event_id', 'guest_identifier'], 'uq_guest_mark_snapshots_event_viewer');
    });
  }

  if (!(await knex.schema.hasTable('upload_batch_notifications'))) {
    await knex.schema.createTable('upload_batch_notifications', (table) => {
      table.string('upload_id', 128).primary();
      table.integer('event_id').unsigned().notNullable()
        .references('id').inTable('events').onDelete('CASCADE').index();
      table.string('notified_at', 64).notNullable();
    });
  }

  if (await knex.schema.hasTable('webhooks')) {
    const hasExcludePii = await knex.schema.hasColumn('webhooks', 'exclude_pii');
    const hasPreset = await knex.schema.hasColumn('webhooks', 'preset');
    if (!hasExcludePii || !hasPreset) {
      await knex.schema.alterTable('webhooks', (table) => {
        if (!hasExcludePii) {
          table.boolean('exclude_pii').notNullable().defaultTo(false);
        }
        if (!hasPreset) {
          table.string('preset', 32).nullable();
        }
      });
    }
  }

  // Upgrade untouched default PL / PT `selection_submitted` translations on
  // existing installs so they receive `filenames_list` and `lightroom_search`
  // (emailTemplateUpgrade only refreshes en/de rows). Admin-customized rows
  // are left untouched.
  if (
    await knex.schema.hasTable('email_templates')
    && await knex.schema.hasTable('email_template_translations')
  ) {
    const tpl = await knex('email_templates')
      .where({ template_key: 'selection_submitted' })
      .first('id');
    if (tpl) {
      // Frozen target texts for PL/PT `selection_submitted` so later edits to
      // the live template modules cannot alter this historical migration.
      const prevDefaults = {
        pl: {
          body_html: `<h2>{{#if is_selection}}Wybór zakończony{{/if}}{{#if is_approval}}Obrobione zdjęcia zatwierdzone{{/if}}</h2>
<p>Galeria: „{{event_name}}”</p>
{{#if guest_name}}<p>Gość: {{guest_name}}</p>{{/if}}
{{#if is_selection}}<p>Wybrane zdjęcia: <strong>{{item_count}}</strong></p>
<p>Wybory tego gościa są zablokowane, dopóki ponownie nie otworzysz wyboru.</p>{{/if}}
{{#if is_approval}}<p>Zatwierdzone zdjęcia: <strong>{{item_count}}</strong></p>{{/if}}
{{#if rejected_count}}<p>Odrzucone zdjęcia: {{rejected_count}}</p>{{/if}}
{{#if is_approval}}<p>Decyzje tego gościa są zablokowane, dopóki ponownie nie otworzysz akceptacji.</p>{{/if}}
{{#if note}}<p>Uwagi: {{note}}</p>{{/if}}
<p><a href="{{admin_link}}">Otwórz galerię</a></p>`,
          body_text: '{{#if is_selection}}Wybór zakończony{{/if}}{{#if is_approval}}Obrobione zdjęcia zatwierdzone{{/if}}\n\nGaleria: „{{event_name}}”{{#if guest_name}}\nGość: {{guest_name}}{{/if}}{{#if is_selection}}\nWybrane zdjęcia: {{item_count}}\n\nWybory tego gościa są zablokowane, dopóki ponownie nie otworzysz wyboru.{{/if}}{{#if is_approval}}\nZatwierdzone zdjęcia: {{item_count}}{{/if}}{{#if rejected_count}}\nOdrzucone zdjęcia: {{rejected_count}}{{/if}}{{#if is_approval}}\n\nDecyzje tego gościa są zablokowane, dopóki ponownie nie otworzysz akceptacji.{{/if}}{{#if note}}\n\nUwagi: {{note}}{{/if}}\n\n{{admin_link}}',
          next: {
            body_html: `<h2>{{#if is_selection}}Wybór zakończony{{/if}}{{#if is_approval}}Obrobione zdjęcia zatwierdzone{{/if}}</h2>
<p>Galeria: „{{event_name}}”</p>
{{#if guest_name}}<p>Gość: {{guest_name}}</p>{{/if}}
{{#if is_selection}}<p>Wybrane zdjęcia: <strong>{{item_count}}</strong></p>
<p>Wybory tego gościa są zablokowane, dopóki ponownie nie otworzysz wyboru.</p>{{/if}}
{{#if is_approval}}<p>Zatwierdzone zdjęcia: <strong>{{item_count}}</strong></p>{{/if}}
{{#if rejected_count}}<p>Odrzucone zdjęcia: {{rejected_count}}</p>{{/if}}
{{#if is_approval}}<p>Decyzje tego gościa są zablokowane, dopóki ponownie nie otworzysz akceptacji.</p>{{/if}}
{{#if filenames_list}}<p><strong>Pliki:</strong></p><pre style="margin:4px 0 12px;white-space:pre-wrap;font-family:monospace;">{{filenames_list}}</pre>{{/if}}
{{#if lightroom_search}}<p>Wyszukiwanie w Lightroom: <code>{{lightroom_search}}</code></p>{{/if}}
{{#if note}}<p>Uwagi: {{note}}</p>{{/if}}
<p><a href="{{admin_link}}">Otwórz galerię</a></p>`,
            body_text: '{{#if is_selection}}Wybór zakończony{{/if}}{{#if is_approval}}Obrobione zdjęcia zatwierdzone{{/if}}\n\nGaleria: „{{event_name}}”{{#if guest_name}}\nGość: {{guest_name}}{{/if}}{{#if is_selection}}\nWybrane zdjęcia: {{item_count}}\n\nWybory tego gościa są zablokowane, dopóki ponownie nie otworzysz wyboru.{{/if}}{{#if is_approval}}\nZatwierdzone zdjęcia: {{item_count}}{{/if}}{{#if rejected_count}}\nOdrzucone zdjęcia: {{rejected_count}}{{/if}}{{#if is_approval}}\n\nDecyzje tego gościa są zablokowane, dopóki ponownie nie otworzysz akceptacji.{{/if}}{{#if filenames_list}}\n\nPliki:\n{{filenames_list}}{{/if}}{{#if lightroom_search}}\n\nWyszukiwanie w Lightroom: {{lightroom_search}}{{/if}}{{#if note}}\n\nUwagi: {{note}}{{/if}}\n\n{{admin_link}}',
          },
        },
        pt: {
          body_html: `<h2>{{#if is_selection}}Seleção concluída{{/if}}{{#if is_approval}}Fotos editadas aprovadas{{/if}}</h2>
<p>Galeria: "{{event_name}}"</p>
{{#if guest_name}}<p>Convidado: {{guest_name}}</p>{{/if}}
{{#if is_selection}}<p>Fotos selecionadas: <strong>{{item_count}}</strong></p>
<p>As escolhas ficam bloqueadas para este convidado até você reabrir a seleção.</p>{{/if}}
{{#if is_approval}}<p>Fotos aprovadas: <strong>{{item_count}}</strong></p>{{/if}}
{{#if rejected_count}}<p>Fotos rejeitadas: {{rejected_count}}</p>{{/if}}
{{#if is_approval}}<p>As decisões ficam bloqueadas para este convidado até você reabrir a aprovação.</p>{{/if}}
{{#if note}}<p>Observação: {{note}}</p>{{/if}}
<p><a href="{{admin_link}}">Abrir a galeria</a></p>`,
          body_text: '{{#if is_selection}}Seleção concluída{{/if}}{{#if is_approval}}Fotos editadas aprovadas{{/if}}\n\nGaleria: "{{event_name}}"{{#if guest_name}}\nConvidado: {{guest_name}}{{/if}}{{#if is_selection}}\nFotos selecionadas: {{item_count}}\n\nAs escolhas ficam bloqueadas para este convidado até você reabrir a seleção.{{/if}}{{#if is_approval}}\nFotos aprovadas: {{item_count}}{{/if}}{{#if rejected_count}}\nFotos rejeitadas: {{rejected_count}}{{/if}}{{#if is_approval}}\n\nAs decisões ficam bloqueadas para este convidado até você reabrir a aprovação.{{/if}}{{#if note}}\n\nObservação: {{note}}{{/if}}\n\n{{admin_link}}',
          next: {
            body_html: `<h2>{{#if is_selection}}Seleção concluída{{/if}}{{#if is_approval}}Fotos editadas aprovadas{{/if}}</h2>
<p>Galeria: "{{event_name}}"</p>
{{#if guest_name}}<p>Convidado: {{guest_name}}</p>{{/if}}
{{#if is_selection}}<p>Fotos selecionadas: <strong>{{item_count}}</strong></p>
<p>As escolhas ficam bloqueadas para este convidado até você reabrir a seleção.</p>{{/if}}
{{#if is_approval}}<p>Fotos aprovadas: <strong>{{item_count}}</strong></p>{{/if}}
{{#if rejected_count}}<p>Fotos rejeitadas: {{rejected_count}}</p>{{/if}}
{{#if is_approval}}<p>As decisões ficam bloqueadas para este convidado até você reabrir a aprovação.</p>{{/if}}
{{#if filenames_list}}<p><strong>Arquivos:</strong></p><pre style="margin:4px 0 12px;white-space:pre-wrap;font-family:monospace;">{{filenames_list}}</pre>{{/if}}
{{#if lightroom_search}}<p>Busca no Lightroom: <code>{{lightroom_search}}</code></p>{{/if}}
{{#if note}}<p>Observação: {{note}}</p>{{/if}}
<p><a href="{{admin_link}}">Abrir a galeria</a></p>`,
            body_text: '{{#if is_selection}}Seleção concluída{{/if}}{{#if is_approval}}Fotos editadas aprovadas{{/if}}\n\nGaleria: "{{event_name}}"{{#if guest_name}}\nConvidado: {{guest_name}}{{/if}}{{#if is_selection}}\nFotos selecionadas: {{item_count}}\n\nAs escolhas ficam bloqueadas para este convidado até você reabrir a seleção.{{/if}}{{#if is_approval}}\nFotos aprovadas: {{item_count}}{{/if}}{{#if rejected_count}}\nFotos rejeitadas: {{rejected_count}}{{/if}}{{#if is_approval}}\n\nAs decisões ficam bloqueadas para este convidado até você reabrir a aprovação.{{/if}}{{#if filenames_list}}\n\nArquivos:\n{{filenames_list}}{{/if}}{{#if lightroom_search}}\n\nBusca no Lightroom: {{lightroom_search}}{{/if}}{{#if note}}\n\nObservação: {{note}}{{/if}}\n\n{{admin_link}}',
          },
        },
      };
      const now = new Date().toISOString();
      for (const [language, spec] of Object.entries(prevDefaults)) {
        // eslint-disable-next-line no-await-in-loop
        await knex('email_template_translations')
          .where({
            template_id: tpl.id,
            language,
            body_html: spec.body_html,
            body_text: spec.body_text,
          })
          .update({
            body_html: spec.next.body_html,
            body_text: spec.next.body_text,
            updated_at: now,
          });
      }
    }
  }
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('upload_batch_notifications');
  await knex.schema.dropTableIfExists('guest_mark_snapshots');

  if (await knex.schema.hasTable('webhooks')) {
    const hasExcludePii = await knex.schema.hasColumn('webhooks', 'exclude_pii');
    const hasPreset = await knex.schema.hasColumn('webhooks', 'preset');
    if (hasExcludePii || hasPreset) {
      await knex.schema.alterTable('webhooks', (table) => {
        if (hasExcludePii) table.dropColumn('exclude_pii');
        if (hasPreset) table.dropColumn('preset');
      });
    }
  }

  if (await knex.schema.hasTable('event_feedback_settings')) {
    const hasNotifyMarksChanged = await knex.schema.hasColumn('event_feedback_settings', 'notify_marks_changed');
    const hasNotifyMarksDelay = await knex.schema.hasColumn('event_feedback_settings', 'notify_marks_delay_seconds');
    if (hasNotifyMarksChanged || hasNotifyMarksDelay) {
      await knex.schema.alterTable('event_feedback_settings', (table) => {
        if (hasNotifyMarksChanged) table.dropColumn('notify_marks_changed');
        if (hasNotifyMarksDelay) table.dropColumn('notify_marks_delay_seconds');
      });
    }
  }
};
