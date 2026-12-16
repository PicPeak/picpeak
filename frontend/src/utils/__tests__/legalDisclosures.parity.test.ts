/**
 * Parity test pinning `frontend/src/utils/legalDisclosures.ts` against the
 * authoritative backend renderer `backend/src/utils/legalDisclosures.js`.
 *
 * Ensures the Business Profile email signature preview can never silently
 * drift from what `emailProcessor.js` / `pdfService.js` actually emit when
 * legal forms, jurisdictions, or wording change on the backend.
 */
import { createRequire } from 'module';
import {
  expandSignatureDisclosures,
  rawLegalDisclosureLines,
  type LegalDisclosureInput,
} from '../legalDisclosures';

const require = createRequire(import.meta.url);
const backendDisclosures = require('../../../../backend/src/utils/legalDisclosures.js') as {
  rawLegalDisclosureLines: (issuer: LegalDisclosureInput, locale?: string) => string[];
  expandSignatureDisclosures: (extra: string | null | undefined, disclosureLines: string[]) => string;
};

const PROFILES: Array<{ name: string; profile: LegalDisclosureInput }> = [
  {
    name: 'UK ltd with distinct registered name, England & Wales, explicit registered office',
    profile: {
      countryCode: 'GB',
      companyName: 'North Light Studio',
      legalForm: 'ltd',
      registeredName: 'North Light Studio Ltd',
      companyNumber: '12345678',
      jurisdiction: 'england_wales',
      registeredOffice: '10 High Street\nLondon SW1A 1AA',
      addressLine1: '1 Studio Lane',
      postalCode: 'E1 6AN',
      city: 'London',
    },
  },
  {
    name: 'UK llp with matching registered name, Scotland, letterhead address fallback',
    profile: {
      countryCode: 'GB',
      companyName: 'Highland Lenses LLP',
      legalForm: 'llp',
      registeredName: 'Highland Lenses LLP',
      companyNumber: 'SO300123',
      jurisdiction: 'scotland',
      registeredOffice: '',
      addressLine1: '22 George Street',
      addressLine2: 'Floor 2',
      postalCode: 'g1 1aa',
      city: 'Glasgow',
    },
  },
  {
    name: 'UK company inferred as ltd from companyNumber, Northern Ireland',
    profile: {
      countryCode: 'GB',
      companyName: 'Belfast Frame',
      companyNumber: 'NI012345',
      jurisdiction: 'northern_ireland',
      addressLine1: '5 Donegall Square',
      postalCode: 'BT1 5GS',
      city: 'Belfast',
    },
  },
  {
    name: 'UK sole trader with proprietor name',
    profile: {
      countryCode: 'GB',
      companyName: 'Sam Taylor Photography',
      legalForm: 'sole_trader',
      proprietorName: 'Sam Taylor',
    },
  },
  {
    name: 'UK partnership with partner names',
    profile: {
      countryCode: 'GB',
      companyName: 'Taylor & Reid',
      legalForm: 'partnership',
      proprietorName: 'Sam Taylor and Alex Reid',
    },
  },
  {
    name: 'IE ltd with CRO number, registered office, and directors',
    profile: {
      countryCode: 'IE',
      companyName: 'Emerald Frame',
      legalForm: 'ltd',
      registeredName: 'Emerald Frame Limited',
      companyNumber: '654321',
      registeredOffice: '14 Grafton Street, Dublin 2, D02 XY10',
      directorNames: 'Aoife Murphy, Liam Byrne',
    },
  },
  {
    name: 'IE dac with letterhead address fallback (town, county, uppercase Eircode)',
    profile: {
      countryCode: 'IE',
      companyName: 'West Coast Studio DAC',
      legalForm: 'dac',
      registeredName: 'West Coast Studio DAC',
      companyNumber: '701234',
      addressLine1: '8 Quay Street',
      city: 'Galway',
      state: 'Co. Galway',
      postalCode: 'h91 ab12',
    },
  },
  {
    name: 'IE plc with directors and no company number',
    profile: {
      countryCode: 'IE',
      companyName: 'Liffey Imaging PLC',
      legalForm: 'plc',
      directorNames: 'Siobhan Kelly (Irish), Marco Rossi (Italian)',
      addressLine1: '1 O\'Connell Street',
      city: 'Dublin',
      postalCode: 'D01 F5P2',
    },
  },
  {
    name: 'IE clg and sole trader',
    profile: {
      countryCode: 'IE',
      companyName: 'Phibsboro Photo',
      legalForm: 'sole_trader',
      proprietorName: 'Niamh O\'Connor',
    },
  },
  {
    name: 'Non-UK/IE country (CH) emits no statutory disclosure lines',
    profile: {
      countryCode: 'CH',
      companyName: 'Alpenblick GmbH',
      legalForm: 'ltd',
      companyNumber: 'CHE-123.456.789',
      addressLine1: 'Bahnhofstrasse 1',
      postalCode: '8001',
      city: 'Zurich',
    },
  },
  {
    name: 'Non-UK/IE country (US) emits no statutory disclosure lines',
    profile: {
      countryCode: 'US',
      companyName: 'Front Range Photo LLC',
      addressLine1: '123 Main St',
      city: 'Denver',
      state: 'CO',
      postalCode: '80202',
    },
  },
];

const LOCALES = ['en', 'de', 'pt'] as const;

describe('legalDisclosures frontend/backend parity', () => {
  for (const locale of LOCALES) {
    for (const { name, profile } of PROFILES) {
      it(`matches backend rawLegalDisclosureLines [${locale}]: ${name}`, () => {
        expect(rawLegalDisclosureLines(profile, locale)).toEqual(
          backendDisclosures.rawLegalDisclosureLines(profile, locale),
        );
      });
    }
  }

  it('matches backend expandSignatureDisclosures across placeholder shapes', () => {
    const ukLines = rawLegalDisclosureLines(PROFILES[0].profile, 'en');
    const samples = [
      '',
      'Plain footer line without placeholder.',
      '{{company_disclosures}}',
      'Thank you.\n{{company_disclosures}}',
      'Line 1\r\n\r\n{{company_disclosures}}\r\n\r\nLine 2',
    ];
    for (const extra of samples) {
      expect(expandSignatureDisclosures(extra, ukLines)).toEqual(
        backendDisclosures.expandSignatureDisclosures(extra, ukLines),
      );
      expect(expandSignatureDisclosures(extra, [])).toEqual(
        backendDisclosures.expandSignatureDisclosures(extra, []),
      );
    }
  });
});
