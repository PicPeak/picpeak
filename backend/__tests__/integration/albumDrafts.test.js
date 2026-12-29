'use strict';

/**
 * End-to-end integration tests for optional timestamp-first album drafts (#2251).
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const cookieParser = require('cookie-parser');
const request = require('supertest');
const jwt = require('jsonwebtoken');

process.env.TEST_DATABASE_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-album-drafts-')), 'test.sqlite');
process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');

jest.mock('express-rate-limit', () => () => (_req, _res, next) => next());

const { invalidateFeatureFlagCache } = require('../../src/middleware/requireFeatureFlag');
const { createWorker } = require('../../src/services/albumDrafts/worker');
const { eraseCustomer } = require('../../src/services/customerAccountsService');
const { deleteEventRows } = require('../../src/routes/adminEvents/helpers');
const { FORMAT_PRESETS } = require('../../src/services/albumDrafts/layoutEngine');
const { formatBoolean } = require('../../src/utils/dbCompat');
const { bootCrmDb, seedMinimal, assignAdminRole } = require('./helpers/crmDb');

function buildApp(mountPath, router) {
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use(cookieParser());
  app.use(mountPath, router);
  app.use((err, _req, res, _next) => {
    res.status(err.statusCode || err.status || 500).json({
      error: err.message,
      code: err.code || undefined,
    });
  });
  return app;
}

describe('album drafts integration (#2251)', () => {
  let db;
  let cleanup;
  let adminApp;
  let galleryApp;
  let ownerId;
  let otherAdminId;
  let ownerToken;
  let otherToken;
  let customerId;
  let eventId;
  let slug;

  async function setFlag(key, value) {
    const existing = await db('feature_flags').where({ key }).first();
    if (existing) await db('feature_flags').where({ key }).update({ value: formatBoolean(value) });
    else await db('feature_flags').insert({ key, value: formatBoolean(value) });
    invalidateFeatureFlagCache();
  }

  async function signAdmin(id) {
    const user = await db('admin_users').where({ id }).first();
    return jwt.sign(
      { id, type: 'admin', username: user.username, is_active: true },
      process.env.JWT_SECRET,
      { algorithm: 'HS256', issuer: 'picpeak-auth', expiresIn: '1h' },
    );
  }

  async function signGalleryToken(level, extra = {}) {
    const payload = {
      type: 'gallery',
      eventId,
      eventSlug: slug,
      accessLevel: level,
      ...extra,
    };
    return jwt.sign(payload, process.env.JWT_SECRET, {
      algorithm: 'HS256',
      issuer: 'picpeak-auth',
      expiresIn: '1h',
    });
  }

  async function seedPhotos(evId, count, opts = {}) {
    const baseMs = Date.UTC(2026, 5, 14, 8, 0, 0);
    const rows = [];
    for (let i = 0; i < count; i += 1) {
      const ts = new Date(baseMs + i * (opts.stepMs || 60000)).toISOString().slice(0, 19);
      rows.push({
        event_id: evId,
        filename: `img_${evId}_${i}.jpg`,
        original_filename: `IMG_${String(i + 1).padStart(4, '0')}.jpg`,
        path: `events/${evId}/img_${i}.jpg`,
        mime_type: 'image/jpeg',
        width: i % 3 === 0 ? 4000 : 6000,
        height: i % 3 === 0 ? 6000 : 4000,
        size_bytes: 2_000_000 + i,
        captured_at: ts,
        captured_at_wall: ts,
        processing_status: 'complete',
        visibility: opts.visibility || 'visible',
        type: 'photo',
        media_type: 'image',
        favorite_count: i === 5 ? 2 : 0,
      });
    }
    for (let i = 0; i < rows.length; i += 200) {
      await db('photos').insert(rows.slice(i, i + 200));
    }
    return db('photos').where({ event_id: evId }).orderBy('id', 'asc');
  }

  beforeAll(async () => {
    ({ db, cleanup } = await bootCrmDb());
    const seed = await seedMinimal(db);
    ownerId = seed.adminId;
    customerId = seed.customerId;
    await assignAdminRole(db, ownerId);

    const photoRole = await db('roles').insert({ name: 'album_draft_other_photo', display_name: 'Other Photographer' }).returning('id');
    const photoRoleId = Number(photoRole[0]?.id ?? photoRole[0]);
    const perms = await db('permissions').whereIn('name', ['events.view', 'events.edit']);
    if (perms.length) {
      await db('role_permissions').insert(perms.map((p) => ({ role_id: photoRoleId, permission_id: p.id })));
    }
    const [other] = await db('admin_users').insert({
      username: 'other_2251',
      email: 'other2251@example.test',
      password_hash: 'hash',
      role_id: photoRoleId,
      is_active: formatBoolean(true),
      must_change_password: formatBoolean(false),
    }).returning('id');
    otherAdminId = Number(other?.id ?? other);
    require('../../src/middleware/permissions').clearPermissionCache();

    ownerToken = await signAdmin(ownerId);
    otherToken = await signAdmin(otherAdminId);

    slug = `wedding-2251-${crypto.randomUUID().slice(0, 8)}`;
    const [ev] = await db('events').insert({
      slug,
      event_name: 'Wedding 2251',
      event_type: 'wedding',
      is_active: formatBoolean(true),
      created_by: ownerId,
      host_email: 'host2251@example.test',
      admin_email: 'admin2251@example.test',
      password_hash: 'unused',
      share_link: `https://example.test/gallery/${slug}`,
      share_token: crypto.randomUUID(),
    }).returning('id');
    eventId = Number(ev?.id ?? ev);

    adminApp = buildApp('/api/admin/album-drafts', require('../../src/routes/adminAlbumDrafts'));
    galleryApp = buildApp('/api/gallery', require('../../src/routes/gallery/albumDrafts'));
  }, 60000);

  afterAll(async () => {
    if (cleanup) await cleanup();
    fs.rmSync(path.dirname(process.env.TEST_DATABASE_PATH), { recursive: true, force: true });
  });

  test('feature flag defaults to false and blocks admin & gallery routes', async () => {
    const flag = await db('feature_flags').where({ key: 'albumDrafts' }).first();
    expect(Boolean(flag?.value)).toBe(false);

    const adminRes = await request(adminApp)
      .get(`/api/admin/album-drafts/events/${eventId}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect([403, 404]).toContain(adminRes.status);

    const clientToken = await signGalleryToken('client');
    const galRes = await request(galleryApp)
      .get(`/api/gallery/${slug}/album-drafts`)
      .set('Authorization', `Bearer ${clientToken}`);
    expect([403, 404]).toContain(galRes.status);
  });

  test('full lifecycle: 2,000-photo generation, dedup/cancel/recovery, non-destructive edits & regen, linked #2222 offer, client proof & exact-version approval invalidation, GDPR erasure & event deletion', async () => {
    await setFlag('albumDrafts', true);

    // Seed 2,000 live photos + excluded hidden, trashed, and video rows.
    const photos = await seedPhotos(eventId, 2000, { stepMs: 15000 });
    await db('photos').insert([
      {
        event_id: eventId, filename: 'hidden.jpg', original_filename: 'hidden.jpg', path: 'h.jpg',
        mime_type: 'image/jpeg', width: 4000, height: 3000, processing_status: 'ready', visibility: 'hidden', type: 'photo', media_type: 'image',
      },
      {
        event_id: eventId, filename: 'trashed.jpg', original_filename: 'trashed.jpg', path: 't.jpg',
        mime_type: 'image/jpeg', width: 4000, height: 3000, processing_status: 'ready', visibility: 'visible', type: 'photo', media_type: 'image', deleted_at: new Date().toISOString(),
      },
      {
        event_id: eventId, filename: 'clip.mp4', original_filename: 'clip.mp4', path: 'c.mp4',
        mime_type: 'video/mp4', width: 1920, height: 1080, processing_status: 'ready', visibility: 'visible', type: 'video', media_type: 'video',
      },
    ]);

    // Optional read-only linked #2222 offer using REAL v2 structured size attribute (never modified!).
    const offerId = crypto.randomUUID();
    const productId = crypto.randomUUID();
    const offerSnapshot = JSON.stringify({
      schemaVersion: 2,
      productVersion: 'a'.repeat(64),
      product: { id: productId, name: 'Fine Art Album' },
      attributes: [
        {
          id: crypto.randomUUID(),
          name: 'Format',
          options: [{ id: crypto.randomUUID(), name: 'Landscape 30×22', width: 30, height: 22, unit: 'cm' }],
        },
      ],
    });
    if (await db.schema.hasTable('event_album_products')) {
      const tsNow = new Date().toISOString();
      await db('album_product_catalogue').where({ id: 1 }).update({
        products: JSON.stringify([{ id: productId, name: 'Fine Art 30×60' }]),
        updated_at: tsNow,
      });
      await db('event_album_products').insert({
        id: offerId,
        event_id: eventId,
        product_id: productId,
        status: 'draft',
        selection: offerSnapshot,
        revision: 1,
        created_at: tsNow,
        updated_at: tsNow,
      });
    }

    // Non-owner photographer is rejected.
    const foreignRes = await request(adminApp)
      .get(`/api/admin/album-drafts/events/${eventId}`)
      .set('Authorization', `Bearer ${otherToken}`);
    expect(foreignRes.status).toBe(403);

    // Create draft linked to offer (if table exists).
    const hasOfferTable = await db.schema.hasTable('event_album_products');
    const createRes = await request(adminApp)
      .post(`/api/admin/album-drafts/events/${eventId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        title: 'Alice & Bob Album',
        linkedOfferId: hasOfferTable ? offerId : null,
        formatPreset: 'square',
      });
    expect(createRes.status).toBe(201);
    const draftId = createRes.body.draft.id;
    expect(createRes.body.eligiblePhotoCount).toBe(2000);

    // Enqueue generation (and verify deduplication on identical in-flight request).
    const gen1 = await request(adminApp)
      .post(`/api/admin/album-drafts/events/${eventId}/${draftId}/generate`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ targetPhotos: 80, photosPerSpread: 3, seedFromFavorites: true });
    expect(gen1.status).toBe(202);
    expect(gen1.body.deduplicated).toBe(false);
    const job1Id = gen1.body.job.id;

    const genDup = await request(adminApp)
      .post(`/api/admin/album-drafts/events/${eventId}/${draftId}/generate`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ targetPhotos: 80, photosPerSpread: 3, seedFromFavorites: true });
    expect(genDup.status).toBe(202);
    expect(genDup.body.deduplicated).toBe(true);
    expect(genDup.body.job.id).toBe(job1Id);

    // Simulate stale heartbeat crash recovery before running worker.
    await db('album_draft_jobs').where({ id: job1Id }).update({
      status: 'running',
      claim: 'crashed-claim',
      heartbeat: new Date(Date.now() - 10 * 60e3).toISOString(),
    });

    const worker = createWorker({ db });
    const t0 = Date.now();
    const didRun = await worker.runOne();
    const elapsedMs = Date.now() - t0;
    expect(didRun).toBe(true);
    expect(elapsedMs).toBeLessThan(2000);

    const jobAfter = await db('album_draft_jobs').where({ id: job1Id }).first();
    expect(jobAfter.status).toBe('completed');
    expect(jobAfter.active_dedup_key).toBeNull();

    // Linked #2222 offer must remain completely untouched.
    if (hasOfferTable) {
      const offerAfter = await db('event_album_products').where({ id: offerId }).first();
      expect(offerAfter.selection).toBe(offerSnapshot);
      expect(offerAfter.revision).toBe(1);
    }

    // Fetch draft & inspect Revision #1.
    const afterGen1 = await request(adminApp)
      .get(`/api/admin/album-drafts/events/${eventId}/${draftId}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(afterGen1.status).toBe(200);
    const rev1 = afterGen1.body.currentRevision;
    expect(rev1.revisionNumber).toBe(1);
    expect(rev1.sourceKind).toBe('generated');
    expect(rev1.generatorReport.selectedCount).toBe(80);
    expect(rev1.generatorReport.layout.placedPhotoCount).toBe(80);
    expect(rev1.generatorReport.sampling).toBe('capture_time');

    // Confirm linked #2222 v2 structured closed-landscape 30x22cm became open 60x22cm (2.73:1 landscape).
    if (hasOfferTable) {
      expect(rev1.formatSpec.shape).toBe('landscape');
      expect(rev1.formatSpec.widthCm).toBe(60);
      expect(rev1.formatSpec.heightCm).toBe(22);
      expect(rev1.formatSpec.spreadRatio).toBe(2.73);
    }

    // Invalid coverCrop returns 400 (never NaN -> 500).
    const badCrop = await request(adminApp)
      .post(`/api/admin/album-drafts/events/${eventId}/${draftId}/revisions`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ expectedRevisionNumber: 1, spreads: rev1.spreads, coverCrop: { focusX: 'bad', focusY: 0.5 } });
    expect(badCrop.status).toBe(400);

    // Confirm favorite photo #5 was pinned into selection.
    const placedIds = new Set(rev1.spreads.flatMap((sp) => sp.slots.map((s) => s.photoId)));
    expect(placedIds.has(Number(photos[5].id))).toBe(true);

    // Manual edit creates Revision #2 (idempotent on mutationId, optimistic conflict check).
    const editedSpreads = [...rev1.spreads].reverse();
    const mutationId = crypto.randomUUID();
    const staleEdit = await request(adminApp)
      .post(`/api/admin/album-drafts/events/${eventId}/${draftId}/revisions`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ expectedRevisionNumber: 0, mutationId, spreads: editedSpreads });
    expect(staleEdit.status).toBe(409);

    const editRes = await request(adminApp)
      .post(`/api/admin/album-drafts/events/${eventId}/${draftId}/revisions`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ expectedRevisionNumber: 1, mutationId, title: 'Edited Title', spreads: editedSpreads });
    expect(editRes.status).toBe(201);
    const rev2 = editRes.body.revision;
    expect(rev2.revisionNumber).toBe(2);
    expect(rev2.sourceKind).toBe('manual_edit');

    const replayRes = await request(adminApp)
      .post(`/api/admin/album-drafts/events/${eventId}/${draftId}/revisions`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ expectedRevisionNumber: 1, mutationId, title: 'Edited Title', spreads: editedSpreads });
    expect(replayRes.status).toBe(200);
    expect(replayRes.body.idempotentReplay).toBe(true);
    expect(replayRes.body.revision.id).toBe(rev2.id);

    // Cancel a queued job cleanly.
    const genCancel = await request(adminApp)
      .post(`/api/admin/album-drafts/events/${eventId}/${draftId}/generate`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ targetPhotos: 50, photosPerSpread: 2, formatSpec: FORMAT_PRESETS.portrait });
    const cancelRes = await request(adminApp)
      .post(`/api/admin/album-drafts/events/${eventId}/${draftId}/jobs/${genCancel.body.job.id}/cancel`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.body.job.status).toBe('cancelled');

    // Regeneration creates Revision #3 WITHOUT overwriting manual Revision #2.
    const gen2 = await request(adminApp)
      .post(`/api/admin/album-drafts/events/${eventId}/${draftId}/generate`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ targetPhotos: 50, photosPerSpread: 2, formatSpec: FORMAT_PRESETS.portrait });
    expect(gen2.status).toBe(202);
    await worker.runOne();
    const afterRegen = await request(adminApp)
      .get(`/api/admin/album-drafts/events/${eventId}/${draftId}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(afterRegen.body.currentRevision.revisionNumber).toBe(3);
    expect(afterRegen.body.revisions.map((r) => r.revisionNumber)).toEqual([3, 2, 1]);

    // Reflow Revision #2 to portrait creates Revision #4 cleanly.
    const reflowRes = await request(adminApp)
      .post(`/api/admin/album-drafts/events/${eventId}/${draftId}/revisions/${rev2.id}/reflow`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ targetFormatSpec: FORMAT_PRESETS.portrait });
    expect(reflowRes.status).toBe(201);
    expect(reflowRes.body.revision.sourceKind).toBe('reflow');

    // Unpublished draft is hidden from authenticated client.
    const clientToken = await signGalleryToken('client');
    const guestToken = await signGalleryToken('guest');
    const guestBlocked = await request(galleryApp)
      .get(`/api/gallery/${slug}/album-drafts`)
      .set('Authorization', `Bearer ${guestToken}`);
    expect(guestBlocked.status).toBe(403);

    const hiddenDraftRes = await request(galleryApp)
      .get(`/api/gallery/${slug}/album-drafts`)
      .set('Authorization', `Bearer ${clientToken}`);
    expect(hiddenDraftRes.status).toBe(200);
    expect(hiddenDraftRes.body.drafts).toEqual([]);

    // Explicitly publish Revision #2.
    const pubRes = await request(adminApp)
      .post(`/api/admin/album-drafts/events/${eventId}/${draftId}/revisions/${rev2.id}/publish`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(pubRes.status).toBe(200);
    expect(pubRes.body.draft.publishedRevisionId).toBe(rev2.id);

    // Client sees sanitized published draft (no filenames!).
    const clientList = await request(galleryApp)
      .get(`/api/gallery/${slug}/album-drafts`)
      .set('Authorization', `Bearer ${clientToken}`);
    expect(clientList.status).toBe(200);
    expect(clientList.body.drafts).toHaveLength(1);
    const cd = clientList.body.drafts[0];
    expect(cd.revisionId).toBe(rev2.id);
    expect(cd.spreads[0].slots[0].filename).toBeUndefined();

    // Unknown spreadId on client comment returns 400.
    const badComment = await request(galleryApp)
      .post(`/api/gallery/${slug}/album-drafts/${draftId}/comments`)
      .set('Authorization', `Bearer ${clientToken}`)
      .send({ revisionId: rev2.id, spreadId: 'sp-does-not-exist', body: 'Bad spread' });
    expect(badComment.status).toBe(400);

    // Client posts a spread comment & approves exact version.
    const commentRes = await request(galleryApp)
      .post(`/api/gallery/${slug}/album-drafts/${draftId}/comments`)
      .set('Authorization', `Bearer ${clientToken}`)
      .send({ revisionId: rev2.id, spreadId: cd.spreads[0].id, body: 'Love this opening!', authorName: 'Alice' });
    expect(commentRes.status).toBe(201);

    const badApprove = await request(galleryApp)
      .post(`/api/gallery/${slug}/album-drafts/${draftId}/approve`)
      .set('Authorization', `Bearer ${clientToken}`)
      .send({
        revisionId: rev2.id,
        designSha256: '0'.repeat(64),
        sourceManifestSha256: cd.sourceManifestSha256,
        name: 'Alice',
      });
    expect(badApprove.status).toBe(409);

    const approveRes = await request(galleryApp)
      .post(`/api/gallery/${slug}/album-drafts/${draftId}/approve`)
      .set('Authorization', `Bearer ${clientToken}`)
      .send({
        revisionId: rev2.id,
        designSha256: cd.designSha256,
        sourceManifestSha256: cd.sourceManifestSha256,
        name: 'Alice',
        notes: 'Ready to print',
      });
    expect(approveRes.status).toBe(201);
    expect(approveRes.body.approval.status).toBe('fresh');

    // Editing title on a new working revision MUST NOT alter the published/approved revision's title.
    const titleEdit = await request(adminApp)
      .post(`/api/admin/album-drafts/events/${eventId}/${draftId}/revisions`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ expectedRevisionNumber: 4, title: 'Mutated Working Title', spreads: rev2.spreads });
    expect(titleEdit.status).toBe(201);
    const afterTitleEditClient = await request(galleryApp)
      .get(`/api/gallery/${slug}/album-drafts`)
      .set('Authorization', `Bearer ${clientToken}`);
    expect(afterTitleEditClient.body.drafts[0].title).toBe('Edited Title');

    // Excluding the current cover photo causes regeneration to pick a new cover and reset coverCrop.
    const prevCoverId = rev2.coverPhotoId;
    await db('album_draft_revisions').where({ id: titleEdit.body.revision.id }).update({
      cover_photo_id: prevCoverId,
      cover_crop_json: JSON.stringify({ focusX: 0.9, focusY: 0.1 }),
    });
    const genExcl = await request(adminApp)
      .post(`/api/admin/album-drafts/events/${eventId}/${draftId}/generate`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ targetPhotos: 50, photosPerSpread: 2, excludedPhotoIds: [prevCoverId] });
    expect(genExcl.status).toBe(202);
    await worker.runOne();
    const afterExcl = await request(adminApp)
      .get(`/api/admin/album-drafts/events/${eventId}/${draftId}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(afterExcl.body.currentRevision.coverPhotoId).not.toBe(prevCoverId);
    expect(afterExcl.body.currentRevision.coverCrop).toEqual({ focusX: 0.5, focusY: 0.5 });

    // Hiding a placed photo immediately marks approval STALE while keeping approval history!
    const usedPhotoId = cd.spreads[0].slots[0].photoId;
    await db('photos').where({ id: usedPhotoId }).update({ visibility: 'hidden' });

    const staleClientList = await request(galleryApp)
      .get(`/api/gallery/${slug}/album-drafts`)
      .set('Authorization', `Bearer ${clientToken}`);
    expect(staleClientList.body.drafts[0].approvalStatus).toBe('stale');
    expect(staleClientList.body.drafts[0].fresh).toBe(false);

    // GDPR erasure scrubs actor_name, session_digest, and author_name.
    await db('album_draft_approvals').where({ draft_id: draftId }).update({ customer_account_id: customerId });
    await db('album_draft_comments').where({ draft_id: draftId }).update({ customer_account_id: customerId });
    await eraseCustomer(customerId, ownerId);
    const erasedApproval = await db('album_draft_approvals').where({ draft_id: draftId }).first();
    const erasedComment = await db('album_draft_comments').where({ draft_id: draftId }).first();
    expect(erasedApproval.actor_name).toBeNull();
    expect(erasedApproval.session_digest).toBeNull();
    expect(erasedComment.author_name).toBeNull();

    // Gallery deletion cleanup removes all album_draft_* rows even on SQLite.
    await db.transaction((trx) => deleteEventRows(trx, eventId, { history: { actor: ownerId, source: 'test' } }));
    expect(await db('album_drafts').where({ event_id: eventId })).toHaveLength(0);
    expect(await db('album_draft_revisions').where({ draft_id: draftId })).toHaveLength(0);
    expect(await db('album_draft_jobs').where({ event_id: eventId })).toHaveLength(0);
    expect(await db('album_draft_approvals').where({ draft_id: draftId })).toHaveLength(0);
    expect(await db('album_draft_comments').where({ draft_id: draftId })).toHaveLength(0);
  });
});
