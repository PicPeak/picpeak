/**
 * Drawn annotations on a photo comment (issue 1733), from the photographer's
 * side: the per-event switch and the admin feedback list.
 */

const request = require('supertest');
const express = require('express');

const { bootCrmDb, seedMinimal } = require('./helpers/crmDb');

const ANNOTATION = { v: 1, strokes: [{ t: 'arrow', c: 1, p: [[0.2, 0.2], [0.6, 0.7]] }] };

describe('drawn annotations — admin side (issue 1733)', () => {
  let db; let cleanup; let app; let feedbackService;
  let eventId; let photoId;

  beforeAll(async () => {
    jest.resetModules();
    jest.doMock('../../src/middleware/auth', () => ({
      adminAuth: (req, _res, next) => { req.admin = { id: 1, username: 'tester', roleName: 'super_admin' }; next(); },
    }));
    jest.doMock('../../src/middleware/permissions', () => ({
      requirePermission: () => (_req, _res, next) => next(),
    }));
    jest.doMock('../../src/middleware/ownership', () => ({
      requireEventOwnership: (_req, _res, next) => next(),
      canAccessEvent: () => true,
      scopeEventsQuery: (query) => query,
    }));

    ({ db, cleanup } = await bootCrmDb());
    await seedMinimal(db);
    feedbackService = require('../../src/services/feedbackService');

    const [ev] = await db('events').insert({
      slug: 'annotations-admin', event_type: 'wedding', event_name: 'Annotations Admin',
      event_date: '2026-08-01', host_email: 'h@example.com', admin_email: 'a@example.com',
      password_hash: 'x', share_link: '/gallery/annotations-admin/share',
      expires_at: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString(),
      is_active: 1, is_archived: 0, is_draft: 0, created_at: new Date().toISOString(),
    }).returning('id');
    eventId = typeof ev === 'object' ? ev.id : ev;
    const [p] = await db('photos').insert({
      event_id: eventId, filename: 'a.jpg', path: 'events/annotations-admin/a.jpg',
      type: 'individual', uploaded_at: new Date().toISOString(),
    }).returning('id');
    photoId = typeof p === 'object' ? p.id : p;

    app = express();
    app.use(express.json());
    app.use('/api/admin/feedback', require('../../src/routes/adminFeedback'));
  }, 180000);

  afterAll(async () => { if (cleanup) await cleanup(); });

  it('is off without a settings row and persists through the settings route', async () => {
    const before = await request(app).get(`/api/admin/feedback/events/${eventId}/feedback-settings`);
    expect(before.status).toBe(200);
    expect(Boolean(before.body.allow_annotations)).toBe(false);

    const bad = await request(app)
      .put(`/api/admin/feedback/events/${eventId}/feedback-settings`)
      .send({ allow_annotations: 'sometimes' });
    expect(bad.status).toBe(400);

    const saved = await request(app)
      .put(`/api/admin/feedback/events/${eventId}/feedback-settings`)
      .send({ feedback_enabled: true, allow_comments: true, allow_annotations: true });
    expect(saved.status).toBe(200);
    expect(Boolean(saved.body.allow_annotations)).toBe(true);
  });

  it('lists a comment with its parsed annotation, and null for a value that does not parse', async () => {
    await feedbackService.submitFeedback(photoId, eventId, {
      feedback_type: 'comment', comment_text: 'Look here', annotation: ANNOTATION, guest_name: 'Ann',
    }, 'guest-a');
    await feedbackService.submitFeedback(photoId, eventId, {
      feedback_type: 'comment', comment_text: 'Broken', guest_name: 'Bob',
    }, 'guest-b');
    await db('photo_feedback').where({ comment_text: 'Broken' }).update({ annotation: '<svg onload=alert(1)>' });
    // The service validates again: a caller cannot hand it a raw structure.
    await feedbackService.submitFeedback(photoId, eventId, {
      feedback_type: 'comment', comment_text: 'Sneaky', guest_name: 'Cy',
      annotation: { v: 1, strokes: [{ t: 'free', c: 'red', p: [[0, 0], [1, 1]] }] },
    }, 'guest-c');

    const res = await request(app).get(`/api/admin/feedback/events/${eventId}/feedback?type=comment`);
    expect(res.status).toBe(200);
    const byText = Object.fromEntries(res.body.feedback.map((f) => [f.comment_text, f.annotation]));
    expect(byText).toEqual({ 'Look here': ANNOTATION, Broken: null, Sneaky: null });
  });

  it('gives the photo editor a drawing in the original photo\'s frame, whatever edit is applied (issue 2619)', async () => {
    await db('photo_feedback').where({ photo_id: photoId }).delete();
    // Drawn on a picture turned a quarter, which has since been cropped as well.
    await db('photos').where({ id: photoId }).update({
      width: 600, height: 400, edit_rev: 2, edit_applied_rev: 2,
      edit_applied_params: JSON.stringify({ v: 1, rotate: 90, crop: { x: 0, y: 0, w: 0.5, h: 0.5 } }),
    });
    await db('photo_feedback').insert({
      photo_id: photoId, event_id: eventId, feedback_type: 'comment', comment_text: 'Turned', guest_name: 'Ann', guest_identifier: 'guest-a',
      annotation: JSON.stringify({ v: 1, strokes: [{ t: 'arrow', c: 0, p: [[0.8, 0.1], [0.5, 0.5]] }] }),
      annotation_geometry: JSON.stringify({ rotate: 90, flipH: false, flipV: false, straighten: 0, crop: null }),
      is_approved: true, is_hidden: false, created_at: new Date().toISOString(),
    });
    const base = `/api/admin/feedback/events/${eventId}/feedback?type=comment&photoId=${photoId}`;
    const original = await request(app).get(`${base}&annotations=original`);
    expect(original.body.feedback[0].annotation.strokes[0].p).toEqual([[0.1, 0.2], [0.5, 0.5]]);
    expect(original.body.feedback[0]).not.toHaveProperty('annotation_clipped');
    expect(original.body.feedback[0]).not.toHaveProperty('annotation_rev');
    // Without the parameter: placed on the applied edit, as the viewer shows
    // it, and named with that revision (the row's own, read with its edit).
    const shown = await request(app).get(base);
    expect(shown.body.feedback[0]).toHaveProperty('annotation_clipped');
    expect(shown.body.feedback[0]).toMatchObject({ annotation_rev: 2, edit_applied_rev: 2 });
  });
});
