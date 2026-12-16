'use strict';

/**
 * Which language version of a CMS page (legal, not-found) a visitor gets.
 *
 * English and German are the page's original two versions and are served as
 * they always were. Polish is served only when the studio
 * filled in its content; until then the page stays wholly English, so a
 * Polish title never sits on top of English text.
 */
function cmsVersion(page, language) {
  if (language === 'de') {
    return { language: 'de', title: page.title_de, content: page.content_de };
  }
  if (language === 'pl' && String(page.content_pl || '').trim()) {
    return { language: 'pl', title: page.title_pl || page.title_en, content: page.content_pl };
  }
  return { language: 'en', title: page.title_en, content: page.content_en };
}

module.exports = { cmsVersion };
