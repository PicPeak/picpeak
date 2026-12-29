'use strict';

/**
 * Pure unit tests (no native DB required) for PR #2895 review fixes:
 * - exclude_pii stripping guest_name and note
 * - captureBaselineIfNeeded savepoint isolation on transaction failure
 * - hasActiveSelectionChangedWebhook 30s cache + invalidation
 */

jest.mock('../../src/database/db', () => ({ db: {} }));
jest.mock('../../src/utils/logger', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const webhookService = require('../../src/services/webhookService');
const marksDigestService = require('../../src/services/marksDigestService');

describe('PR #2895 review hardening (unit)', () => {
  beforeEach(() => {
    marksDigestService.clearSelectionChangedWebhookCache();
  });

  test('stripSensitiveFields strips guest_name and note alongside customer/share PII', () => {
    const out = webhookService.stripSensitiveFields({
      event: { id: 1, share_url: 'https://studio.example/g/abc', customer_email: 'a@b.c' },
      guest_name: 'Clara Guest',
      note: 'Please crop tighter',
      added_count: 3,
      submission: { kind: 'selection', guest_name: 'Clara Guest', note: 'Private note' },
    });
    expect(out.event.share_url).toBeNull();
    expect(out.event.customer_email).toBeNull();
    expect(out.guest_name).toBeNull();
    expect(out.note).toBeNull();
    expect(out.added_count).toBe(3);
    expect(out.submission.guest_name).toBeNull();
    expect(out.submission.note).toBeNull();
  });

  test('captureBaselineIfNeeded runs inside executor.savepoint and catches errors without aborting parent trx', async () => {
    let rolledBackSavepoint = false;
    const fakeTrx = jest.fn(() => {
      throw new Error('should not query parent trx directly when savepoint exists');
    });
    fakeTrx.savepoint = jest.fn(async (cb) => {
      const sp = jest.fn(() => ({
        where: () => ({
          first: async () => {
            throw new Error('simulated PG error inside savepoint');
          },
        }),
      }));
      try {
        return await cb(sp);
      } catch (err) {
        rolledBackSavepoint = true;
        throw err;
      }
    });

    const result = await marksDigestService.captureBaselineIfNeeded(
      1,
      { guestIdentifier: 'g-1' },
      'like',
      fakeTrx,
    );
    expect(fakeTrx.savepoint).toHaveBeenCalledTimes(1);
    expect(rolledBackSavepoint).toBe(true);
    expect(result).toBeNull();
  });

  test('hasActiveSelectionChangedWebhook caches lookups and invalidates via clearSelectionChangedWebhookCache', async () => {
    let rows = [{ events: JSON.stringify(['selection.changed']) }];
    const selectMock = jest.fn(async () => rows);
    const fakeExec = jest.fn(() => ({
      where: () => ({ select: selectMock }),
    }));

    expect(await marksDigestService.hasActiveSelectionChangedWebhook(fakeExec)).toBe(true);
    expect(await marksDigestService.hasActiveSelectionChangedWebhook(fakeExec)).toBe(true);
    expect(selectMock).toHaveBeenCalledTimes(1);

    rows = [];
    marksDigestService.clearSelectionChangedWebhookCache();
    expect(await marksDigestService.hasActiveSelectionChangedWebhook(fakeExec)).toBe(false);
    expect(selectMock).toHaveBeenCalledTimes(2);
  });
});
