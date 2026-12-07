/**
 * Attaching any number of photos to a transfer (issue 2751).
 *
 * addFiles wrote every transfer_files row in one multi-row insert. Knex
 * compiles that on SQLite as INSERT ... SELECT ... UNION ALL, which SQLite
 * caps at 500 terms, so attaching more than 500 photos (the routes accept
 * 5,000) failed with nothing attached. The rows now go in chunks inside one
 * transaction, so a failure in a later chunk still leaves nothing attached.
 * createTransfer attaches through addFiles, so creation is covered too.
 *
 * Runs on SQLite, and on PostgreSQL too when PICPEAK_PG_TEST_URL is set.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { randomUUID } = require('crypto');

jest.setTimeout(180000);

const PHOTO_COUNT = 1200;
const superAdmin = { id: null, roleName: 'super_admin' };

function defineSuite(engine, pgUrl) {
  describe(`transfer with more than 500 photos (${engine})`, () => {
    let tmpDir; let db; let cleanup; let owner; let schema; let transferService; let photoIds;

    beforeAll(async () => {
      tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'picpeak-transfer-large-'));
      process.env.NODE_ENV = 'test';
      process.env.TEST_DATABASE_PATH = path.join(tmpDir, 'data', 'test.db');
      process.env.STORAGE_PATH = path.join(tmpDir, 'storage');
      process.env.JWT_SECRET = process.env.JWT_SECRET || 'transfer-large-test-secret';
      await fs.promises.mkdir(path.dirname(process.env.TEST_DATABASE_PATH), { recursive: true });

      jest.resetModules();
      if (engine === 'pg') {
        schema = `transfer_large_${randomUUID().replace(/-/g, '')}`;
        owner = require('knex')({ client: 'pg', connection: pgUrl });
        await owner.schema.createSchema(schema);
        process.env.DATABASE_CLIENT = 'pg';
        jest.doMock('../../knexfile', () => ({ client: 'pg', connection: pgUrl, searchPath: [schema], pool: { min: 0, max: 4 } }));
      }

      ({ db, cleanup } = await require('../integration/helpers/crmDb').bootCrmDb());
      transferService = require('../../src/services/transferService');

      const [ev] = await db('events').insert({
        slug: 'transfer-large', event_type: 'wedding', event_name: 'Transfer large', event_date: '2026-08-01',
        host_email: 'h@example.com', admin_email: 'a@example.com', password_hash: 'x',
        share_link: '/gallery/transfer-large/share', share_token: 'transfer-large-share',
        expires_at: new Date(Date.now() + 864e5).toISOString(),
        is_active: engine === 'pg' ? true : 1, is_archived: engine === 'pg' ? false : 0,
        created_at: new Date().toISOString(),
      }).returning('id');
      const eventId = typeof ev === 'object' ? ev.id : ev;

      for (let start = 0; start < PHOTO_COUNT; start += 100) {
        const batch = [];
        for (let i = start; i < Math.min(start + 100, PHOTO_COUNT); i += 1) {
          batch.push({
            event_id: eventId, filename: `p${i}.jpg`, path: `events/${eventId}/p${i}.jpg`,
            type: 'individual', uploaded_at: new Date().toISOString(),
          });
        }
        await db('photos').insert(batch);
      }
      photoIds = Array.from(await db('photos').where('event_id', eventId).orderBy('id').pluck('id')).map(Number);
      expect(photoIds).toHaveLength(PHOTO_COUNT);
    });

    afterAll(async () => {
      if (cleanup) await cleanup(); else if (db) await db.destroy();
      if (owner) {
        await owner.schema.dropSchema(schema, true);
        await owner.destroy();
        delete process.env.DATABASE_CLIENT;
        jest.dontMock('../../knexfile');
      }
      await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    });

    async function mkTransfer(title) {
      const [row] = await db('transfers').insert({
        token: randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, ''),
        title,
        expires_at: new Date(Date.now() + 864e5).toISOString(),
        download_count: 0, is_active: engine === 'pg' ? true : 1, grace_days: 7,
        allow_uploads: engine === 'pg' ? false : 0, delivery_method: 'link',
        created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
      }).returning('id');
      return typeof row === 'object' ? row.id : row;
    }

    const attached = async (transferId) => Array.from(await db('transfer_files')
      .where('transfer_id', transferId).orderBy('sort_order').select('photo_id', 'sort_order', 'created_at'))
      .map((r) => ({ ...r, photo_id: Number(r.photo_id), sort_order: Number(r.sort_order) }));

    it('attaches every photo in the order given, then skips the ones already attached', async () => {
      const transferId = await mkTransfer('large');
      // Not in id order, so the sort order has to follow the request.
      const firstPick = photoIds.slice(0, 700).reverse();

      await transferService.addFiles(transferId, firstPick, superAdmin);
      let rows = await attached(transferId);
      expect(rows.map((r) => r.photo_id)).toEqual(firstPick);
      expect(rows.map((r) => r.sort_order)).toEqual(firstPick.map((_, i) => i + 1));
      // A real timestamp, not "[object Object]".
      expect(Number.isNaN(new Date(rows[0].created_at).getTime())).toBe(false);

      // The whole selection again: only the 500 new ones go in, after the rest.
      const result = await transferService.addFiles(transferId, photoIds, superAdmin);
      rows = await attached(transferId);
      expect(rows.map((r) => r.photo_id)).toEqual([...firstPick, ...photoIds.slice(700)]);
      expect(rows.map((r) => r.sort_order)).toEqual(photoIds.map((_, i) => i + 1));
      expect(result.files).toHaveLength(PHOTO_COUNT);

      const { updated_at: updatedAt } = await db('transfers').where('id', transferId).first('updated_at');
      expect(new Date(updatedAt).getTime()).toBeGreaterThan(Date.parse('2026-01-01T00:00:00.000Z'));
    });

    it('attaches nothing when a later chunk fails', async () => {
      const transferId = await mkTransfer('large-failing');
      const failingPhoto = photoIds[1100];
      if (engine === 'pg') {
        await db.raw(`CREATE FUNCTION fail_2751() RETURNS trigger AS $$ BEGIN
          IF NEW.photo_id = ${failingPhoto} THEN RAISE EXCEPTION 'forced insert failure'; END IF;
          RETURN NEW; END $$ LANGUAGE plpgsql`);
        await db.raw('CREATE TRIGGER fail_2751 BEFORE INSERT ON transfer_files FOR EACH ROW EXECUTE FUNCTION fail_2751()');
      } else {
        await db.raw(`CREATE TRIGGER fail_2751 BEFORE INSERT ON transfer_files
          WHEN NEW.photo_id = ${failingPhoto} BEGIN SELECT RAISE(ABORT, 'forced insert failure'); END`);
      }

      try {
        await expect(transferService.addFiles(transferId, photoIds, superAdmin)).rejects.toThrow(/forced insert failure/);
      } finally {
        await db.raw(engine === 'pg' ? 'DROP TRIGGER fail_2751 ON transfer_files' : 'DROP TRIGGER fail_2751');
        if (engine === 'pg') await db.raw('DROP FUNCTION fail_2751()');
      }

      expect(await attached(transferId)).toEqual([]);
      const { updated_at: updatedAt } = await db('transfers').where('id', transferId).first('updated_at');
      expect(new Date(updatedAt).toISOString()).toBe('2026-01-01T00:00:00.000Z');

      // And the retry attaches everything.
      await transferService.addFiles(transferId, photoIds, superAdmin);
      expect((await attached(transferId)).map((r) => r.photo_id)).toEqual(photoIds);
    });

    it('creates a transfer with every photo', async () => {
      const transfer = await transferService.createTransfer({ title: 'created large', photoIds }, superAdmin);
      const rows = await attached(transfer.id);
      expect(rows.map((r) => r.photo_id)).toEqual(photoIds);
      expect(rows.map((r) => r.sort_order)).toEqual(photoIds.map((_, i) => i + 1));
      expect(transfer.files).toHaveLength(PHOTO_COUNT);
    });
  });
}

defineSuite('sqlite');
if (process.env.PICPEAK_PG_TEST_URL) defineSuite('pg', process.env.PICPEAK_PG_TEST_URL);
