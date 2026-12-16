'use strict';

const { isValidIeVatNumber } = require('../../src/utils/ieVatNumber');
const {
  cityLine, cityLines, printsCountryLine, domesticCountryFor, isIreland,
} = require('../../src/utils/postalAddress');
const { formatShortDate } = require('../../src/utils/dateFormatter');
const { defaultDocumentDateFormat } = require('../../src/utils/documentDateFormat');

describe('isValidIeVatNumber', () => {
  // Known valid Irish VAT numbers across all 3 Revenue formats:
  //   - 8-char standard: 6388047V -> 6*8+3*7+8*6+8*5+0*4+4*3+7*2 = 183 -> 183 % 23 = 22 -> 'V'
  //   - 9-char post-2013: 1234567FA -> 1*8+2*7+3*6+4*5+5*4+6*3+7*2 + 1*9 = 121 -> 121 % 23 = 6 -> 'F'
  //   - 9-char legacy W: 6388047VW -> W adds 0 -> 183 % 23 = 22 -> 'V'
  //   - Old pre-1978: 8Z49289F -> rearranged 0492898 -> 0*8+4*7+9*6+2*5+8*4+9*3+8*2 = 167 -> 167 % 23 = 6 -> 'F'
  it.each([
    'IE6388047V',
    'ie 6388047 v',
    '6388047V',
    'IE1234567FA',
    'IE6388047VW',
    'IE8Z49289F',
  ])('accepts valid Irish VAT number %s', (value) => {
    expect(isValidIeVatNumber(value)).toBe(true);
  });

  it.each([
    '',
    'IE0000000W',
    'IE6388047A',   // wrong check letter
    'IE1234567FZ',  // invalid 9th letter (outside A-I / W)
    'IE123456A',    // too short
    'GB123456789',  // wrong country prefix
  ])('rejects invalid Irish VAT number %s', (value) => {
    expect(isValidIeVatNumber(value)).toBe(false);
  });
});

describe('Ireland postal address and date conventions', () => {
  it('identifies IE and formats An Post city/county/Eircode lines', () => {
    expect(isIreland('IE')).toBe(true);
    expect(isIreland('ie')).toBe(true);
    expect(isIreland('GB')).toBe(false);

    const addr = { city: 'Galway', state: 'Co. Galway', postalCode: 'h91 ab12', countryCode: 'IE' };
    expect(cityLine(addr)).toBe('Galway, Co. Galway, H91 AB12');
    expect(cityLines(addr)).toEqual(['Galway', 'Co. Galway', 'H91 AB12']);

    // A non-Irish business keeps printing an Irish customer the European way.
    expect(cityLine(addr, { issuerCountryCode: 'CH' })).toBe('IE-h91 ab12 Galway');

    // Domestic Irish mail omits the country line; international keeps it.
    expect(printsCountryLine('IE', 'IE')).toBe(false);
    expect(printsCountryLine('', 'IE')).toBe(false);
    expect(printsCountryLine('GB', 'IE')).toBe(true);
    expect(domesticCountryFor('IE')).toBe('IE');
  });

  it('uses DD/MM/YYYY dates for an Irish business', () => {
    expect(formatShortDate('2026-03-05', 'IE')).toBe('05/03/2026');
    expect(defaultDocumentDateFormat('IE')).toEqual({ format: 'DD/MM/YYYY' });
  });
});
