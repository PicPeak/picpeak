'use strict';

const request = require('supertest');
const { bootCrmDb, seedMinimal, assignAdminRole, mintAdminToken, buildRouteApp } = require('../integration/helpers/crmDb');

jest.mock('../../src/utils/logger', () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

describe('webhook enhancements: templates, PII exclusion, URL enrichment & upload batch events', () => {
  let db; let cleanup; let adminId; let adminToken;
  let webhookService; let uploadWebhookNotifier; let webhooksApp;
  let eventId;

  beforeAll(async () => {
    ({ db, cleanup } = await bootCrmDb());
    ({ adminId } = await seedMinimal(db));
    await assignAdminRole(db, adminId, 'super_admin');
    require('../../src/middleware/permissions').clearPermissionCache();
    adminToken = mintAdminToken(adminId);

    webhookService = require('../../src/services/webhookService');
    uploadWebhookNotifier = require('../../src/services/uploadWebhookNotifier');
    webhooksApp = buildRouteApp('/api/admin/webhooks', require('../../src/routes/adminWebhooks'));

    const [ev] = await db('events').insert({
      slug: 'wh-enhancements-test',
      event_type: 'wedding',
      event_name: 'Smith "Big" Day\n2026',
      event_date: '2026-10-10',
      customer_name: 'Alice Smith',
      customer_email: 'alice@example.com',
      customer_phone: '+41791234567',
      host_email: 'alice@example.com',
      admin_email: 'studio@example.com',
      password_hash: 'x',
      share_link: '/gallery/wh-enhancements-test/secret-share-tok',
      share_token: 'secret-share-tok',
      expires_at: new Date(Date.now() + 86400000).toISOString(),
      is_active: 1,
      is_archived: 0,
      is_draft: 0,
      created_at: new Date().toISOString(),
    }).returning('id');
    eventId = typeof ev === 'object' ? ev.id : ev;
  }, 180000);

  afterAll(async () => {
    if (cleanup) await cleanup();
  });

  beforeEach(async () => {
    await db('webhook_deliveries').del();
    await db('webhooks').del();
    await db('upload_batch_notifications').del();
    await db('photos').where({ event_id: eventId }).del();
  });

  describe('renderTemplate JSON-safety', () => {
    test('automatically escapes quotes, newlines, backslashes, and control chars inside JSON strings', () => {
      const template = '{"chat_id":"123","text":"PicPeak (${type})\\nGallery: ${data.event.event_name}\\n${data.event.admin_url}","count":${data.count},"files":${data.files}}';
      const payload = {
        type: 'selection.submitted',
        data: {
          event: {
            event_name: 'Smith "Big" Day\nLine 2\\Slash\tTab',
            admin_url: 'https://studio.example/admin/events/1',
          },
          count: 3,
          files: ['a"1.jpg', 'b.jpg'],
        },
      };
      const rendered = webhookService.renderTemplate(template, payload);
      expect(rendered).toBeTruthy();
      const parsed = JSON.parse(rendered);
      expect(parsed).toEqual({
        chat_id: '123',
        text: 'PicPeak (selection.submitted)\nGallery: Smith "Big" Day\nLine 2\\Slash\tTab\nhttps://studio.example/admin/events/1',
        count: 3,
        files: ['a"1.jpg', 'b.jpg'],
      });
    });

    test('supports explicit ${json:dot.path} in both JSON and non-JSON templates', () => {
      const tpl = 'Title=${json:data.title} Items=${json:data.items}';
      const rendered = webhookService.renderTemplate(tpl, {
        data: { title: 'Hello "World"\nNext', items: [1, 2] },
      });
      expect(rendered).toBe('Title=Hello \\"World\\"\\nNext Items=[1,2]');

      const jsonTpl = '{"title": ${json:data.title}, "missing": ${json:data.none}}';
      const jsonRendered = webhookService.renderTemplate(jsonTpl, {
        data: { title: 'Hello "World"\nNext' },
      });
      expect(JSON.parse(jsonRendered)).toEqual({
        title: 'Hello "World"\nNext',
        missing: null,
      });
    });

    test('keeps plain-text templates using raw substitution', () => {
      const tpl = 'Gallery: ${data.event.event_name}';
      const rendered = webhookService.renderTemplate(tpl, {
        data: { event: { event_name: 'Smith "Big" Day' } },
      });
      expect(rendered).toBe('Gallery: Smith "Big" Day');
    });
  });

  describe('share_url / admin_url enrichment and exclude_pii', () => {
    test('enriches missing share_url and admin_url while stripping PII only for exclude_pii webhooks', async () => {
      await db('webhooks').insert([
        {
          name: 'full-hook',
          url: 'https://example.com/full',
          secret: 'whsec_1',
          secret_preview: '11111111',
          events: JSON.stringify(['photo.uploaded']),
          active: true,
          exclude_pii: false,
          created_by: adminId,
        },
        {
          name: 'nopii-hook',
          url: 'https://example.com/nopii',
          secret: 'whsec_2',
          secret_preview: '22222222',
          events: JSON.stringify(['photo.uploaded']),
          active: true,
          exclude_pii: true,
          created_by: adminId,
        },
      ]);

      const eventRow = await db('events').where({ id: eventId }).first();
      await webhookService.fire('photo.uploaded', {
        event: {
          ...webhookService.buildEventSubject(eventRow),
          share_link: eventRow.share_link,
        },
        guest_email: 'guest@example.com',
        photo: { id: 10, filename: 'p10.jpg' },
      });

      const fullHook = await db('webhooks').where({ name: 'full-hook' }).first();
      const nopiiHook = await db('webhooks').where({ name: 'nopii-hook' }).first();
      const fullDelivery = await db('webhook_deliveries').where({ webhook_id: fullHook.id }).first();
      const nopiiDelivery = await db('webhook_deliveries').where({ webhook_id: nopiiHook.id }).first();

      const fullPayload = JSON.parse(fullDelivery.payload);
      expect(fullPayload.data.event.admin_url).toMatch(new RegExp(`/admin/events/${eventId}$`));
      expect(fullPayload.data.event.share_url).toContain('secret-share-tok');
      expect(fullPayload.data.event.customer_email).toBe('alice@example.com');
      expect(fullPayload.data.guest_email).toBe('guest@example.com');

      const nopiiPayload = JSON.parse(nopiiDelivery.payload);
      expect(nopiiPayload.data.event.admin_url).toMatch(new RegExp(`/admin/events/${eventId}$`));
      expect(nopiiPayload.data.event.event_name).toBe('Smith "Big" Day\n2026');
      expect(nopiiPayload.data.photo.filename).toBe('p10.jpg');
      expect(nopiiPayload.data.event.customer_name).toBeNull();
      expect(nopiiPayload.data.event.customer_email).toBeNull();
      expect(nopiiPayload.data.event.customer_phone).toBeNull();
      expect(nopiiPayload.data.event.share_token).toBeNull();
      expect(nopiiPayload.data.event.share_url).toBeNull();
      expect(nopiiPayload.data.event.share_link).toBeNull();
      expect(nopiiPayload.data.guest_email).toBeNull();
    });

    test('adminWebhooks POST and PUT persist exclude_pii and preset', async () => {
      const created = await request(webhooksApp)
        .post('/api/admin/webhooks')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          name: 'Ntfy Hook',
          url: 'https://ntfy.sh/picpeak-test',
          events: ['upload.completed'],
          exclude_pii: true,
          preset: 'ntfy',
        });
      expect(created.status).toBe(201);
      expect(created.body.exclude_pii).toBe(true);
      expect(created.body.preset).toBe('ntfy');

      const updated = await request(webhooksApp)
        .put(`/api/admin/webhooks/${created.body.id}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          exclude_pii: false,
          preset: 'telegram',
        });
      expect(updated.status).toBe(200);
      expect(updated.body.exclude_pii).toBe(false);
      expect(updated.body.preset).toBe('telegram');

      for (const preset of ['whatsapp', 'slack', 'discord']) {
        const res = await request(webhooksApp)
          .put(`/api/admin/webhooks/${created.body.id}`)
          .set('Authorization', `Bearer ${adminToken}`)
          .send({ preset });
        expect(res.status).toBe(200);
        expect(res.body.preset).toBe(preset);
      }
    });

    test('replay strips PII when exclude_pii has since been enabled on the webhook', async () => {
      const [whRow] = await db('webhooks').insert({
        name: 'replay-pii-hook',
        url: 'https://example.com/replay',
        secret: 'whsec_replay',
        secret_preview: 'replay12',
        events: JSON.stringify(['event.published']),
        active: true,
        exclude_pii: true,
        created_by: adminId,
      }).returning('id');
      const webhookId = typeof whRow === 'object' ? whRow.id : whRow;

      const [delivRow] = await db('webhook_deliveries').insert({
        webhook_id: webhookId,
        event_type: 'event.published',
        payload: JSON.stringify({
          id: 'orig-1',
          type: 'event.published',
          data: {
            event: {
              id: eventId,
              event_name: 'Smith Gala',
              customer_email: 'alice@example.com',
              share_token: 'secret-tok',
              share_url: 'https://example.com/gallery/g/secret-tok',
              admin_url: `https://example.com/admin/events/${eventId}`,
            },
          },
        }),
        attempt_count: 1,
        status: 'failed',
        created_at: new Date().toISOString(),
      }).returning('id');
      const deliveryId = typeof delivRow === 'object' ? delivRow.id : delivRow;

      const replayRes = await request(webhooksApp)
        .post(`/api/admin/webhooks/${webhookId}/deliveries/${deliveryId}/replay`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(replayRes.status).toBe(202);

      const replayed = await db('webhook_deliveries').where({ id: replayRes.body.replay_id }).first();
      const replayedPayload = JSON.parse(replayed.payload);
      expect(replayedPayload.data.event.event_name).toBe('Smith Gala');
      expect(replayedPayload.data.event.admin_url).toBe(`https://example.com/admin/events/${eventId}`);
      expect(replayedPayload.data.event.customer_email).toBeNull();
      expect(replayedPayload.data.event.share_token).toBeNull();
      expect(replayedPayload.data.event.share_url).toBeNull();
    });
  });

  describe('upload.completed and upload.failed batch notifications', () => {
    test('fires upload.failed per failed photo and upload.completed once per upload_id batch when settled', async () => {
      await db('webhooks').insert({
        name: 'upload-hook',
        url: 'https://example.com/uploads',
        secret: 'whsec_up',
        secret_preview: 'up123456',
        events: JSON.stringify(['upload.completed', 'upload.failed']),
        active: true,
        created_by: adminId,
      });

      const uploadId = 'batch-123';
      const now = new Date().toISOString();
      const inserted = await db('photos').insert([
        { event_id: eventId, filename: 'u1.jpg', path: 'events/u/u1.jpg', type: 'individual', upload_id: uploadId, uploaded_by: 'guest', processing_status: 'pending', uploaded_at: now },
        { event_id: eventId, filename: 'u2.jpg', path: 'events/u/u2.jpg', type: 'individual', upload_id: uploadId, uploaded_by: 'guest', processing_status: 'pending', uploaded_at: now },
        { event_id: eventId, filename: 'u3.jpg', path: 'events/u/u3.jpg', type: 'individual', upload_id: uploadId, uploaded_by: 'guest', processing_status: 'pending', uploaded_at: now },
      ]).returning('id');
      const ids = inserted.map((r) => (typeof r === 'object' ? r.id : r));

      // First photo completes: 2 still pending -> no upload.completed yet.
      await db('photos').where({ id: ids[0] }).update({ processing_status: 'complete' });
      await uploadWebhookNotifier.notifyAsyncPhotoSettled(ids[0], { failed: false });
      expect(await db('webhook_deliveries').where({ event_type: 'upload.completed' })).toHaveLength(0);

      // Second photo fails: fires upload.failed, 1 still pending -> no upload.completed yet.
      await db('photos').where({ id: ids[1] }).update({ processing_status: 'failed', processing_error: 'Bad image' });
      await uploadWebhookNotifier.notifyAsyncPhotoSettled(ids[1], { failed: true, error: 'Bad image' });
      expect(await db('webhook_deliveries').where({ event_type: 'upload.failed' })).toHaveLength(1);
      expect(await db('webhook_deliveries').where({ event_type: 'upload.completed' })).toHaveLength(0);

      // Third photo completes: batch settled -> fires upload.completed ONCE.
      await db('photos').where({ id: ids[2] }).update({ processing_status: 'complete' });
      await Promise.all([
        uploadWebhookNotifier.notifyAsyncPhotoSettled(ids[2], { failed: false }),
        uploadWebhookNotifier.notifyAsyncPhotoSettled(ids[2], { failed: false }),
      ]);

      const completedDeliveries = await db('webhook_deliveries').where({ event_type: 'upload.completed' });
      expect(completedDeliveries).toHaveLength(1);
      const completedPayload = JSON.parse(completedDeliveries[0].payload);
      expect(completedPayload.data).toMatchObject({
        upload_id: uploadId,
        uploaded_by: 'guest',
        count: 2,
        failed_count: 1,
        total_count: 3,
      });
    });

    test('skips editor-origin duplicate photos (duplicate_of_photo_id set) and prunes old batch rows', async () => {
      await db('webhooks').insert({
        name: 'Editor Skip Test',
        url: 'https://example.com/editor-skip',
        secret: 'whsec_editorskip',
        secret_preview: 'ed123456',
        events: JSON.stringify(['upload.completed', 'upload.failed']),
        active: true,
        created_by: adminId,
      });

      const now = new Date().toISOString();
      const [orig] = await db('photos').insert({
        event_id: eventId,
        filename: 'orig.jpg',
        path: 'events/u/orig.jpg',
        type: 'individual',
        uploaded_by: 'admin',
        processing_status: 'complete',
        uploaded_at: now,
      }).returning('id');
      const origId = typeof orig === 'object' ? orig.id : orig;

      const [dup] = await db('photos').insert({
        event_id: eventId,
        filename: 'orig_edit.jpg',
        path: 'events/u/orig_edit.jpg',
        type: 'individual',
        upload_id: 'editor-dup-batch-1',
        uploaded_by: 'admin',
        processing_status: 'complete',
        duplicate_of_photo_id: origId,
        uploaded_at: now,
      }).returning('id');
      const dupId = typeof dup === 'object' ? dup.id : dup;

      await uploadWebhookNotifier.notifyAsyncPhotoSettled(dupId, { failed: false });
      expect(await db('webhook_deliveries').where({ event_type: 'upload.completed' })).toHaveLength(0);
      expect(await db('upload_batch_notifications').where({ upload_id: 'editor-dup-batch-1' })).toHaveLength(0);

      // TTL pruning removes old rows and keeps recent ones
      const oldIso = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString();
      await db('upload_batch_notifications').insert([
        { upload_id: 'batch-old-ttl', event_id: eventId, notified_at: oldIso },
        { upload_id: 'batch-fresh-ttl', event_id: eventId, notified_at: now },
      ]);
      const pruned = await uploadWebhookNotifier.pruneOldBatchNotifications(30);
      expect(pruned).toBeGreaterThanOrEqual(1);
      expect(await db('upload_batch_notifications').where({ upload_id: 'batch-old-ttl' })).toHaveLength(0);
      expect(await db('upload_batch_notifications').where({ upload_id: 'batch-fresh-ttl' })).toHaveLength(1);
    });
  });

  describe('exclude_pii covers guest_name and note', () => {
    test('stripSensitiveFields nulls guest_name and note on selection payloads', () => {
      const stripped = webhookService.stripSensitiveFields({
        guest_name: 'Anna Guest',
        note: 'Please retouch the background',
        added_count: 2,
        submission: { kind: 'selection', guest_name: 'Anna Guest', note: 'Private note' },
      });
      expect(stripped.guest_name).toBeNull();
      expect(stripped.note).toBeNull();
      expect(stripped.added_count).toBe(2);
      expect(stripped.submission.guest_name).toBeNull();
      expect(stripped.submission.note).toBeNull();
    });
  });
});
