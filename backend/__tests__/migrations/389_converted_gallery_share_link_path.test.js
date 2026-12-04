/**
 * Galleries converted from a quote or a contract before issue 2707 stored
 * their 64-hex share token bare in share_link. The migration stores the path
 * the admin was already shown for it (/gallery/<token>), keeping the token,
 * so links already mailed, copied or printed as a QR code stay the same.
 */
const crypto = require('crypto');
const { bootCrmDb, seedMinimal } = require('../integration/helpers/crmDb');
const migration = require('../../migrations/core/389_converted_gallery_share_link_path');

jest.setTimeout(120000);

let db; let cleanup; let adminId;

beforeAll(async () => {
  ({ db, cleanup } = await bootCrmDb());
  ({ adminId } = await seedMinimal(db));
});

afterAll(async () => { if (cleanup) await cleanup(); });

async function gallery(shareLink, shareToken) {
  const slug = `g-${crypto.randomBytes(4).toString('hex')}`;
  const [row] = await db('events').insert({
    slug,
    event_name: slug,
    event_type: 'wedding',
    event_date: '2026-12-24',
    customer_email: 'c@example.com',
    admin_email: 'a@example.com',
    password_hash: 'x',
    share_link: shareLink(slug),
    share_token: shareToken,
    expires_at: '2027-12-24T00:00:00.000Z',
    created_by: adminId,
  }).returning('id');
  return row?.id ?? row;
}

const linkOf = async (id) => (await db('events').where({ id }).first('share_link')).share_link;

test('a bare 64-hex share_link becomes /gallery/<token>; other links stay; down puts it back', async () => {
  const legacy = crypto.randomBytes(32).toString('hex');
  const normal = crypto.randomBytes(16).toString('hex');
  const short = crypto.randomBytes(16).toString('hex');
  const ids = {
    legacy: await gallery(() => legacy, legacy),
    normal: await gallery((slug) => `/gallery/${slug}/${normal}`, normal),
    short: await gallery(() => `/gallery/${short}`, short),
  };

  await migration.up(db);
  expect(await linkOf(ids.legacy)).toBe(`/gallery/${legacy}`);
  expect((await db('events').where({ id: ids.legacy }).first('share_token')).share_token).toBe(legacy);
  expect(await linkOf(ids.short)).toBe(`/gallery/${short}`);
  expect(await linkOf(ids.normal)).toMatch(new RegExp(`^/gallery/g-[0-9a-f]{8}/${normal}$`));

  // Idempotent.
  await migration.up(db);
  expect(await linkOf(ids.legacy)).toBe(`/gallery/${legacy}`);

  await migration.down(db);
  expect(await linkOf(ids.legacy)).toBe(legacy);
  expect(await linkOf(ids.short)).toBe(`/gallery/${short}`);
});

test('epoch-ms dates a conversion stored on SQLite become ISO text; others stay', async () => {
  const id = await gallery((slug) => `/gallery/${slug}/${crypto.randomBytes(16).toString('hex')}`, crypto.randomBytes(16).toString('hex'));
  const other = await gallery((slug) => `/gallery/${slug}/${crypto.randomBytes(16).toString('hex')}`, crypto.randomBytes(16).toString('hex'));
  const ms = Date.UTC(2027, 11, 24, 0, 0, 0);
  // Numbers, as a Date written outside Jest lands on SQLite.
  await db('events').where({ id }).update({ expires_at: ms, created_at: ms - 1000, updated_at: ms - 500 });
  // A seconds-sized number is not what a Date stores; it is left alone.
  await db('events').where({ id: other }).update({ expires_at: 1700000000 });
  const read = (eventId) => db('events').where({ id: eventId })
    .first(db.raw('expires_at, typeof(expires_at) AS t, created_at, updated_at'));

  await migration.up(db);
  expect(await read(id)).toEqual({
    expires_at: '2027-12-24T00:00:00.000Z',
    t: 'text',
    created_at: '2027-12-23T23:59:59.000Z',
    updated_at: '2027-12-23T23:59:59.500Z',
  });
  expect((await read(other)).expires_at).toBe(1700000000);

  await migration.up(db);
  expect((await read(id)).expires_at).toBe('2027-12-24T00:00:00.000Z');
});

test('a slug with "/" is left as it is (its storage folder has that name) and named in the log', async () => {
  const id = await gallery(() => `/gallery/${crypto.randomBytes(16).toString('hex')}`, crypto.randomBytes(16).toString('hex'));
  await db('events').where({ id }).update({ slug: 'quote-q/2026/0001-abcdef' });
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});
  try {
    await migration.up(db);
    expect(log.mock.calls.flat().join('\n')).toMatch(new RegExp(`galleries (?:\\d+, )*${id}\\b.*"/" in their slug`));
  } finally {
    log.mockRestore();
  }
  expect((await db('events').where({ id }).first('slug')).slug).toBe('quote-q/2026/0001-abcdef');
});
