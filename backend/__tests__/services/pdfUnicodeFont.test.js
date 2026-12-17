/**
 * PDFs whose text Helvetica cannot print (WinAnsi only) are set in the
 * complete IBM Plex Sans (issue 2835): Polish, Czech and Cyrillic names come
 * out as themselves, not as other characters, and WinAnsi-only documents
 * keep Helvetica.
 *
 * "Extracted text" is checked the way extractors read it: through the
 * embedded font's ToUnicode map.
 */
const zlib = require('zlib');
const PDFKit = require('pdfkit');

const fonts = require('../../src/services/pdf/fonts');
const pdfService = require('../../src/services/pdfService');
const { renderSigningCertificate } = require('../../src/services/pdf/signingCertificate');

jest.setTimeout(60000);

const POLISH = 'Zażółć gęślą jaźń ĄĆĘŁŃŚŹŻ';

/** Every character the PDF's fonts map back to through ToUnicode. */
function extractableCharacters(buffer) {
  const pdf = buffer.toString('latin1');
  const chars = new Set();
  const streamRe = /stream\r?\n/g;
  let match;
  while ((match = streamRe.exec(pdf))) {
    const start = match.index + match[0].length;
    const end = pdf.indexOf('endstream', start);
    let text;
    try { text = zlib.inflateSync(Buffer.from(pdf.slice(start, end), 'latin1')).toString('latin1'); } catch (_) { continue; }
    if (!text.includes('begincmap')) continue;
    for (const [, hex] of text.matchAll(/<[0-9a-fA-F]+>\s*<([0-9a-fA-F]+)>/g)) {
      for (let i = 0; i + 4 <= hex.length; i += 4) chars.add(String.fromCharCode(parseInt(hex.slice(i, i + 4), 16)));
    }
    for (const [, hexes] of text.matchAll(/<[0-9a-fA-F]+>\s*<[0-9a-fA-F]+>\s*\[([^\]]*)\]/g)) {
      for (const [, hex] of hexes.matchAll(/<([0-9a-fA-F]+)>/g)) {
        for (let i = 0; i + 4 <= hex.length; i += 4) chars.add(String.fromCharCode(parseInt(hex.slice(i, i + 4), 16)));
      }
    }
  }
  return chars;
}

const baseFonts = (buffer) => [...buffer.toString('latin1').matchAll(/\/BaseFont\s*\/([A-Za-z0-9+_-]+)/g)].map((m) => m[1]);

const certificate = (text) => renderSigningCertificate({
  contract: { contract_number: 'C-2026-0001', title: text, sent_at: '2026-06-01T10:00:00Z' },
  signers: [{ name: text, email: 'anna@example.com', role: 'customer', signedAt: '2026-06-02T10:00:00Z', signatureMode: 'typed' }],
  legalNotice: { en: text },
  locale: 'en',
  issuer: { companyName: 'Studio' },
});

describe('codePointsBeyondWinAnsi', () => {
  it('finds the Polish letters Helvetica lacks, anywhere in nested data', () => {
    const found = fonts.codePointsBeyondWinAnsi({ a: ['ok', { b: 'gęś' }], c: Buffer.from('ł') });
    expect(found.map((cp) => String.fromCodePoint(cp)).sort()).toEqual(['ę', 'ś']);
  });

  it('finds nothing in WinAnsi text: German, French, Latin-1 and typographic quotes', () => {
    expect(fonts.codePointsBeyondWinAnsi(['Größe façade ó „Zitat” – €'])).toEqual([]);
  });
});

describe('registerFontsFor', () => {
  it('keeps Helvetica (null) for WinAnsi-only text without a theme font', () => {
    expect(fonts.registerFontsFor(new PDFKit(), {}, 'Hochzeit Müller')).toBeNull();
  });

  it('switches to the complete IBM Plex Sans for Polish text', () => {
    const doc = new PDFKit();
    expect(fonts.registerFontsFor(doc, {}, POLISH)).toEqual(fonts.CUSTOM);
    expect(doc._registeredFonts[fonts.CUSTOM.body].src).toContain(fonts.UNICODE_FAMILY);
  });

  it('replaces a Latin-subset theme font that lacks the glyphs', () => {
    const doc = new PDFKit();
    fonts.registerFontsFor(doc, { fontFamily: 'Inter' }, POLISH);
    expect(doc._registeredFonts[fonts.CUSTOM.body].src).toContain(fonts.UNICODE_FAMILY);
  });

  it('keeps the theme font for text it covers', () => {
    const doc = new PDFKit();
    fonts.registerFontsFor(doc, { fontFamily: 'Inter' }, 'Hochzeit Müller');
    expect(doc._registeredFonts[fonts.CUSTOM.body].src).toContain('Inter');
  });
});

const NAMES = {
  polish: 'Zażółć Gęślą Jaźń',
  czech: 'Řehoř Dvořák Ěšť',
  cyrillic: 'Анна Иванова',
};

/** A quote or invoice for `name`: the recipient and a line item carry it. */
const documentContext = (name, doc) => ({
  locale: 'en',
  currency: 'EUR',
  issuer: { companyName: 'Studio' },
  recipient: { companyName: name, addressLine1: 'Street 1', city: 'City', postalCode: '1000' },
  lineItems: [{
    quantity: 1, description: `Wedding ${name}`, unitPriceMinor: 30000, lineTotalMinor: 30000,
    parentLineItemId: null, parentPosition: null,
  }],
  totals: { netAmountMinor: 30000, vatRate: 0, vatAmountMinor: 0, shippingAmountMinor: 0, totalAmountMinor: 30000 },
  doc,
  qrFormat: 'none',
});

const RENDERS = {
  quote: (name) => pdfService.renderQuoteToBuffer(documentContext(name, { quoteNumber: 'Q-2026-0001', issueDate: '2026-06-01' })),
  invoice: (name) => pdfService.renderInvoiceToBuffer(documentContext(name, { invoiceNumber: 'R-2026-0001', issueDate: '2026-06-01' })),
  'signing certificate': async (name) => (await certificate(name)).buffer,
};

describe.each(Object.entries(RENDERS))('a rendered %s', (kind, render) => {
  it.each(Object.entries(NAMES))('maps every letter of a %s name back to itself', async (_, name) => {
    const buffer = await render(name);
    expect(baseFonts(buffer).some((font) => font.includes('IBMPlexSans'))).toBe(true);
    const chars = extractableCharacters(buffer);
    for (const ch of new Set(name.replace(/\s/g, ''))) expect(chars.has(ch)).toBe(true);
  });

  it('stays on Helvetica when every character is WinAnsi', async () => {
    const buffer = await render('Hochzeit Müller');
    expect(baseFonts(buffer)).toContain('Helvetica');
    expect(baseFonts(buffer).some((font) => font.includes('IBMPlexSans'))).toBe(false);
  });
});

describe('a Russian document with only Latin names', () => {
  it('uses IBM Plex Sans for its Cyrillic labels', async () => {
    const buffer = await pdfService.renderInvoiceToBuffer({ ...documentContext('Anna Smith', { invoiceNumber: 'R-1', issueDate: '2026-06-01' }), locale: 'ru' });
    expect(baseFonts(buffer).some((font) => font.includes('IBMPlexSans'))).toBe(true);
  });
});

describe('a rendered Polish signing certificate', () => {
  it('embeds IBM Plex Sans and maps every Polish letter back to itself', async () => {
    const { buffer } = await certificate(POLISH);
    expect(baseFonts(buffer).some((name) => name.includes('IBMPlexSans'))).toBe(true);
    const chars = extractableCharacters(buffer);
    for (const ch of new Set(POLISH.replace(/\s/g, ''))) expect(chars.has(ch)).toBe(true);
  });

  it('stays on Helvetica when every character is WinAnsi', async () => {
    const { buffer } = await certificate('Hochzeit Müller');
    expect(baseFonts(buffer)).toContain('Helvetica');
    expect(baseFonts(buffer).some((name) => name.includes('IBMPlexSans'))).toBe(false);
  });
});
