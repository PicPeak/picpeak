/**
 * Restoring an archive of any size (issue 2748).
 *
 * The restore wrote every rebuilt photo row in one multi-row insert. Knex
 * compiles that on SQLite as INSERT ... SELECT ... UNION ALL, which SQLite
 * caps at 500 terms, so a gallery of more than 500 photos never came back:
 * the route answered 500 and every retry failed the same way. The rows now go
 * in chunks, inside one transaction, so a failure in a later chunk still
 * leaves no rows behind and the retry starts clean.
 *
 * Runs on SQLite, and on PostgreSQL too when PICPEAK_PG_TEST_URL is set.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { randomUUID } = require('crypto');
const express = require('express');
const request = require('supertest');

jest.setTimeout(180000);

const PHOTO_COUNT = 1100;
const BYTES = Buffer.from('not really a photo');
const name = (i) => `p${String(i).padStart(4, '0')}.jpg`;
// Far past the first chunk, so the chunks before it are already written.
const FAILING_FILENAME = name(1050);

function defineSuite(engine, pgUrl) {
  describe(`archive restore of more than 500 photos (${engine})`, () => {
    let tmpDir; let db; let cleanup; let app; let storagePath; let owner; let schema;

    beforeAll(async () => {
      tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'picpeak-restore-large-'));
      process.env.NODE_ENV = 'test';
      process.env.TEST_DATABASE_PATH = path.join(tmpDir, 'data', 'test.db');
      process.env.STORAGE_PATH = path.join(tmpDir, 'storage');
      await fs.promises.mkdir(path.dirname(process.env.TEST_DATABASE_PATH), { recursive: true });

      jest.resetModules();
      if (engine === 'pg') {
        schema = `restore_large_${randomUUID().replace(/-/g, '')}`;
        owner = require('knex')({ client: 'pg', connection: pgUrl });
        await owner.schema.createSchema(schema);
        process.env.DATABASE_CLIENT = 'pg';
        jest.doMock('../../knexfile', () => ({ client: 'pg', connection: pgUrl, searchPath: [schema], pool: { min: 0, max: 4 } }));
      }
      jest.doMock('../../src/middleware/auth', () => ({
        adminAuth: (req, _res, next) => { req.admin = { id: 1, username: 'tester' }; next(); },
      }));
      jest.doMock('../../src/middleware/permissions', () => ({
        requirePermission: () => (_req, _res, next) => next(),
      }));
      jest.doMock('../../src/middleware/ownership', () => ({
        requireEventOwnership: (_req, _res, next) => next(),
        requireEventOwner: (_req, _res, next) => next(),
      }));

      ({ db, cleanup } = await require('./helpers/crmDb').bootCrmDb());
      storagePath = process.env.STORAGE_PATH;
      await fs.promises.mkdir(path.join(storagePath, 'archives'), { recursive: true });

      app = express();
      app.use(express.json());
      app.use('/admin/archives', require('../../src/routes/adminArchives'));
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

    async function writeArchive(fileName) {
      const archiver = require('archiver');
      const manifest = [];
      for (let i = 0; i < PHOTO_COUNT; i += 1) {
        manifest.push({
          id: i + 1,
          filename: name(i),
          original_filename: `DSC_${i}.jpg`,
          type: 'individual',
          // A few rows carry credit keys the others lack.
          ...(i % 400 === 7 ? { credit_source: 'manual', credit_name: `Credit ${i}` } : {}),
        });
      }
      await new Promise((resolve, reject) => {
        const output = fs.createWriteStream(path.join(storagePath, 'archives', fileName));
        const zip = archiver('zip', { zlib: { level: 0 } });
        output.on('close', resolve);
        zip.on('error', reject);
        zip.pipe(output);
        for (let i = 0; i < PHOTO_COUNT; i += 1) zip.append(BYTES, { name: `individual/${name(i)}` });
        zip.append(Buffer.from(JSON.stringify(manifest)), { name: 'photos_manifest.json' });
        zip.finalize();
      });
      return path.join('archives', fileName);
    }

    async function seedArchivedEvent(slug) {
      const archivePath = await writeArchive(`${slug}.zip`);
      const [row] = await db('events').insert({
        slug,
        event_type: 'wedding',
        event_name: slug,
        event_date: '2026-06-27',
        host_email: 'h@example.com',
        admin_email: 'a@example.com',
        password_hash: 'x',
        share_link: `${slug}-share`,
        expires_at: new Date().toISOString(),
        is_archived: engine === 'pg' ? true : 1,
        archive_path: archivePath,
      }).returning('id');
      return typeof row === 'object' ? row.id : row;
    }

    const photoCount = async (eventId) => Number((await db('photos').where('event_id', eventId).count('id as n').first()).n);
    const isArchived = async (eventId) => [true, 1, '1'].includes((await db('events').where('id', eventId).first('is_archived')).is_archived);

    it('restores every photo', async () => {
      const eventId = await seedArchivedEvent('large-gallery');

      const res = await request(app).post(`/admin/archives/${eventId}/restore`).send({});

      expect(res.status).toBe(200);
      expect(await photoCount(eventId)).toBe(PHOTO_COUNT);
      expect(await isArchived(eventId)).toBe(false);
      const credited = Array.from(await db('photos').where('event_id', eventId).whereNotNull('credit_name').orderBy('filename').pluck('credit_name'));
      expect(credited).toEqual(['Credit 7', 'Credit 407', 'Credit 807']);
    });

    it('leaves no rows when a later chunk fails, and the retry restores everything', async () => {
      const eventId = await seedArchivedEvent('large-gallery-retry');
      if (engine === 'pg') {
        await db.raw(`CREATE FUNCTION fail_2748() RETURNS trigger AS $$ BEGIN
          IF NEW.filename = '${FAILING_FILENAME}' THEN RAISE EXCEPTION 'forced insert failure'; END IF;
          RETURN NEW; END $$ LANGUAGE plpgsql`);
        await db.raw('CREATE TRIGGER fail_2748 BEFORE INSERT ON photos FOR EACH ROW EXECUTE FUNCTION fail_2748()');
      } else {
        await db.raw(`CREATE TRIGGER fail_2748 BEFORE INSERT ON photos
          WHEN NEW.filename = '${FAILING_FILENAME}' BEGIN SELECT RAISE(ABORT, 'forced insert failure'); END`);
      }

      const failed = await request(app).post(`/admin/archives/${eventId}/restore`).send({});

      expect(failed.status).toBe(500);
      expect(await photoCount(eventId)).toBe(0);
      expect(await isArchived(eventId)).toBe(true);

      await db.raw('DROP TRIGGER fail_2748' + (engine === 'pg' ? ' ON photos' : ''));
      if (engine === 'pg') await db.raw('DROP FUNCTION fail_2748()');

      const retried = await request(app).post(`/admin/archives/${eventId}/restore`).send({});

      expect(retried.status).toBe(200);
      expect(await photoCount(eventId)).toBe(PHOTO_COUNT);
      expect(await isArchived(eventId)).toBe(false);
    });
  });
}

defineSuite('sqlite');
if (process.env.PICPEAK_PG_TEST_URL) defineSuite('pg', process.env.PICPEAK_PG_TEST_URL);
