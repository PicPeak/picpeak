/**
 * A gallery made from a quote or a standalone contract gets its share token
 * and link the way every other gallery does: through
 * shareLinkService.newShareLink, a 32-hex token and /gallery/<slug>/<token>,
 * or /gallery/<token> with short URLs on.
 *
 * Both conversions used to store a bare 64-hex token as share_link and
 * share_token. The gallery page only took 32 hex for a token, so the
 * gallery's regular link opened "Gallery not found" (issue 2707).
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { bootCrmDb, seedMinimal } = require('./helpers/crmDb');

jest.setTimeout(120000);

describe('share link of a gallery converted from a quote or a contract', () => {
  let db; let cleanup; let adminId; let customerId;
  let quoteService; let contractConversions; let shareLinkService;

  beforeAll(async () => {
    ({ db, cleanup } = await bootCrmDb());
    ({ adminId, customerId } = await seedMinimal(db));
    quoteService = require('../../src/services/quoteService');
    contractConversions = require('../../src/services/contract/conversions');
    shareLinkService = require('../../src/services/shareLinkService');
  }, 120000);

  afterAll(async () => { if (cleanup) await cleanup(); });

  async function setShortUrls(on) {
    await db('app_settings').where({ setting_key: 'general_short_gallery_urls' }).del();
    if (on) {
      await db('app_settings').insert({
        setting_key: 'general_short_gallery_urls', setting_value: JSON.stringify(true), setting_type: 'general',
      });
    }
    shareLinkService.clearShareLinkSettingsCache();
  }

  async function acceptedQuote(number) {
    const dealUuid = crypto.randomUUID();
    const [row] = await db('quotes').insert({
      quote_number: number || `Q-${dealUuid.slice(0, 8)}`,
      customer_account_id: customerId,
      status: 'accepted',
      currency: 'CHF',
      issue_date: '2026-01-01',
      net_amount_minor: 100000, vat_amount_minor: 0, shipping_amount_minor: 0, total_amount_minor: 100000,
      deal_uuid: dealUuid,
      created_by_admin_id: adminId,
    }).returning('id');
    return row?.id ?? row;
  }

  async function signedContract(number) {
    const [row] = await db('contracts').insert({
      customer_account_id: customerId,
      contract_number: number || `C-${crypto.randomBytes(4).toString('hex')}`,
      status: 'fully_signed',
      issue_date: '2026-01-01',
      created_at: new Date().toISOString(),
    }).returning('id');
    return row?.id ?? row;
  }

  const expectNormalLink = (ev, short) => {
    expect(ev.share_token).toMatch(/^[0-9a-f]{32}$/);
    expect(ev.share_link).toBe(short
      ? `/gallery/${ev.share_token}`
      : `/gallery/${ev.slug}/${ev.share_token}`);
  };

  it.each([false, true])('newShareLink mints a 32-hex token and its stored path (short URLs %s)', async (short) => {
    await setShortUrls(short);
    const link = await shareLinkService.newShareLink({ slug: 'some-gallery' });
    expect(link.shareToken).toMatch(/^[0-9a-f]{32}$/);
    expect(link.shareLinkToStore).toBe(short ? `/gallery/${link.shareToken}` : `/gallery/some-gallery/${link.shareToken}`);
    expect(link.shareLinkToStore).toBe(link.sharePath);
  });

  it('every way a gallery is created takes its token and link from newShareLink', () => {
    const src = (rel) => fs.readFileSync(path.join(__dirname, '..', '..', 'src', rel), 'utf8');
    for (const rel of [
      'services/eventCreationService.js',
      'routes/adminEvents/crud.js',
      'services/quoteService.js',
      'services/contract/conversions.js',
    ]) {
      expect({ rel, calls: /newShareLink\(/.test(src(rel)) }).toEqual({ rel, calls: true });
      expect({ rel, mints: /shareToken = crypto\.randomBytes/.test(src(rel)) }).toEqual({ rel, mints: false });
    }
  });

  it.each([false, true])('a quote converted to a gallery gets a normal token and link (short URLs %s)', async (short) => {
    await setShortUrls(short);
    const res = await quoteService.convertToEvent(await acceptedQuote(), adminId, { hold: true, skipInvoices: true });
    expectNormalLink(await db('events').where({ id: res.eventId }).first(), short);
  });

  it.each([false, true])('a standalone contract converted to a gallery gets a normal token and link (short URLs %s)', async (short) => {
    await setShortUrls(short);
    const res = await contractConversions.convertToEvent(await signedContract(), adminId);
    expectNormalLink(await db('events').where({ id: res.eventId }).first(), short);
  });

  it('a 64-hex token from an older conversion still resolves as a short link', async () => {
    const res = await quoteService.convertToEvent(await acceptedQuote(), adminId, { hold: true, skipInvoices: true });
    const legacy = crypto.randomBytes(32).toString('hex');
    await db('events').where({ id: res.eventId }).update({ share_token: legacy, share_link: legacy });
    // Upper-cased so it takes the token-shaped fallback, not the exact match.
    const resolved = await shareLinkService.resolveShareIdentifier(legacy.toUpperCase(), { includeDrafts: true });
    expect(resolved?.event?.id).toBe(res.eventId);
  });

  // Custom document numbering (Settings > Numbering) may hold any character,
  // e.g. Q/{YEAR}/{SEQ:04d}. The slug is built from it, and a "/" in the slug
  // splits /gallery/<slug>/<token> into more segments than the route takes.
  const URL_SAFE_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

  it.each(['Q/2026/0001', 'Ä 2026#0001?x=1&y', 'Q\\2026%20.0001'])('a quote numbered %j gets a URL-safe slug and a three-segment link', async (number) => {
    await setShortUrls(false);
    const res = await quoteService.convertToEvent(await acceptedQuote(number), adminId, { hold: true, skipInvoices: true });
    const ev = await db('events').where({ id: res.eventId }).first();
    expect(ev.slug).toMatch(URL_SAFE_SLUG);
    expect(ev.slug.startsWith('quote-')).toBe(true);
    expectNormalLink(ev, false);
    expect(ev.share_link.split('/').filter(Boolean)).toHaveLength(3);
  });

  it('a contract numbered C/2026/0001 gets a URL-safe slug and a three-segment link', async () => {
    await setShortUrls(false);
    const res = await contractConversions.convertToEvent(await signedContract('C/2026/0001'), adminId);
    const ev = await db('events').where({ id: res.eventId }).first();
    expect(ev.slug).toMatch(/^contract-c-2026-0001-[0-9a-f]{6}$/);
    expectNormalLink(ev, false);
  });

  it('a taken slug is not reused: the random suffix is drawn again', async () => {
    await setShortUrls(false);
    const taken = 'quote-q-2026-0777-aaaaaa';
    const first = await quoteService.convertToEvent(await acceptedQuote('Q-2026-0777x'), adminId, { hold: true, skipInvoices: true });
    await db('events').where({ id: first.eventId }).update({ slug: taken });
    const real = crypto.randomBytes;
    const suffixes = [Buffer.from('aaaaaa', 'hex'), Buffer.from('bbbbbb', 'hex')];
    const spy = jest.spyOn(crypto, 'randomBytes').mockImplementation((n, ...rest) => (n === 3 && suffixes.length ? suffixes.shift() : real(n, ...rest)));
    try {
      const res = await quoteService.convertToEvent(await acceptedQuote('Q/2026/0777'), adminId, { hold: true, skipInvoices: true });
      expect((await db('events').where({ id: res.eventId }).first()).slug).toBe('quote-q-2026-0777-bbbbbb');
    } finally {
      spy.mockRestore();
    }
  });
});
