'use strict';

/**
 * The legal notice a contract is signed under (#1446): what kind of
 * signature this is, and what it is not. Configurable per language in
 * `crm_contracts_legal_notice` ({ en, de, pl }); a language left empty falls back
 * to the default below.
 *
 * It is copied into the content snapshot at send, so the notice is part of
 * what is signed and hashed, and the signing page and the certificate print
 * the frozen text — never a later edit of the setting.
 */

const { getAppSetting } = require('../../utils/appSettings');

const MAX = 2000;

const DEFAULT_LEGAL_NOTICE = Object.freeze({
  en: 'Signed with a simple electronic signature: each customer signer was verified, either with a one-time code '
    + 'sent to their email address or by signing in to their customer account, and every step is recorded in a '
    + 'hash-chained signing log. This is not an advanced or qualified electronic signature. Contracts that the law '
    + 'requires in written form must be signed on paper.',
  de: 'Unterzeichnet mit einer einfachen elektronischen Signatur: Jede unterzeichnende Person auf Kundenseite wurde '
    + 'geprüft, entweder mit einem Einmalcode an ihre E-Mail-Adresse oder durch die Anmeldung in ihrem Kundenkonto, '
    + 'und jeder Schritt ist in einem hash-verketteten Protokoll festgehalten. Dies ist keine fortgeschrittene oder '
    + 'qualifizierte elektronische Signatur. Verträge, für die das Gesetz die Schriftform verlangt, müssen auf Papier '
    + 'unterzeichnet werden.',
});

// Polish (pl) is frozen only into a Polish contract's snapshot, so every
// other contract's snapshot, and the hash its signatures are bound to, stays
// exactly what it was.
const POLISH_LEGAL_NOTICE = 'Podpisano zwykłym podpisem elektronicznym: każda osoba podpisująca po stronie klienta '
  + 'została zweryfikowana jednorazowym kodem wysłanym na jej adres e-mail albo przez zalogowanie się do konta klienta, '
  + 'a każdy krok jest zapisany w dzienniku podpisów połączonym łańcuchem skrótów. Nie jest to zaawansowany ani '
  + 'kwalifikowany podpis elektroniczny. Umowy, dla których prawo wymaga formy pisemnej, należy podpisać na papierze.';

/** The notice as configured now, every language filled in; Polish too for a Polish contract. */
async function currentLegalNotice({ language } = {}) {
  const raw = await getAppSetting('crm_contracts_legal_notice', null);
  const configured = raw && typeof raw === 'object' ? raw : {};
  const configuredText = (locale) => (typeof configured[locale] === 'string' ? configured[locale].trim().slice(0, MAX) : '');
  const out = {};
  for (const locale of Object.keys(DEFAULT_LEGAL_NOTICE)) {
    out[locale] = configuredText(locale) || DEFAULT_LEGAL_NOTICE[locale];
  }
  if (language === 'pl') out.pl = configuredText('pl') || POLISH_LEGAL_NOTICE;
  return out;
}

/** A frozen notice in a language, falling back to the other one; null when none was frozen. */
function pickNotice(notice, locale) {
  if (!notice || typeof notice !== 'object') return null;
  return notice[locale] || notice.en || notice.de || null;
}

module.exports = { DEFAULT_LEGAL_NOTICE, POLISH_LEGAL_NOTICE, currentLegalNotice, pickNotice };
