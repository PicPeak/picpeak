/**
 * Migration: a Polish (pl) version of the CMS pages — the legal pages and the
 * "page / gallery not found" pages.
 *
 * Adds title_pl / content_pl. The two error pages get Polish default text,
 * but only where their English text is still the one PicPeak shipped: a
 * studio that rewrote it (a contact address, its own tone) keeps seeing its
 * own English text for Polish visitors until it writes a Polish one, rather
 * than a generic Polish page. Legal pages get no default; a Polish visitor
 * sees the English page until the studio fills in the Polish version
 * (utils/cmsLanguage.js).
 *
 * Additive and idempotent: columns are hasColumn-guarded and a page that
 * already has Polish content is never touched.
 */

const SHIPPED_EN = {
  'not-found': '<h2>Page Not Found</h2><p>The page you are looking for does not exist or has been moved.</p>',
  'gallery-not-found': '<h2>Gallery Not Found</h2><p>This gallery could not be found. The link may be incorrect, or the gallery may have expired or been archived. Please contact the organiser if you believe this is a mistake.</p>',
};

const POLISH = {
  'not-found': {
    title_pl: 'Nie znaleziono strony',
    content_pl: '<h2>Nie znaleziono strony</h2><p>Strona, której szukasz, nie istnieje lub została przeniesiona.</p>',
  },
  'gallery-not-found': {
    title_pl: 'Nie znaleziono galerii',
    content_pl: '<h2>Nie znaleziono galerii</h2><p>Nie udało się znaleźć tej galerii. Link może być nieprawidłowy albo galeria wygasła lub została zarchiwizowana. Jeśli uważasz, że to pomyłka, skontaktuj się z organizatorem.</p>',
  },
};

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('cms_pages'))) return;
  for (const column of ['title_pl', 'content_pl']) {
    if (!(await knex.schema.hasColumn('cms_pages', column))) {
      await knex.schema.alterTable('cms_pages', (table) => { table.text(column); });
    }
  }
  for (const [slug, polish] of Object.entries(POLISH)) {
    const page = await knex('cms_pages').where({ slug }).first();
    if (!page || String(page.content_pl || '').trim()) continue;
    if (page.content_en !== SHIPPED_EN[slug]) continue;
    await knex('cms_pages').where({ slug }).update(polish);
  }
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('cms_pages'))) return;
  for (const column of ['title_pl', 'content_pl']) {
    if (await knex.schema.hasColumn('cms_pages', column)) {
      await knex.schema.alterTable('cms_pages', (table) => { table.dropColumn(column); });
    }
  }
};

exports.POLISH = POLISH;
