/**
 * The prebuilt download-all ZIP on two backend replicas (issue 2698).
 *
 * Each replica is its own DownloadZipService instance on one database and
 * one storage directory, so the only state they share is what a second
 * container would share. Replica B builds; replica A changes the gallery
 * and invalidates while B's build is in flight. No archive of the photo set
 * B read may be published afterwards.
 *
 * Used by downloadZipReplicas.test.js (SQLite) and
 * downloadZipReplicas.pg.test.js (PostgreSQL); `boot` returns { db, teardown }.
 */
const path = require('path');
const fsp = require('fs/promises');
const StreamZip = require('node-stream-zip');

function defineReplicaSuite(title, boot) {
  describe(title, () => {
    let db; let teardown; let storage; let Service;
    let replicaA; let replicaB;
    let seq = 0;

    const unwrap = (rows) => (typeof rows[0] === 'object' && rows[0] !== null ? rows[0].id : rows[0]);

    beforeAll(async () => {
      ({ db, teardown } = await boot());
      storage = require('../../../src/services/storage').getStorage();
      Service = require('../../../src/services/downloadZipService').constructor;
    }, 180000);

    afterAll(async () => { if (teardown) await teardown(); });

    beforeEach(() => {
      replicaA = new Service();
      replicaB = new Service();
    });

    afterEach(async () => {
      jest.restoreAllMocks();
      // Clears the 5 s rebuild timers an invalidate() armed.
      await replicaA.stop();
      await replicaB.stop();
    });

    async function makeEvent(photoCount) {
      seq += 1;
      const slug = `replica-zip-${seq}`;
      const id = unwrap(await db('events').insert({
        slug,
        event_type: 'wedding',
        event_name: `Replica ${slug}`,
        event_date: '2026-08-01',
        host_email: 'host@example.com',
        password_hash: 'x',
        share_link: `/gallery/${slug}/share`,
        share_token: `${slug}-share`,
        expires_at: new Date(Date.now() + 7 * 864e5).toISOString(),
        is_active: 1,
        is_archived: 0,
        is_draft: 0,
        created_at: new Date().toISOString(),
      }).returning('id'));
      const photoIds = [];
      for (let i = 0; i < photoCount; i += 1) photoIds.push(await addPhoto(id, slug, i));
      return { id, slug, photoIds };
    }

    async function addPhoto(eventId, slug, i) {
      const filename = `photo-${i}.jpg`;
      const key = `events/active/${slug}/individual/${filename}`;
      const bytes = Buffer.from(`photo ${i} of ${slug}`);
      await storage.put(key, bytes, { contentType: 'image/jpeg' });
      return unwrap(await db('photos').insert({
        event_id: eventId, filename, path: key, type: 'individual', size_bytes: bytes.length,
        source_origin: 'managed', mime_type: 'image/jpeg', uploaded_at: new Date().toISOString(),
      }).returning('id'));
    }

    // The zips in the event's cache folder, whatever their names.
    async function cachedZips(slug) {
      const dir = path.join(process.env.STORAGE_PATH, 'events/active', slug, '.download-cache');
      const names = await fsp.readdir(dir).catch(() => []);
      return names.filter((n) => n.endsWith('.zip')).sort();
    }

    async function entryNames(key) {
      const zip = new StreamZip.async({ file: path.join(process.env.STORAGE_PATH, key) });
      try {
        return Object.values(await zip.entries()).filter((e) => !e.isDirectory).map((e) => e.name).sort();
      } finally {
        await zip.close();
      }
    }

    const published = async (id) => (await db('events').where({ id }).first('download_zip_path')).download_zip_path;

    // Parks the next call of `method` on the shared storage until released.
    function parkNext(method) {
      const real = storage[method].bind(storage);
      let release; let arrived;
      const gate = new Promise((resolve) => { release = resolve; });
      const reached = new Promise((resolve) => { arrived = resolve; });
      jest.spyOn(storage, method).mockImplementationOnce(async (...args) => {
        arrived();
        await gate;
        return real(...args);
      });
      return { reached, release };
    }

    // invalidate() runs its database work fire-and-forget; wait for it.
    const settled = async (replica, id) => { await replica.pendingCleanups.get(id); };

    test('invalidate() on A while B uploads: B publishes nothing', async () => {
      const { id, slug, photoIds } = await makeEvent(3);
      const upload = parkNext('putFromFile');
      const build = replicaB.generateZip(id);
      await upload.reached;

      // A photo is deleted on replica A.
      await db('photos').where({ id: photoIds[0] }).update({ deleted_at: new Date().toISOString() });
      replicaA.invalidate(id);
      await settled(replicaA, id);

      upload.release();
      expect(await build).toEqual({ success: false, error: 'Build invalidated' });
      expect(await published(id)).toBeNull();
      expect(await cachedZips(slug)).toEqual([]);
      expect(await replicaB.getZipInfo(id)).toBeNull();
    });

    test('invalidate() on A while B is still reading photos: B publishes nothing', async () => {
      const { id, slug, photoIds } = await makeEvent(3);
      const read = parkNext('stat');
      const build = replicaB.generateZip(id);
      await read.reached;

      await db('photos').where({ id: photoIds[1] }).update({ deleted_at: new Date().toISOString() });
      replicaA.invalidate(id);
      await settled(replicaA, id);

      read.release();
      expect(await build).toEqual({ success: false, error: 'Build invalidated' });
      expect(await published(id)).toBeNull();
      expect(await cachedZips(slug)).toEqual([]);
    });

    test('A rebuilds before B\'s stale upload lands: A\'s archive stays published', async () => {
      const { id, slug, photoIds } = await makeEvent(3);
      const upload = parkNext('putFromFile');
      const stale = replicaB.generateZip(id);
      await upload.reached;

      await db('photos').where({ id: photoIds[0] }).update({ deleted_at: new Date().toISOString() });
      replicaA.invalidate(id);
      await settled(replicaA, id);
      // A's debounced rebuild, run now; B's upload is still parked.
      expect(await replicaA.generateZip(id)).toMatchObject({ success: true });

      upload.release();
      expect(await stale).toEqual({ success: false, error: 'Build invalidated' });

      const key = await published(id);
      expect(key).toBeTruthy();
      expect(await entryNames(key)).toEqual(['photo-1.jpg', 'photo-2.jpg']);
      expect(await cachedZips(slug)).toEqual([path.posix.basename(key)]);
      expect(await replicaB.getZipInfo(id)).toMatchObject({ key });
    });

    test('invalidateIfBuilt() on A while B uploads: B publishes nothing', async () => {
      const { id, slug } = await makeEvent(2);
      const upload = parkNext('putFromFile');
      const build = replicaB.generateZip(id);
      await upload.reached;

      // A photo finished processing on replica A. A has no build of its own
      // and nothing published.
      await addPhoto(id, slug, 2);
      await replicaA.invalidateIfBuilt(id);
      await settled(replicaA, id);

      upload.release();
      expect(await build).toEqual({ success: false, error: 'Build invalidated' });
      expect(await published(id)).toBeNull();
      expect(await cachedZips(slug)).toEqual([]);
    });

    test('invalidateIfBuilt() on A after B published: the archive goes', async () => {
      const { id, slug } = await makeEvent(2);
      expect(await replicaB.generateZip(id)).toMatchObject({ success: true });
      expect(await cachedZips(slug)).toHaveLength(1);

      await addPhoto(id, slug, 2);
      await replicaA.invalidateIfBuilt(id);
      await settled(replicaA, id);

      expect(await published(id)).toBeNull();
      expect(await cachedZips(slug)).toEqual([]);
    });

    describe('failed writes', () => {
      // The last photo goes: the rebuild finds no photos and publishes
      // nothing, so only the invalidation's cleanup can take the old archive.
      async function deleteLastPhotoAndInvalidate(failures) {
        const { id, slug, photoIds } = await makeEvent(1);
        expect(await replicaA.generateZip(id)).toMatchObject({ success: true });
        const write = jest.spyOn(replicaA, '_writeGeneration');
        for (let i = 0; i < failures; i += 1) {
          write.mockRejectedValueOnce(Object.assign(new Error('SQLITE_BUSY: database is locked'), { code: 'SQLITE_BUSY' }));
        }
        await db('photos').where({ id: photoIds[0] }).update({ deleted_at: new Date().toISOString() });
        replicaA.invalidate(id);
        await settled(replicaA, id);
        expect(await replicaA.generateZip(id)).toEqual({ success: false, error: 'No photos' });
        return { id, slug };
      }

      test('one failed generation write is retried and the archive goes', async () => {
        const { id, slug } = await deleteLastPhotoAndInvalidate(1);
        expect(await replicaA.getZipInfo(id)).toBeNull();
        expect(await cachedZips(slug)).toEqual([]);
      });

      test('a generation write that keeps failing still takes the archive down', async () => {
        const { id, slug } = await deleteLastPhotoAndInvalidate(10);
        expect(await replicaA.getZipInfo(id)).toBeNull();
        expect(await cachedZips(slug)).toEqual([]);
      });

      test('a zip whose delete failed is removed by the next publish and by cleanup()', async () => {
        const { id, slug } = await makeEvent(2);
        const first = await replicaA.generateZip(id);
        expect(first).toMatchObject({ success: true });
        const realDelete = storage.delete.bind(storage);
        jest.spyOn(storage, 'delete').mockImplementation(async (key) => {
          if (key === first.key) throw new Error('bucket unreachable');
          return realDelete(key);
        });
        replicaA.invalidate(id);
        await settled(replicaA, id);
        expect(await published(id)).toBeNull();
        expect(await cachedZips(slug)).toEqual([path.posix.basename(first.key)]);
        storage.delete.mockRestore();

        const second = await replicaA.generateZip(id);
        expect(second).toMatchObject({ success: true });
        expect(await cachedZips(slug)).toEqual([path.posix.basename(second.key)]);

        // Another orphan, then the event is archived.
        await storage.put(replicaA.getCacheKey(slug, 0), Buffer.from('orphan'), { contentType: 'application/zip' });
        await replicaA.cleanup(id);
        expect(await published(id)).toBeNull();
        expect(await cachedZips(slug)).toEqual([]);
      });

      test('the sweep never takes a zip of the current or a later generation', async () => {
        const { id, slug } = await makeEvent(1);
        const { download_zip_generation: g } = await db('events').where({ id }).first('download_zip_generation');
        const later = replicaA.getCacheKey(slug, Number(g) + 3);
        await storage.put(later, Buffer.from('in flight elsewhere'), { contentType: 'application/zip' });
        const built = await replicaA.generateZip(id);
        expect(built).toMatchObject({ success: true });
        expect(await cachedZips(slug)).toEqual([path.posix.basename(built.key), path.posix.basename(later)].sort());
      });
    });

    describe('a single replica', () => {
      test('builds, serves, invalidates and rebuilds', async () => {
        const { id, slug, photoIds } = await makeEvent(2);
        const first = await replicaA.generateZip(id);
        expect(first).toMatchObject({ success: true });
        const info = await replicaA.getZipInfo(id);
        expect(info).toMatchObject({ key: first.key, size: first.size });
        expect(await entryNames(info.key)).toEqual(['photo-0.jpg', 'photo-1.jpg']);

        await db('photos').where({ id: photoIds[0] }).update({ deleted_at: new Date().toISOString() });
        replicaA.invalidate(id);
        await settled(replicaA, id);
        expect(await published(id)).toBeNull();
        expect(await cachedZips(slug)).toEqual([]);

        const second = await replicaA.generateZip(id);
        expect(second).toMatchObject({ success: true });
        expect(await entryNames(second.key)).toEqual(['photo-1.jpg']);
        expect(await cachedZips(slug)).toEqual([path.posix.basename(second.key)]);
      });

      test('an invalidate() during its own upload discards the build', async () => {
        const { id, slug } = await makeEvent(2);
        const upload = parkNext('putFromFile');
        const build = replicaA.generateZip(id);
        await upload.reached;
        replicaA.invalidate(id);
        await settled(replicaA, id);
        upload.release();
        expect(await build).toEqual({ success: false, error: 'Build invalidated' });
        expect(await published(id)).toBeNull();
        expect(await cachedZips(slug)).toEqual([]);
      });

      test('invalidateIfBuilt() with nothing built or building leaves no rebuild armed', async () => {
        const { id } = await makeEvent(1);
        await replicaA.invalidateIfBuilt(id);
        expect(replicaA.debounceTimers.has(id)).toBe(false);
        expect(replicaA.pendingCleanups.has(id)).toBe(false);
        // A build afterwards still publishes.
        expect(await replicaA.generateZip(id)).toMatchObject({ success: true });
        expect(await published(id)).toBeTruthy();
      });

      test('an archive published under the old fixed key is served, then replaced and removed', async () => {
        const { id, slug } = await makeEvent(1);
        const legacyKey = replicaA.getCacheKey(slug);
        await storage.put(legacyKey, Buffer.from('legacy zip'), { contentType: 'application/zip' });
        await db('events').where({ id }).update({
          download_zip_path: legacyKey, download_zip_generated_at: new Date().toISOString(),
        });
        expect(await replicaA.getZipInfo(id)).toMatchObject({ key: legacyKey, size: 10 });

        replicaA.invalidate(id);
        await settled(replicaA, id);
        expect(await storage.exists(legacyKey)).toBe(false);
        expect(await published(id)).toBeNull();

        // A legacy zip left behind by a cleared row goes with the next publish.
        await storage.put(legacyKey, Buffer.from('orphan'), { contentType: 'application/zip' });
        const built = await replicaA.generateZip(id);
        expect(built).toMatchObject({ success: true });
        expect(built.key).not.toBe(legacyKey);
        expect(await cachedZips(slug)).toEqual([path.posix.basename(built.key)]);
      });

      test('cleanup() removes the published archive and stops a build elsewhere', async () => {
        const { id, slug } = await makeEvent(2);
        expect(await replicaA.generateZip(id)).toMatchObject({ success: true });
        const upload = parkNext('putFromFile');
        // invalidate() would clean up first; a direct build on B stands for
        // one that started before A's cleanup() (event archived).
        const build = replicaB.generateZip(id);
        await upload.reached;
        await replicaA.cleanup(id);
        upload.release();
        expect(await build).toEqual({ success: false, error: 'Build invalidated' });
        expect(await published(id)).toBeNull();
        expect(await cachedZips(slug)).toEqual([]);
      });
    });
  });
}

module.exports = { defineReplicaSuite };
