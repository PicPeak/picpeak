/**
 * Migration 417: revision metadata on quotes for add-on revisions & reissues (#1451),
 * plus guarded upgrade of untouched PL/PT `quote_addons_updated` email translations.
 *
 *   revision_number  integer, default 1 (incremented on add-on revision or reissue)
 *   revision_reason  nullable string(32): 'add_ons' | 'reissue' | null
 *
 * Additive and idempotent: guarded with hasTable / hasColumn. Existing quotes
 * default to revision_number = 1 and revision_reason = null.
 */

async function addColumn(knex, table, column, build) {
  if (!(await knex.schema.hasTable(table))) return;
  if (await knex.schema.hasColumn(table, column)) return;
  await knex.schema.alterTable(table, (t) => build(t));
}

async function dropColumn(knex, table, column) {
  if (!(await knex.schema.hasTable(table))) return;
  if (!(await knex.schema.hasColumn(table, column))) return;
  await knex.schema.alterTable(table, (t) => t.dropColumn(column));
}

exports.up = async function (knex) {
  await addColumn(knex, 'quotes', 'revision_number', (t) => t.integer('revision_number').notNullable().defaultTo(1));
  await addColumn(knex, 'quotes', 'revision_reason', (t) => t.string('revision_reason', 32));

  // Upgrade untouched default PL / PT `quote_addons_updated` translations on
  // existing installs so they render `{{response_url}}` and neutral wording
  // (emailTemplateUpgrade only refreshes en/de rows). Admin-customized rows
  // are left untouched.
  if (
    await knex.schema.hasTable('email_templates')
    && await knex.schema.hasTable('email_template_translations')
  ) {
    const tpl = await knex('email_templates')
      .where({ template_key: 'quote_addons_updated' })
      .first('id');
    if (tpl) {
      const specs = {
        pl: {
          prev: {
            subject: 'Twoja oferta {{quote_number}} została zaktualizowana',
            body_html: `<h2>Oferta {{quote_number}} zaktualizowana</h2>
<p>Dzień dobry, {{customer_name}},</p>
<p>zaktualizowaliśmy dodatki w zaakceptowanej ofercie {{quote_number}}{{#if event_name}} dla „{{event_name}}”{{/if}}.</p>
{{#if booked_list}}<p>Teraz zarezerwowane: {{booked_list}}</p>{{/if}}
{{#if removed_list}}<p>Już niezarezerwowane: {{removed_list}}</p>{{/if}}
<p>Nowa kwota łączna: <strong>{{total_amount}}</strong>.{{#if has_pdf}} Zaktualizowana oferta jest w załączniku.{{/if}}</p>`,
            body_text: 'Oferta {{quote_number}} zaktualizowana\n\nDzień dobry, {{customer_name}},\n\nzaktualizowaliśmy dodatki w zaakceptowanej ofercie {{quote_number}}.\n{{#if booked_list}}Teraz zarezerwowane: {{booked_list}}\n{{/if}}{{#if removed_list}}Już niezarezerwowane: {{removed_list}}\n{{/if}}\nNowa kwota łączna: {{total_amount}}.{{#if has_pdf}} Zaktualizowana oferta jest w załączniku.{{/if}}',
          },
          next: {
            subject: 'Twoja zaktualizowana oferta {{quote_number}}',
            body_html: `<h2>Oferta {{quote_number}} zaktualizowana</h2>
<p>Dzień dobry, {{customer_name}},</p>
<p>wybór dodatków w zaakceptowanej ofercie {{quote_number}}{{#if event_name}} dla „{{event_name}}”{{/if}} został zaktualizowany.</p>
{{#if booked_list}}<p>Teraz zarezerwowane: {{booked_list}}</p>{{/if}}
{{#if removed_list}}<p>Już niezarezerwowane: {{removed_list}}</p>{{/if}}
<p>Nowa kwota łączna: <strong>{{total_amount}}</strong>.{{#if has_pdf}} Zaktualizowana oferta jest w załączniku.{{/if}}</p>
{{#if response_url}}<p style="text-align: center; margin: 24px 0;"><a href="{{response_url}}" class="button">Otwórz zaktualizowaną ofertę</a></p>
<p>Lub otwórz ją w przeglądarce:<br><span style="word-break: break-all; font-size: 13px;">{{response_url}}</span></p>{{/if}}`,
            body_text: 'Oferta {{quote_number}} zaktualizowana\n\nDzień dobry, {{customer_name}},\n\nwybór dodatków w zaakceptowanej ofercie {{quote_number}} został zaktualizowany.\n{{#if booked_list}}Teraz zarezerwowane: {{booked_list}}\n{{/if}}{{#if removed_list}}Już niezarezerwowane: {{removed_list}}\n{{/if}}\nNowa kwota łączna: {{total_amount}}.{{#if has_pdf}} Zaktualizowana oferta jest w załączniku.{{/if}}{{#if response_url}}\n\nOtwórz zaktualizowaną ofertę: {{response_url}}{{/if}}',
          },
        },
        pt: {
          prev: {
            subject: 'Seu orçamento {{quote_number}} foi atualizado',
            body_html: `<h2>Orçamento {{quote_number}} atualizado</h2>
<p>Olá, {{customer_name}},</p>
<p>atualizamos os adicionais do seu orçamento aceito {{quote_number}}{{#if event_name}} referente a "{{event_name}}"{{/if}}.</p>
{{#if booked_list}}<p>Contratados agora: {{booked_list}}</p>{{/if}}
{{#if removed_list}}<p>Não mais contratados: {{removed_list}}</p>{{/if}}
<p>Novo total: <strong>{{total_amount}}</strong>.{{#if has_pdf}} O orçamento atualizado segue em anexo.{{/if}}</p>`,
            body_text: 'Orçamento {{quote_number}} atualizado\n\nOlá, {{customer_name}},\n\natualizamos os adicionais do seu orçamento aceito {{quote_number}}.\n{{#if booked_list}}Contratados agora: {{booked_list}}\n{{/if}}{{#if removed_list}}Não mais contratados: {{removed_list}}\n{{/if}}\nNovo total: {{total_amount}}.{{#if has_pdf}} O orçamento atualizado segue em anexo.{{/if}}',
          },
          next: {
            subject: 'Seu orçamento atualizado {{quote_number}}',
            body_html: `<h2>Orçamento {{quote_number}} atualizado</h2>
<p>Olá, {{customer_name}},</p>
<p>a seleção de adicionais do seu orçamento aceito {{quote_number}}{{#if event_name}} referente a "{{event_name}}"{{/if}} foi atualizada.</p>
{{#if booked_list}}<p>Contratados agora: {{booked_list}}</p>{{/if}}
{{#if removed_list}}<p>Não mais contratados: {{removed_list}}</p>{{/if}}
<p>Novo total: <strong>{{total_amount}}</strong>.{{#if has_pdf}} O orçamento atualizado segue em anexo.{{/if}}</p>
{{#if response_url}}<p style="text-align: center; margin: 24px 0;"><a href="{{response_url}}" class="button">Abrir orçamento atualizado</a></p>
<p>Ou abra no navegador:<br><span style="word-break: break-all; font-size: 13px;">{{response_url}}</span></p>{{/if}}`,
            body_text: 'Orçamento {{quote_number}} atualizado\n\nOlá, {{customer_name}},\n\na seleção de adicionais do seu orçamento aceito {{quote_number}} foi atualizada.\n{{#if booked_list}}Contratados agora: {{booked_list}}\n{{/if}}{{#if removed_list}}Não mais contratados: {{removed_list}}\n{{/if}}\nNovo total: {{total_amount}}.{{#if has_pdf}} O orçamento atualizado segue em anexo.{{/if}}{{#if response_url}}\n\nAbrir orçamento atualizado: {{response_url}}{{/if}}',
          },
        },
      };
      const nowIso = new Date().toISOString();
      for (const [language, spec] of Object.entries(specs)) {
        // eslint-disable-next-line no-await-in-loop
        await knex('email_template_translations')
          .where({
            template_id: tpl.id,
            language,
            subject: spec.prev.subject,
            body_html: spec.prev.body_html,
            body_text: spec.prev.body_text,
          })
          .update({
            subject: spec.next.subject,
            body_html: spec.next.body_html,
            body_text: spec.next.body_text,
            updated_at: nowIso,
          });
      }
    }
  }
};

exports.down = async function (knex) {
  await dropColumn(knex, 'quotes', 'revision_reason');
  await dropColumn(knex, 'quotes', 'revision_number');
};
