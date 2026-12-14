/**
 * Auto-category rule engine (#1074 phase 3).
 *
 * The rules themselves are simple enough to read. What needs testing is the
 * promise around them: this engine may only ever fill an EMPTY category, and
 * everything it touches must be reversible. A photographer's own assignment
 * is a decision; this is a heuristic, and the heuristic never wins.
 */

const path = require('path');
const fs = require('fs');
const os = require('os');

process.env.NODE_ENV = 'test';
process.env.TEST_DATABASE_PATH = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-autocat-')), 'db.sqlite',
);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'autocat-test-secret';

const { bootCrmDb } = require('./helpers/crmDb');

let db; let cleanup; let engine;

async function seedEvent(slug) {
  const [row] = await db('events').insert({
    slug,
    event_type: 'wedding',
    event_name: slug,
    event_date: '2026-01-01',
    host_email: 'h@example.com',
    admin_email: 'a@example.com',
    password_hash: 'x',
    share_link: `${slug}-share`,
    expires_at: new Date().toISOString(),
    face_recognition_enabled: true,
  }).returning('id');
  return typeof row === 'object' ? row.id : row;
}

/** A scanned photo with `faceCount` faces, each `faceSide` px square. */
async function addScannedPhoto(eventId, faceCount, { faceSide = 400, categoryId = null } = {}) {
  const [p] = await db('photos').insert({
    event_id: eventId,
    filename: `${Math.random()}.jpg`,
    path: '/tmp/x.jpg',
    type: 'individual',
    width: 1000,
    height: 1000,
    processing_status: 'complete',
    face_status: 'done',
    face_count: faceCount,
    category_id: categoryId,
  }).returning('id');
  const photoId = typeof p === 'object' ? p.id : p;

  for (let i = 0; i < faceCount; i++) {
    await db('photo_faces').insert({
      photo_id: photoId,
      event_id: eventId,
      bbox_x: 10, bbox_y: 10, bbox_w: faceSide, bbox_h: faceSide,
      det_score: 0.95,
      model_version: 'test-v1',
      created_at: new Date().toISOString(),
    });
  }
  return photoId;
}

async function enable(on) {
  const existing = await db('app_settings')
    .where('setting_key', 'face_auto_categorize_enabled').first();
  if (existing) {
    await db('app_settings')
      .where('setting_key', 'face_auto_categorize_enabled')
      .update({ setting_value: JSON.stringify(on) });
  }
}

async function categoryOf(photoId) {
  const photo = await db('photos').where({ id: photoId }).first();
  if (!photo.category_id) return null;
  const cat = await db('photo_categories').where({ id: photo.category_id }).first();
  return cat?.slug ?? null;
}

describe('faceAutoCategories (#1074 phase 3)', () => {
  beforeAll(async () => {
    ({ db, cleanup } = await bootCrmDb());
    engine = require('../../src/services/faceAutoCategories');
    await enable(true);
  }, 120000);

  afterAll(async () => { if (cleanup) await cleanup(); });

  describe('rules', () => {
    it('sorts by face count, and by face size for portraits', async () => {
      const eventId = await seedEvent('rules');
      // 400px face in a 1000x1000 frame = 16% of the frame, over the 8% floor.
      const portrait = await addScannedPhoto(eventId, 1, { faceSide: 400 });
      const details = await addScannedPhoto(eventId, 0);
      const small = await addScannedPhoto(eventId, 3);
      const group = await addScannedPhoto(eventId, 9);

      await engine.categorizeEvent(eventId);

      expect(await categoryOf(details)).toBe('details');
      expect(await categoryOf(portrait)).toBe('portraits');
      expect(await categoryOf(small)).toBe('small-groups');
      expect(await categoryOf(group)).toBe('groups');
    });

    it('does not call a distant single face a portrait', async () => {
      // One person in a wide landscape is not a portrait of them. 60px in a
      // 1000x1000 frame is 0.36% — far below the 8% floor.
      const eventId = await seedEvent('small-face');
      const distant = await addScannedPhoto(eventId, 1, { faceSide: 60 });

      await engine.categorizeEvent(eventId);

      expect(await categoryOf(distant)).toBeNull();
    });

    it('ignores photos that have not been scanned', async () => {
      const eventId = await seedEvent('unscanned');
      const [p] = await db('photos').insert({
        event_id: eventId, filename: 'u.jpg', path: '/tmp/u.jpg', type: 'individual',
        processing_status: 'complete', face_status: 'pending',
      }).returning('id');
      const photoId = typeof p === 'object' ? p.id : p;

      await engine.categorizeEvent(eventId);
      expect(await categoryOf(photoId)).toBeNull();
    });
  });

  describe('the promise', () => {
    it('NEVER overwrites a category a person chose', async () => {
      // The single most important behaviour in this file.
      const eventId = await seedEvent('no-overwrite');
      const [c] = await db('photo_categories').insert({
        name: 'Ceremony', slug: 'ceremony', is_global: false, event_id: eventId,
        created_at: new Date().toISOString(),
      }).returning('id');
      const ceremonyId = typeof c === 'object' ? c.id : c;

      // 9 faces — the rules would call this "groups" if they were allowed to.
      const claimed = await addScannedPhoto(eventId, 9, { categoryId: ceremonyId });

      await engine.categorizeEvent(eventId);

      expect(await categoryOf(claimed)).toBe('ceremony');
      const row = await db('photos').where({ id: claimed }).first();
      expect(row.auto_categorized).toBeFalsy();
    });

    it('marks only what it assigned, so undo is exact', async () => {
      const eventId = await seedEvent('undo');
      const [c] = await db('photo_categories').insert({
        name: 'Ceremony', slug: 'ceremony-2', is_global: false, event_id: eventId,
        created_at: new Date().toISOString(),
      }).returning('id');
      const ceremonyId = typeof c === 'object' ? c.id : c;

      const manual = await addScannedPhoto(eventId, 4, { categoryId: ceremonyId });
      const auto = await addScannedPhoto(eventId, 4);

      await engine.categorizeEvent(eventId);
      expect(await categoryOf(auto)).toBe('small-groups');

      const result = await engine.undoEvent(eventId);

      expect(result.cleared).toBe(1);
      // The automatic one is cleared...
      expect(await categoryOf(auto)).toBeNull();
      // ...and the photographer's own choice survives untouched.
      expect(await categoryOf(manual)).toBe('ceremony-2');
    });

    it('is a no-op while the setting is off', async () => {
      const eventId = await seedEvent('disabled');
      const photoId = await addScannedPhoto(eventId, 0);

      await enable(false);
      const result = await engine.categorizeEvent(eventId);
      await enable(true);

      expect(result.skipped).toBe(true);
      expect(await categoryOf(photoId)).toBeNull();
    });

    it('is idempotent — a second run assigns nothing new', async () => {
      const eventId = await seedEvent('idempotent');
      await addScannedPhoto(eventId, 0);
      await addScannedPhoto(eventId, 7);

      const first = await engine.categorizeEvent(eventId);
      const second = await engine.categorizeEvent(eventId);

      expect(first.assigned).toBe(2);
      expect(second.assigned).toBe(0);
    });

    it('reuses one category per slug rather than creating duplicates', async () => {
      const eventId = await seedEvent('reuse');
      await addScannedPhoto(eventId, 0);
      await addScannedPhoto(eventId, 0);
      await addScannedPhoto(eventId, 0);

      await engine.categorizeEvent(eventId);

      const details = await db('photo_categories')
        .where({ slug: 'details' })
        .where(function () { this.where('event_id', eventId).orWhere('is_global', true); });
      expect(details).toHaveLength(1);
    });
  });

  // Several categories per photo (issue 2742): a photo a person categorised
  // gets the rule's category on top, marked automatic, and undo takes exactly
  // those rows back. With the flag off nothing changes for such a photo.
  describe('with several categories per photo (issue 2742)', () => {
    const isTrue = (v) => v === true || v === 1 || v === '1';
    async function setMulti(on) {
      await db('feature_flags').where({ key: 'multiCategory' }).update({ value: on });
      require('../../src/middleware/requireFeatureFlag').invalidateFeatureFlagCache();
    }
    async function category(eventId, slug) {
      const [c] = await db('photo_categories').insert({
        name: slug, slug, is_global: false, event_id: eventId, created_at: new Date().toISOString(),
      }).returning('id');
      return typeof c === 'object' ? c.id : c;
    }
    const extraRows = async (photoId) => (await db('photo_extra_categories').where({ photo_id: photoId }).orderBy('id'))
      .map((r) => ({ category_id: Number(r.category_id), auto: isTrue(r.auto_assigned) }));
    const slugOf = async (id) => (await db('photo_categories').where({ id }).first()).slug;

    beforeEach(() => setMulti(true));
    afterAll(() => setMulti(true));

    it('adds the rule\'s category as an automatic extra to a photo a person categorised', async () => {
      const eventId = await seedEvent('multi-add');
      const ceremony = await category(eventId, 'multi-ceremony');
      const claimed = await addScannedPhoto(eventId, 9, { categoryId: ceremony });
      const empty = await addScannedPhoto(eventId, 0);

      const first = await engine.categorizeEvent(eventId);
      expect(first.assigned).toBe(2);
      expect(await categoryOf(claimed)).toBe('multi-ceremony');
      expect((await db('photos').where({ id: claimed }).first()).auto_categorized).toBeFalsy();
      const added = await extraRows(claimed);
      expect(added).toHaveLength(1);
      expect(added[0].auto).toBe(true);
      expect(await slugOf(added[0].category_id)).toBe('groups');
      // The uncategorised photo still gets it as its primary.
      expect(await categoryOf(empty)).toBe('details');
      expect(await extraRows(empty)).toEqual([]);

      // Idempotent.
      expect((await engine.categorizeEvent(eventId)).assigned).toBe(0);
      expect(await extraRows(claimed)).toHaveLength(1);
    });

    it('leaves a photo the engine categorised itself alone', async () => {
      const eventId = await seedEvent('multi-auto-primary');
      const photo = await addScannedPhoto(eventId, 0);
      await engine.categorizeEvent(eventId);
      // A re-scan found faces: the automatic primary stays, nothing goes on top.
      await db('photos').where({ id: photo }).update({ face_count: 3 });
      expect((await engine.categorizeEvent(eventId)).assigned).toBe(0);
      expect(await extraRows(photo)).toEqual([]);
    });

    it('undo removes the automatic extras, keeps a person\'s, and moves one up where the primary goes', async () => {
      const eventId = await seedEvent('multi-undo');
      const ceremony = await category(eventId, 'multi-undo-ceremony');
      const food = await category(eventId, 'multi-undo-food');
      const claimed = await addScannedPhoto(eventId, 4, { categoryId: ceremony });
      const auto = await addScannedPhoto(eventId, 0);
      await engine.categorizeEvent(eventId);
      // A person adds a category to the automatically categorised photo.
      await db('photo_extra_categories').insert({ photo_id: auto, category_id: food, event_id: eventId });

      const result = await engine.undoEvent(eventId);
      expect(result.cleared).toBe(1);
      expect(result.clearedExtras).toBe(1);
      expect(await categoryOf(claimed)).toBe('multi-undo-ceremony');
      expect(await extraRows(claimed)).toEqual([]);
      // Its primary went; the person's extra became the primary.
      expect(await categoryOf(auto)).toBe('multi-undo-food');
      expect(await extraRows(auto)).toEqual([]);
      expect((await db('photos').where({ id: auto }).first()).auto_categorized).toBeFalsy();
    });

    it('a person adding the category makes the automatic extra theirs, so undo keeps it', async () => {
      const extras = require('../../src/services/photoExtraCategories');
      const eventId = await seedEvent('multi-manual-flip');
      const ceremony = await category(eventId, 'multi-flip-ceremony');
      const claimed = await addScannedPhoto(eventId, 9, { categoryId: ceremony });
      const viaPatch = await addScannedPhoto(eventId, 9, { categoryId: ceremony });
      await engine.categorizeEvent(eventId);
      const [{ category_id: groups }] = await extraRows(claimed);
      expect((await extraRows(viaPatch))[0].auto).toBe(true);

      // Bulk add (addCategory) and PATCH category_ids (setExtras).
      await db.transaction(async (trx) => {
        const rows = await trx('photos').whereIn('id', [claimed]).select('id', 'event_id', 'category_id');
        await extras.addCategory(trx, rows, groups);
        await extras.setExtras(trx, { id: viaPatch, event_id: eventId }, [groups]);
      });
      expect(await extraRows(claimed)).toEqual([{ category_id: groups, auto: false }]);
      expect(await extraRows(viaPatch)).toEqual([{ category_id: groups, auto: false }]);

      expect((await engine.undoEvent(eventId)).clearedExtras).toBe(0);
      expect(await extraRows(claimed)).toEqual([{ category_id: groups, auto: false }]);
    });

    it('with several categories off, a person\'s photo gets nothing on top', async () => {
      await setMulti(false);
      const eventId = await seedEvent('multi-off');
      const ceremony = await category(eventId, 'multi-off-ceremony');
      const claimed = await addScannedPhoto(eventId, 9, { categoryId: ceremony });
      const empty = await addScannedPhoto(eventId, 0);
      const result = await engine.categorizeEvent(eventId);
      expect(result.assigned).toBe(1);
      expect(await extraRows(claimed)).toEqual([]);
      expect(await categoryOf(empty)).toBe('details');
    });
    // Codex review of PR 2794.
    it('after a scan adds an extra to the scanned photo only', async () => {
      const eventId = await seedEvent('multi-scan-only');
      const ceremony = await category(eventId, 'scan-ceremony');
      const scanned = await addScannedPhoto(eventId, 9, { categoryId: ceremony });
      const other = await addScannedPhoto(eventId, 9, { categoryId: ceremony });
      const empty = await addScannedPhoto(eventId, 0);
      await engine.categorizeEvent(eventId, { photoIds: [scanned] });
      expect(await extraRows(scanned)).toHaveLength(1);
      expect(await extraRows(other)).toEqual([]);
      // An uncategorised photo is still swept, as before.
      expect(await categoryOf(empty)).toBe('details');
    });

    it('drops an automatic extra a new scan result no longer supports', async () => {
      const eventId = await seedEvent('multi-rescan');
      const ceremony = await category(eventId, 'rescan-ceremony');
      const photo = await addScannedPhoto(eventId, 9, { categoryId: ceremony });
      await engine.categorizeEvent(eventId);
      expect(await slugOf((await extraRows(photo))[0].category_id)).toBe('groups');
      // A rescan finds three faces: Groups no longer, Details instead.
      await db('photos').where({ id: photo }).update({ face_count: 3 });
      await engine.categorizeEvent(eventId, { photoIds: [photo] });
      const rows = await extraRows(photo);
      expect(rows).toHaveLength(1);
      expect(await slugOf(rows[0].category_id)).not.toBe('groups');
      expect(rows[0].auto).toBe(true);
    });

    it('never assigns a folder that holds the rule\'s slug', async () => {
      const eventId = await seedEvent('multi-folder-slug');
      await db('photo_categories').insert({
        name: 'Groups', slug: 'groups', is_global: false, is_folder: true, event_id: eventId, created_at: new Date().toISOString(),
      });
      const ceremony = await category(eventId, 'folder-ceremony');
      const claimed = await addScannedPhoto(eventId, 9, { categoryId: ceremony });
      const empty = await addScannedPhoto(eventId, 9);
      await engine.categorizeEvent(eventId);
      expect(await extraRows(claimed)).toEqual([]);
      expect((await db('photos').where({ id: empty }).first()).category_id).toBeNull();
    });
  });

  it('migration 397 adds auto_assigned to the table 396 created, and runs twice', async () => {
    const knex = require('knex')({ client: 'sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    try {
      for (const name of ['photos', 'photo_categories', 'events']) {
        await knex.schema.createTable(name, (t) => { t.increments('id'); });
      }
      await knex.schema.createTable('photo_extra_categories', (t) => {
        t.increments('id');
        t.integer('photo_id');
        t.integer('category_id');
        t.integer('event_id');
        t.timestamp('created_at');
      });
      await knex('photo_extra_categories').insert({ photo_id: 1, category_id: 2, event_id: 3 });
      const migration = require('../../migrations/core/397_photo_extra_categories_auto_assigned');
      await migration.up(knex);
      await migration.up(knex);
      expect(await knex.schema.hasColumn('photo_extra_categories', 'auto_assigned')).toBe(true);
      expect(Number((await knex('photo_extra_categories').first()).auto_assigned)).toBe(0);
    } finally {
      await knex.destroy();
    }
  });
});
