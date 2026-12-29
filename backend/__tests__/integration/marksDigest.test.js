'use strict';

const request = require('supertest');
const express = require('express');
const cookieParser = require('cookie-parser');
const jwt = require('jsonwebtoken');

const { bootCrmDb, seedMinimal, assignAdminRole, mintAdminToken } = require('./helpers/crmDb');

jest.mock('../../src/utils/logger', () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

process.env.JWT_SECRET = process.env.JWT_SECRET || 'marks-digest-test-secret';

const SLUG = 'marks-digest-test';

describe('marks digest, selection filenames, guest lifecycle & event cleanup', () => {
  let db; let cleanup; let app; let adminId;
  let feedbackService; let marksDigestService; let marksDigestWorker; let guestRemoval; let adminEventHelpers;
  let eventId; let photoIds;

  const galleryToken = () => jwt.sign(
    { eventId, eventSlug: SLUG, type: 'gallery' },
    process.env.JWT_SECRET,
    { expiresIn: '1h', issuer: 'picpeak-auth' },
  );
  const guestToken = (guest) => jwt.sign(
    { eventId, guestId: guest.id, type: 'guest' },
    process.env.JWT_SECRET,
    { expiresIn: '1h', issuer: 'picpeak-auth' },
  );

  const asGuest = (guest, method, path) => request(app)[method](`/api/gallery/${SLUG}${path}`)
    .set('Authorization', `Bearer ${galleryToken()}`)
    .set('x-guest-token', guestToken(guest));

  beforeAll(async () => {
    ({ db, cleanup } = await bootCrmDb());
    ({ adminId } = await seedMinimal(db));
    await assignAdminRole(db, adminId);

    feedbackService = require('../../src/services/feedbackService');
    marksDigestService = require('../../src/services/marksDigestService');
    marksDigestWorker = require('../../src/services/marksDigestWorker');
    guestRemoval = require('../../src/services/guestRemoval');
    adminEventHelpers = require('../../src/routes/adminEvents/helpers');

    const [ev] = await db('events').insert({
      slug: SLUG,
      event_type: 'wedding',
      event_name: 'Marks Digest Gala',
      event_date: '2026-09-01',
      host_email: 'host@example.com',
      admin_email: 'studio@example.com',
      password_hash: 'x',
      share_link: `/gallery/${SLUG}/marks-share`,
      share_token: 'marks-share',
      expires_at: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString(),
      is_active: 1,
      is_archived: 0,
      is_draft: 0,
      created_at: new Date().toISOString(),
    }).returning('id');
    eventId = typeof ev === 'object' ? ev.id : ev;

    const inserted = await db('photos').insert([
      {
        event_id: eventId,
        filename: 'stored_1.jpg',
        original_filename: 'IMG_0001.jpg',
        source_filename: 'CAM_0001.CR3',
        path: 'events/marks/stored_1.jpg',
        type: 'individual',
        processing_status: 'complete',
        uploaded_at: new Date().toISOString(),
      },
      {
        event_id: eventId,
        filename: 'stored_2.jpg',
        original_filename: 'IMG_0002.jpg',
        source_filename: null,
        path: 'events/marks/stored_2.jpg',
        type: 'individual',
        processing_status: 'complete',
        uploaded_at: new Date().toISOString(),
      },
      {
        event_id: eventId,
        filename: 'stored_3.jpg',
        original_filename: null,
        source_filename: null,
        path: 'events/marks/stored_3.jpg',
        type: 'individual',
        processing_status: 'complete',
        uploaded_at: new Date().toISOString(),
      },
    ]).returning('id');
    photoIds = inserted.map((r) => (typeof r === 'object' ? r.id : r));

    await db('event_feedback_settings').insert({
      event_id: eventId,
      feedback_enabled: true,
      identity_mode: 'guest',
      allow_likes: true,
      allow_favorites: true,
      allow_color_labels: true,
      allow_selection_submit: true,
      notify_marks_changed: false,
      notify_marks_delay_seconds: 120,
    });

    app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use('/api/gallery', require('../../src/routes/galleryFeedback'));
    app.use('/api/gallery', require('../../src/routes/galleryGuests'));
    app.use('/api/admin/feedback', require('../../src/routes/adminFeedback'));
  }, 180000);

  afterAll(async () => {
    if (cleanup) await cleanup();
  });

  beforeEach(async () => {
    for (const table of [
      'guest_mark_snapshots',
      'selection_submissions',
      'photo_feedback',
      'feedback_rate_limits',
      'webhook_deliveries',
      'webhooks',
      'email_queue',
      'activity_logs',
      'gallery_guests',
    ]) {
      await db(table).del();
    }
    await db('event_feedback_settings').where({ event_id: eventId }).update({
      feedback_enabled: true,
      identity_mode: 'guest',
      allow_likes: true,
      allow_favorites: true,
      allow_color_labels: true,
      allow_selection_submit: true,
      notify_marks_changed: false,
      notify_marks_delay_seconds: 120,
    });
    marksDigestService.clearSelectionChangedWebhookCache();
  });

  test('marks_changed template exists in EN and DE without nested #if blocks', () => {
    const { GALLERY_DELIVERY_TEMPLATES } = require('../../src/services/galleryDeliveryTemplates');
    for (const key of ['marks_changed', 'selection_submitted']) {
      for (const lang of ['en', 'de']) {
        const { subject, body_html: html, body_text: text } = GALLERY_DELIVERY_TEMPLATES[key][lang];
        for (const part of [subject, html, text]) {
          expect(part).not.toMatch(/\{\{#if[^}]*\}\}(?:(?!\{\{\/if\}\})[\s\S])*\{\{#if/);
          const opens = part.match(/\{\{#if/g) || [];
          const closes = part.match(/\{\{\/if\}\}/g) || [];
          expect(opens.length).toBe(closes.length);
        }
      }
    }
  });

  test('seeds pre-existing marks on first touch, debounces multiple clicks, and sends digest with diff + Lightroom search', async () => {
    const [guest] = await db('gallery_guests').insert({
      event_id: eventId, name: 'Clara', identifier: 'guest-clara', email: 'clara@example.com', is_deleted: false,
    }).returning('*');

    // Guest already liked photo 0 before notify_marks_changed was enabled.
    await asGuest(guest, 'post', `/photos/${photoIds[0]}/feedback`).send({ feedback_type: 'like' });
    expect(await db('guest_mark_snapshots')).toHaveLength(0);

    // Enable marks-changed notifications and subscribe a selection.changed webhook.
    await db('event_feedback_settings').where({ event_id: eventId }).update({
      notify_marks_changed: true,
      notify_marks_delay_seconds: 120,
    });
    await db('webhooks').insert({
      name: 'digest-hook',
      url: 'https://example.com/hook',
      secret: 'whsec_test',
      secret_preview: 'test',
      events: JSON.stringify(['selection.changed']),
      active: true,
      created_by: adminId,
    });

    // Guest adds favorite on photo 1 and color label on photo 2.
    await asGuest(guest, 'post', `/photos/${photoIds[1]}/feedback`).send({ feedback_type: 'favorite' });
    await asGuest(guest, 'post', `/photos/${photoIds[2]}/feedback`).send({ feedback_type: 'color_label', color_label: 'green' });

    const snap = await db('guest_mark_snapshots').where({ event_id: eventId }).first();
    expect(snap).toBeTruthy();
    expect(JSON.parse(snap.marked_photo_ids)).toEqual([photoIds[0]]);

    // Not due yet immediately.
    expect(await marksDigestWorker.processDueSnapshots({ nowMs: Date.now() })).toBe(0);

    // Due after 120s.
    const futureMs = Date.parse(snap.last_changed_at) + 125_000;
    expect(await marksDigestWorker.processDueSnapshots({ nowMs: futureMs })).toBe(1);

    // Email queued with newly_marked_list (only photos 1 and 2) and currently_marked_list (all 3).
    const mail = await db('email_queue').where({ event_id: eventId, email_type: 'marks_changed' }).first();
    expect(mail).toBeTruthy();
    const emailData = JSON.parse(mail.email_data);
    expect(emailData.guest_name).toBe('Clara');
    expect(emailData.added_count).toBe('2');
    expect(emailData.removed_count).toBe('0');
    expect(emailData.current_count).toBe('3');
    expect(emailData.newly_marked_list).toBe('IMG_0002.jpg\nstored_3.jpg');
    expect(emailData.currently_marked_list).toBe('CAM_0001.CR3\nIMG_0002.jpg\nstored_3.jpg');
    expect(emailData.lightroom_search).toBe('CAM_0001, IMG_0002, stored_3');

    // Webhook fired with selection.changed.
    const delivery = await db('webhook_deliveries').where({ event_type: 'selection.changed' }).first();
    expect(delivery).toBeTruthy();
    const payload = JSON.parse(delivery.payload);
    expect(payload.data.added_filenames).toEqual(['IMG_0002.jpg', 'stored_3.jpg']);
    expect(payload.data.removed_filenames).toEqual([]);
    expect(payload.data.current_filenames).toEqual(['CAM_0001.CR3', 'IMG_0002.jpg', 'stored_3.jpg']);
    expect(payload.data.lightroom_search).toBe('CAM_0001, IMG_0002, stored_3');

    // Baseline is updated and last_changed_at is cleared; next run is a no-op.
    const updatedSnap = await db('guest_mark_snapshots').where({ id: snap.id }).first();
    expect(updatedSnap.last_changed_at).toBeNull();
    expect(JSON.parse(updatedSnap.marked_photo_ids)).toEqual([photoIds[0], photoIds[1], photoIds[2]].sort((a, b) => a - b));
    expect(await marksDigestWorker.processDueSnapshots({ nowMs: futureMs + 1000 })).toBe(0);
  });

  test('skips notification when guest toggles a mark on and off within the debounce window', async () => {
    const [guest] = await db('gallery_guests').insert({
      event_id: eventId, name: 'Bob', identifier: 'guest-bob', email: 'bob@example.com', is_deleted: false,
    }).returning('*');
    await db('event_feedback_settings').where({ event_id: eventId }).update({
      notify_marks_changed: true,
      notify_marks_delay_seconds: 60,
    });

    await asGuest(guest, 'post', `/photos/${photoIds[0]}/feedback`).send({ feedback_type: 'like' });
    await asGuest(guest, 'post', `/photos/${photoIds[0]}/feedback`).send({ feedback_type: 'like' });

    const snap = await db('guest_mark_snapshots').where({ event_id: eventId }).first();
    expect(snap).toBeTruthy();
    await marksDigestWorker.processDueSnapshots({ nowMs: Date.parse(snap.last_changed_at) + 65_000 });

    expect(await db('email_queue').where({ event_id: eventId, email_type: 'marks_changed' })).toHaveLength(0);
    const cleared = await db('guest_mark_snapshots').where({ id: snap.id }).first();
    expect(cleared.last_changed_at).toBeNull();
  });

  test('selection.submitted webhook and selection_submitted email include filenames and Lightroom search', async () => {
    const [guest] = await db('gallery_guests').insert({
      event_id: eventId, name: 'Mia', identifier: 'guest-mia', email: 'mia@example.com', is_deleted: false,
    }).returning('*');
    await db('webhooks').insert({
      name: 'sub-hook',
      url: 'https://example.com/hook',
      secret: 'whsec_test',
      secret_preview: 'test',
      events: JSON.stringify(['selection.submitted']),
      active: true,
      created_by: adminId,
    });

    await asGuest(guest, 'post', `/photos/${photoIds[0]}/feedback`).send({ feedback_type: 'like' });
    await asGuest(guest, 'post', `/photos/${photoIds[1]}/feedback`).send({ feedback_type: 'favorite' });
    const res = await asGuest(guest, 'post', '/selection/submit').send({ kind: 'selection', note: 'Ready' });
    expect(res.status).toBe(201);

    const delivery = await db('webhook_deliveries').where({ event_type: 'selection.submitted' }).first();
    const payload = JSON.parse(delivery.payload);
    expect(payload.data.submission.filenames).toEqual(['CAM_0001.CR3', 'IMG_0002.jpg']);
    expect(payload.data.submission.lightroom_search).toBe('CAM_0001, IMG_0002');

    const mail = await db('email_queue').where({ event_id: eventId, email_type: 'selection_submitted' }).first();
    const emailData = JSON.parse(mail.email_data);
    expect(emailData.filenames_list).toBe('CAM_0001.CR3\nIMG_0002.jpg');
    expect(emailData.lightroom_search).toBe('CAM_0001, IMG_0002');
  });

  test('anonymizes snapshots on guest removal and merges snapshots on guest merge', async () => {
    const [g1, g2] = await db('gallery_guests').insert([
      { event_id: eventId, name: 'Source', identifier: 'guest-src', email: 'src@example.com', is_deleted: false },
      { event_id: eventId, name: 'Target', identifier: 'guest-tgt', email: 'tgt@example.com', is_deleted: false },
    ]).returning('*');

    await db('event_feedback_settings').where({ event_id: eventId }).update({ notify_marks_changed: true });
    await asGuest(g1, 'post', `/photos/${photoIds[0]}/feedback`).send({ feedback_type: 'like' });
    await asGuest(g2, 'post', `/photos/${photoIds[1]}/feedback`).send({ feedback_type: 'like' });

    const mergeRes = await request(app)
      .post(`/api/admin/feedback/events/${eventId}/guests/${g2.id}/merge`)
      .set('Authorization', `Bearer ${mintAdminToken(adminId)}`);
    // Merge route lives on adminGuests; invoke feedbackService.mergeGuestFeedback directly to test service contract.
    expect(mergeRes.status).toBe(404);
    await feedbackService.mergeGuestFeedback(g2.id, [g1.id]);

    const mergedSnaps = await db('guest_mark_snapshots').where({ event_id: eventId });
    expect(mergedSnaps).toHaveLength(1);
    expect(mergedSnaps[0].guest_id).toBe(g2.id);
    expect(mergedSnaps[0].guest_name).toBe('Target');

    await guestRemoval.removeGuest(g2);
    const anonSnap = await db('guest_mark_snapshots').where({ event_id: eventId }).first();
    expect(anonSnap.guest_id).toBeNull();
    expect(anonSnap.guest_name).toBeNull();
    expect(anonSnap.last_changed_at).toBeNull();

    // Worker must not emit a bogus digest for the forgotten guest.
    expect(await marksDigestWorker.processDueSnapshots({ nowMs: Date.now() + 600_000 })).toBe(0);
    expect(await db('email_queue').where({ event_id: eventId, email_type: 'marks_changed' })).toHaveLength(0);
  });

  test('skips empty digest and prunes snapshot when only changed photo was trashed', async () => {
    const [guest] = await db('gallery_guests').insert({
      event_id: eventId, name: 'Nora', identifier: 'guest-nora', email: 'nora@example.com', is_deleted: false,
    }).returning('*');
    await db('event_feedback_settings').where({ event_id: eventId }).update({
      notify_marks_changed: true,
      notify_marks_delay_seconds: 60,
    });

    const pastIso = new Date(Date.now() - 120_000).toISOString();
    const [trashedPhoto] = await db('photos').insert({
      event_id: eventId,
      filename: 'trashed_temp.jpg',
      original_filename: 'TRASHED.jpg',
      path: 'events/marks/trashed_temp.jpg',
      type: 'individual',
      processing_status: 'complete',
      uploaded_at: pastIso,
      deleted_at: pastIso,
    }).returning('id');
    const trashedId = typeof trashedPhoto === 'object' ? trashedPhoto.id : trashedPhoto;

    await db('guest_mark_snapshots').insert({
      event_id: eventId,
      guest_id: guest.id,
      guest_identifier: `guest:${guest.id}`,
      guest_name: guest.name,
      marked_photo_ids: JSON.stringify([trashedId]),
      last_changed_at: pastIso,
      created_at: pastIso,
      updated_at: pastIso,
    });

    expect(await marksDigestWorker.processDueSnapshots({ nowMs: Date.now() })).toBe(0);
    expect(await db('email_queue').where({ event_id: eventId, email_type: 'marks_changed' })).toHaveLength(0);
    const pruned = await db('guest_mark_snapshots').where({ guest_id: guest.id }).first();
    expect(JSON.parse(pruned.marked_photo_ids)).toEqual([]);
    expect(pruned.last_changed_at).toBeNull();
  });

  test('deleteEventRows cleans up guest_mark_snapshots and upload_batch_notifications', async () => {
    const [tmpEv] = await db('events').insert({
      slug: 'cleanup-digest-event',
      event_type: 'wedding',
      event_name: 'Cleanup Test',
      event_date: '2026-09-02',
      host_email: 'h@example.com',
      admin_email: 'a@example.com',
      password_hash: 'x',
      share_link: '/gallery/cleanup-digest-event/tok',
      share_token: 'tok-cleanup',
      expires_at: new Date(Date.now() + 86400000).toISOString(),
      is_active: 1,
      is_archived: 0,
      is_draft: 0,
      created_at: new Date().toISOString(),
    }).returning('id');
    const tmpEventId = typeof tmpEv === 'object' ? tmpEv.id : tmpEv;
    const now = new Date().toISOString();

    await db('guest_mark_snapshots').insert({
      event_id: tmpEventId,
      guest_id: null,
      guest_identifier: 'anon-1',
      guest_name: null,
      marked_photo_ids: '[]',
      created_at: now,
      updated_at: now,
    });
    await db('upload_batch_notifications').insert({
      upload_id: 'batch-cleanup-1',
      event_id: tmpEventId,
      notified_at: now,
    });

    await db.transaction((trx) => adminEventHelpers.deleteEventRows(trx, tmpEventId, {
      notificationDismissals: true,
      history: { actor: adminId, source: 'event.delete' },
    }));

    expect(await db('guest_mark_snapshots').where({ event_id: tmpEventId })).toHaveLength(0);
    expect(await db('upload_batch_notifications').where({ event_id: tmpEventId })).toHaveLength(0);
  });

  test('two concurrent workers claiming the same due snapshot send only one digest', async () => {
    await db('event_feedback_settings')
      .where({ event_id: eventId })
      .update({ notify_marks_changed: true, notify_marks_delay_seconds: 60 });
    await db('photo_feedback').insert({
      photo_id: photoIds[0],
      event_id: eventId,
      feedback_type: 'like',
      guest_identifier: 'race-guest',
      is_hidden: false,
      created_at: new Date().toISOString(),
    });
    const pastIso = new Date(Date.now() - 5 * 60_000).toISOString();
    await db('guest_mark_snapshots').insert({
      event_id: eventId,
      guest_id: null,
      guest_identifier: 'race-guest',
      guest_name: 'Race Guest',
      marked_photo_ids: '[]',
      last_changed_at: pastIso,
      last_notified_at: null,
      claim_token: null,
      claimed_at: null,
      created_at: pastIso,
      updated_at: pastIso,
    });

    const [a, b] = await Promise.all([
      marksDigestWorker.processDueSnapshots(),
      marksDigestWorker.processDueSnapshots(),
    ]);
    expect(a + b).toBe(1);
    const queued = await db('email_queue').where({ event_id: eventId, email_type: 'marks_changed' });
    expect(queued).toHaveLength(1);
  });

  test('when queueEmail throws, last_notified_at is not set and the next tick retries cleanly', async () => {
    await db('event_feedback_settings')
      .where({ event_id: eventId })
      .update({ notify_marks_changed: true, notify_marks_delay_seconds: 60 });
    await db('photo_feedback').insert({
      photo_id: photoIds[0],
      event_id: eventId,
      feedback_type: 'like',
      guest_identifier: 'retry-guest',
      is_hidden: false,
      created_at: new Date().toISOString(),
    });
    const pastIso = new Date(Date.now() - 5 * 60_000).toISOString();
    await db('guest_mark_snapshots').insert({
      event_id: eventId,
      guest_id: null,
      guest_identifier: 'retry-guest',
      guest_name: 'Retry Guest',
      marked_photo_ids: '[]',
      last_changed_at: pastIso,
      last_notified_at: null,
      claim_token: null,
      claimed_at: null,
      created_at: pastIso,
      updated_at: pastIso,
    });

    const emailProcessor = require('../../src/services/emailProcessor');
    const spy = jest.spyOn(emailProcessor, 'queueEmail').mockRejectedValueOnce(new Error('SMTP queue down'));
    try {
      const firstRun = await marksDigestWorker.processDueSnapshots();
      expect(firstRun).toBe(0);

      const afterFail = await db('guest_mark_snapshots')
        .where({ event_id: eventId, guest_identifier: 'retry-guest' })
        .first();
      expect(afterFail.last_notified_at).toBeNull();
      expect(afterFail.last_changed_at).toBe(pastIso);
      expect(afterFail.claim_token).toBeNull();

      const secondRun = await marksDigestWorker.processDueSnapshots();
      expect(secondRun).toBe(1);

      const afterRetry = await db('guest_mark_snapshots')
        .where({ event_id: eventId, guest_identifier: 'retry-guest' })
        .first();
      expect(afterRetry.last_notified_at).toBeTruthy();
      expect(afterRetry.last_changed_at).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  test('captureBaselineIfNeeded wraps reads in a transaction savepoint and leaves the parent transaction healthy', async () => {
    await db('event_feedback_settings')
      .where({ event_id: eventId })
      .update({ notify_marks_changed: true });

    await db.transaction(async (trx) => {
      const savepointSpy = jest.spyOn(trx, 'savepoint');
      const result = await marksDigestService.captureBaselineIfNeeded(
        eventId,
        { guestIdentifier: 'sp-guest' },
        'like',
        trx,
      );
      expect(savepointSpy).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ tracked: true, needsSeed: true });
      // Subsequent query on the same parent trx still succeeds
      const check = await trx('events').where({ id: eventId }).first('id');
      expect(check.id).toBe(eventId);
    });
  });
});
