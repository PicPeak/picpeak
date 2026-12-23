'use strict';

const jwt = require('jsonwebtoken');
const request = require('supertest');
const express = require('express');
const {
  idOf,
  seedEvent,
  bearerHeader,
  signGalleryToken,
  signGuestToken,
  buildApp,
} = require('./testFixtures');

describe('shared testFixtures helpers', () => {
  it('idOf handles object rows, scalar arrays, and bare numbers, and throws on invalid input', () => {
    expect(idOf([{ id: '12' }])).toBe(12);
    expect(idOf([7])).toBe(7);
    expect(idOf(9)).toBe(9);
    for (const bad of [null, undefined, '', [], [{}], [{ id: null }], ['abc']]) {
      expect(() => idOf(bad)).toThrow(/Could not extract/);
    }
  });

  it('seedEvent inserts with defaults and allows overrides', async () => {
    const insert = jest.fn(() => ({ returning: jest.fn(async () => [{ id: 5 }]) }));
    const db = jest.fn(() => ({ insert }));

    const id = await seedEvent(db, { slug: 'custom-slug', event_name: 'Custom' });
    expect(id).toBe(5);
    expect(db).toHaveBeenCalledWith('events');
    expect(insert).toHaveBeenCalledWith(expect.objectContaining({
      slug: 'custom-slug',
      event_name: 'Custom',
      share_link: '/gallery/custom-slug/share',
      share_token: 'custom-slug-share',
      is_active: true,
      is_archived: false,
      is_draft: false,
    }));
  });

  it('bearerHeader and JWT helpers match picpeak-auth claims', () => {
    const secret = 'test-fixtures-secret';
    expect(bearerHeader('tok')).toEqual({ Authorization: 'Bearer tok' });

    const gToken = signGalleryToken(3, 'demo', { role: 'viewer' }, { secret });
    expect(jwt.verify(gToken, secret, { issuer: 'picpeak-auth' })).toMatchObject({
      eventId: 3,
      eventSlug: 'demo',
      type: 'gallery',
      role: 'viewer',
    });

    const guestTok = signGuestToken(11, 3, {}, { secret });
    expect(jwt.verify(guestTok, secret, { issuer: 'picpeak-auth' })).toMatchObject({
      guestId: 11,
      eventId: 3,
      type: 'guest',
    });
  });

  it('buildApp mounts a router with json/cookie middleware and AppError handling', async () => {
    const router = express.Router();
    router.get('/ok', (_req, res) => res.json({ ok: true }));
    router.get('/fail', (_req, _res, next) => {
      const err = new Error('not found');
      err.statusCode = 404;
      err.code = 'MISSING';
      next(err);
    });
    const app = buildApp('/api/test', router);

    const ok = await request(app).get('/api/test/ok');
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ ok: true });

    const fail = await request(app).get('/api/test/fail');
    expect(fail.status).toBe(404);
    expect(fail.body).toEqual({ error: 'not found', code: 'MISSING' });
  });
});
