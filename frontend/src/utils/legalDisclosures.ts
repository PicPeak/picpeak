/**
 * Statutory company / trader disclosure lines for email signature previews —
 * mirrors `backend/src/utils/legalDisclosures.js` so the Settings → Business
 * profile footer preview expands `{{company_disclosures}}` identically to what
 * the backend sends.
 */
import { cityLine, isIreland, isUnitedKingdom } from './postalAddress';

const IE_COMPANY_FORMS = new Set(['ltd', 'dac', 'clg', 'plc', 'uc']);

type DisclosureStrings = {
  registeredIn: (place: string) => string;
  companyNumber: (num: string) => string;
  croNumber: (num: string) => string;
  registeredOffice: (addr: string) => string;
  directors: (names: string) => string;
  proprietor: (name: string) => string;
  partners: (name: string) => string;
  jurisdictions: Record<string, string>;
};

const STRINGS: Record<'en' | 'de' | 'pt', DisclosureStrings> = {
  en: {
    registeredIn: (place) => `Registered in ${place}`,
    companyNumber: (num) => `Company no. ${num}`,
    croNumber: (num) => `CRO no. ${num}`,
    registeredOffice: (addr) => `Registered office: ${addr}`,
    directors: (names) => `Directors: ${names}`,
    proprietor: (name) => `Proprietor: ${name}`,
    partners: (name) => `Partners: ${name}`,
    jurisdictions: {
      england_wales: 'England and Wales',
      scotland: 'Scotland',
      northern_ireland: 'Northern Ireland',
      ireland: 'Ireland',
    },
  },
  de: {
    registeredIn: (place) => `Eingetragen in ${place}`,
    companyNumber: (num) => `Firmennummer ${num}`,
    croNumber: (num) => `CRO-Nr. ${num}`,
    registeredOffice: (addr) => `Eingetragener Sitz: ${addr}`,
    directors: (names) => `Geschäftsführung: ${names}`,
    proprietor: (name) => `Inhaber: ${name}`,
    partners: (name) => `Gesellschafter: ${name}`,
    jurisdictions: {
      england_wales: 'England und Wales',
      scotland: 'Schottland',
      northern_ireland: 'Nordirland',
      ireland: 'Irland',
    },
  },
  pt: {
    registeredIn: (place) => `Registrada em ${place}`,
    companyNumber: (num) => `Nº da empresa ${num}`,
    croNumber: (num) => `CRO nº ${num}`,
    registeredOffice: (addr) => `Sede: ${addr}`,
    directors: (names) => `Diretores: ${names}`,
    proprietor: (name) => `Proprietário: ${name}`,
    partners: (name) => `Sócios: ${name}`,
    jurisdictions: {
      england_wales: 'Inglaterra e País de Gales',
      scotland: 'Escócia',
      northern_ireland: 'Irlanda do Norte',
      ireland: 'Irlanda',
    },
  },
};

function clean(v?: string | null): string {
  return typeof v === 'string' ? v.trim() : '';
}

function stringsFor(locale?: string | null): DisclosureStrings {
  const code = String(locale || 'en').toLowerCase();
  if (code.startsWith('de')) return STRINGS.de;
  if (code.startsWith('pt')) return STRINGS.pt;
  return STRINGS.en;
}

export interface LegalDisclosureInput {
  countryCode?: string | null;
  companyName?: string | null;
  legalForm?: string | null;
  registeredName?: string | null;
  companyNumber?: string | null;
  jurisdiction?: string | null;
  registeredOffice?: string | null;
  proprietorName?: string | null;
  directorNames?: string | null;
  addressLine1?: string | null;
  addressLine2?: string | null;
  postalCode?: string | null;
  city?: string | null;
  state?: string | null;
}

export function rawLegalDisclosureLines(profile: LegalDisclosureInput, locale = 'en'): string[] {
  const countryCode = profile.countryCode;
  if (!isUnitedKingdom(countryCode) && !isIreland(countryCode)) return [];

  const s = stringsFor(locale);
  const companyName = clean(profile.companyName);
  const companyNumber = clean(profile.companyNumber);
  const legalForm = profile.legalForm || null;
  const registeredName = clean(profile.registeredName);
  const jurisdiction = profile.jurisdiction || null;
  const registeredOffice = clean(profile.registeredOffice);
  const proprietorName = clean(profile.proprietorName);
  const directorNames = clean(profile.directorNames);
  const addressLine1 = clean(profile.addressLine1);
  const addressLine2 = clean(profile.addressLine2);

  const form = legalForm || (companyNumber ? 'ltd' : null);

  if (isIreland(countryCode)) {
    if (form && IE_COMPANY_FORMS.has(form)) {
      const first = [
        registeredName && registeredName !== companyName ? registeredName : null,
        s.registeredIn(s.jurisdictions.ireland),
        companyNumber ? s.croNumber(companyNumber) : null,
      ].filter(Boolean) as string[];
      const office = registeredOffice.replace(/\s*\n\s*/g, ', ')
        || [addressLine1, addressLine2, cityLine(profile)].filter(Boolean).join(', ');
      const lines: string[] = [];
      if (first.length) lines.push(first.join(' \u00b7 '));
      if (office) lines.push(s.registeredOffice(office));
      if (directorNames) lines.push(s.directors(directorNames));
      return lines;
    }
    if ((form === 'sole_trader' || form === 'partnership') && proprietorName) {
      return [form === 'partnership' ? s.partners(proprietorName) : s.proprietor(proprietorName)];
    }
    return [];
  }

  if (form === 'ltd' || form === 'llp') {
    const place = jurisdiction ? s.jurisdictions[jurisdiction] : null;
    const first = [
      registeredName && registeredName !== companyName ? registeredName : null,
      place ? s.registeredIn(place) : null,
      companyNumber ? s.companyNumber(companyNumber) : null,
    ].filter(Boolean) as string[];
    const office = registeredOffice.replace(/\s*\n\s*/g, ', ')
      || [addressLine1, addressLine2, cityLine(profile)].filter(Boolean).join(', ');
    const lines: string[] = [];
    if (first.length) lines.push(first.join(' \u00b7 '));
    if (office) lines.push(s.registeredOffice(office));
    return lines;
  }
  if ((form === 'sole_trader' || form === 'partnership') && proprietorName) {
    return [form === 'partnership' ? s.partners(proprietorName) : s.proprietor(proprietorName)];
  }
  return [];
}

export function expandSignatureDisclosures(extra: string | null | undefined, disclosureLines: string[]): string {
  if (!extra) return '';
  if (!extra.includes('{{company_disclosures}}')) return extra;
  const replacement = disclosureLines.filter(Boolean).join('\n');
  return extra
    .replace(/\{\{company_disclosures\}\}/g, replacement)
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
