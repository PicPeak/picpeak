'use strict';

// Lightweight in-memory Knex-compatible store for unit testing licenceService
// without requiring native sqlite3 bindings.
const store = {
  events: [],
  photos: [],
  customer_accounts: [],
  quotes: [],
  licence_option_groups: [],
  licence_requests: [],
  image_licences: [],
  app_settings: [],
};
let seq = 1;

function resetStore() {
  for (const key of Object.keys(store)) store[key] = [];
  seq = 1;
}

function parseTableSpec(spec) {
  const m = String(spec).trim().match(/^(\w+)(?:\s+as\s+(\w+))?$/i);
  return { table: m ? m[1] : spec, alias: m && m[2] ? m[2] : (m ? m[1] : spec) };
}

function getField(row, col) {
  if (col in row) return row[col];
  const dot = String(col).indexOf('.');
  if (dot >= 0) {
    const bare = col.slice(dot + 1);
    if (bare in row) return row[bare];
  }
  return undefined;
}

function makeQuery(tableSpec) {
  const { table } = parseTableSpec(tableSpec);
  const filters = [];
  const orFilters = [];
  const joins = [];
  const orders = [];

  function evaluateGroup(fn) {
    const subAnd = [];
    const subOr = [];
    const sub = {
      where(a, b, c) {
        if (typeof a === 'function') {
          subAnd.push(evaluateGroup(a));
        } else if (typeof a === 'object' && a !== null) {
          for (const [k, v] of Object.entries(a)) subAnd.push((row) => getField(row, k) === v);
        } else if (arguments.length === 2) {
          subAnd.push((row) => getField(row, a) === b);
        } else if (arguments.length === 3) {
          subAnd.push((row) => getField(row, a) === c);
        }
        return sub;
      },
      orWhere(a, b) {
        if (typeof a === 'object' && a !== null) {
          subOr.push((row) => Object.entries(a).every(([k, v]) => getField(row, k) === v));
        } else if (arguments.length === 2) {
          subOr.push((row) => getField(row, a) === b);
        }
        return sub;
      },
      whereNull(col) {
        subAnd.push((row) => getField(row, col) == null);
        return sub;
      },
      orWhereNull(col) {
        subOr.push((row) => getField(row, col) == null);
        return sub;
      },
      whereNot(col, val) {
        subAnd.push((row) => getField(row, col) !== val);
        return sub;
      },
    };
    fn.call(sub, sub);
    return (row) => {
      const andOk = subAnd.length === 0 ? true : subAnd.every((f) => f(row));
      if (subOr.length === 0) return andOk;
      if (subAnd.length === 0) return subOr.some((f) => f(row));
      return andOk || subOr.some((f) => f(row));
    };
  }

  const q = {
    where(a, b, c) {
      if (typeof a === 'function') {
        filters.push(evaluateGroup(a));
      } else if (typeof a === 'object' && a !== null) {
        for (const [k, v] of Object.entries(a)) {
          filters.push((row) => getField(row, k) === v);
        }
      } else if (arguments.length === 2) {
        filters.push((row) => getField(row, a) === b);
      } else if (arguments.length === 3) {
        const op = String(b).toLowerCase();
        if (op === 'like') {
          const prefix = String(c).replace(/%$/, '');
          filters.push((row) => String(getField(row, a) || '').startsWith(prefix));
        } else {
          filters.push((row) => getField(row, a) === c);
        }
      }
      return q;
    },
    orWhere(a, b) {
      if (typeof a === 'object' && a !== null) {
        orFilters.push((row) => Object.entries(a).every(([k, v]) => getField(row, k) === v));
      } else if (arguments.length === 2) {
        orFilters.push((row) => getField(row, a) === b);
      }
      return q;
    },
    whereNot(col, val) {
      filters.push((row) => getField(row, col) !== val);
      return q;
    },
    whereIn(col, vals) {
      const list = Array.isArray(vals) ? vals : [];
      filters.push((row) => list.includes(getField(row, col)));
      return q;
    },
    whereNull(col) {
      filters.push((row) => getField(row, col) == null);
      return q;
    },
    orWhereNull(col) {
      orFilters.push((row) => getField(row, col) == null);
      return q;
    },
    andWhere(fn) {
      if (typeof fn === 'function') filters.push(evaluateGroup(fn));
      return q;
    },
    leftJoin(joinSpec, leftCol, rightCol) {
      joins.push({ ...parseTableSpec(joinSpec), leftCol, rightCol });
      return q;
    },
    select() {
      return q;
    },
    orderBy(col, dir = 'asc') {
      orders.push({ col, dir: String(dir).toLowerCase() });
      return q;
    },
    _rows() {
      let rows = (store[table] || []).map((r) => ({ ...r }));
      for (const j of joins) {
        const rightRows = store[j.table] || [];
        rows = rows.map((r) => {
          const match = rightRows.find((rr) => getField(r, j.leftCol) === getField(rr, j.rightCol));
          if (!match) return r;
          const extra = {};
          if (j.table === 'events') {
            extra.gallery_name = match.event_name;
            extra.gallery_slug = match.slug;
          }
          return { ...r, ...extra };
        });
      }
      rows = rows.filter((row) => {
        const primaryMatch = filters.every((fn) => fn(row));
        if (primaryMatch) return true;
        if (orFilters.length > 0) return orFilters.some((fn) => fn(row));
        return false;
      });
      if (orders.length > 0) {
        rows.sort((a, b) => {
          for (const o of orders) {
            const av = getField(a, o.col);
            const bv = getField(b, o.col);
            if (av === bv) continue;
            const cmp = av < bv ? -1 : 1;
            return o.dir === 'desc' ? -cmp : cmp;
          }
          return 0;
        });
      }
      return rows;
    },
    async first() {
      return q._rows()[0] || undefined;
    },
    insert(payload) {
      const items = Array.isArray(payload) ? payload : [payload];
      const insertedIds = [];
      for (const item of items) {
        const id = item.id || seq++;
        store[table].push({ ...item, id });
        insertedIds.push(id);
      }
      const p = Promise.resolve(insertedIds);
      p.returning = () => Promise.resolve(insertedIds.map((id) => ({ id })));
      return p;
    },
    async update(patch) {
      const matched = new Set(q._rows().map((r) => r.id));
      let count = 0;
      store[table] = store[table].map((row) => {
        if (!matched.has(row.id)) return row;
        count += 1;
        return { ...row, ...patch };
      });
      return count;
    },
    async del() {
      const matched = new Set(q._rows().map((r) => r.id));
      const before = store[table].length;
      store[table] = store[table].filter((row) => !matched.has(row.id));
      return before - store[table].length;
    },
    then(resolve, reject) {
      return Promise.resolve(q._rows()).then(resolve, reject);
    },
  };
  return q;
}

const mockDb = (tableSpec) => makeQuery(tableSpec);
mockDb.transaction = async (fn) => fn(mockDb);

jest.mock('../../src/database/db', () => ({
  db: mockDb,
  logActivity: jest.fn().mockResolvedValue(undefined),
}));

const licenceService = require('../../src/services/licenceService');

describe('licenceService (Issue #2349)', () => {
  beforeEach(() => {
    resetStore();
  });

  describe('pure helpers & example seed definitions', () => {
    test('EXAMPLE_OPTION_GROUPS has 5 example groups with target-market territory wording', () => {
      expect(licenceService.EXAMPLE_OPTION_GROUPS).toHaveLength(5);
      for (const group of licenceService.EXAMPLE_OPTION_GROUPS) {
        expect(group.label.toLowerCase()).toContain('example');
      }
      const territory = licenceService.EXAMPLE_OPTION_GROUPS.find((g) => g.slug === 'territory');
      expect(territory).toBeDefined();
      expect(territory.description.toLowerCase()).toContain('target market');
    });

    test('EXAMPLE_LEGAL_DISCLAIMER covers review-with-lawyer and copyright-only / no model releases', () => {
      const text = licenceService.EXAMPLE_LEGAL_DISCLAIMER.toLowerCase();
      expect(text).toContain('review with a lawyer');
      expect(text).toContain('copyright usage rights');
      expect(text).toContain('model release');
      expect(text).toContain('property release');
    });

    test('buildPlainSummary formats photo count and chosen options with no price', () => {
      const summary = licenceService.buildPlainSummary(
        [
          { groupLabel: 'Usage / Media', labels: ['Editorial / Press', 'Website & Organic Social Media'] },
          { groupLabel: 'Duration', labels: ['1 Year'] },
        ],
        3,
      );
      expect(summary).toContain('Images: 3 photos');
      expect(summary).toContain('Usage / Media: Editorial / Press, Website & Organic Social Media');
      expect(summary).toContain('Duration: 1 Year');
      expect(summary).not.toMatch(/€|\$|EUR|USD|CHF|price/i);
    });

    test('computeExpiryDate adds days accurately and returns null for perpetual/invalid inputs', () => {
      const start = new Date('2026-01-01T00:00:00.000Z');
      const exp = licenceService.computeExpiryDate(start, 365);
      expect(exp).toBeInstanceOf(Date);
      expect(exp.toISOString()).toBe('2027-01-01T00:00:00.000Z');

      expect(licenceService.computeExpiryDate(start, null)).toBeNull();
      expect(licenceService.computeExpiryDate(start, 0)).toBeNull();
      expect(licenceService.computeExpiryDate(start, -10)).toBeNull();
    });

    test('formatLicenceNumber zero-pads sequence to 4 digits', () => {
      expect(licenceService.formatLicenceNumber(2026, 7)).toBe('LIC-2026-0007');
      expect(licenceService.formatLicenceNumber(2026, 1234)).toBe('LIC-2026-1234');
    });
  });

  describe('createLicenceRequest validation', () => {
    test('rejects when gallery.allow_licence_requests is disabled', async () => {
      const gallery = { id: 10, event_name: 'Private Shoot', slug: 'private-shoot', allow_licence_requests: false };
      store.events.push(gallery);

      await expect(
        licenceService.createLicenceRequest({
          gallery,
          requester: { name: 'Jane', email: 'jane@example.com' },
          photoIds: [1],
          selectedOptions: [],
        }),
      ).rejects.toThrow(/not enabled/i);
    });

    test('validates live photos, required option groups, and snapshots labels', async () => {
      const gallery = { id: 11, event_name: 'Brand Campaign', slug: 'brand-campaign', allow_licence_requests: true };
      store.events.push(gallery);
      store.photos.push(
        { id: 101, event_id: 11, filename: 'IMG_0001.jpg', original_filename: 'IMG_0001.jpg', deleted_at: null },
        { id: 102, event_id: 11, filename: 'IMG_TRASH.jpg', original_filename: 'IMG_TRASH.jpg', deleted_at: '2026-01-01T00:00:00Z' },
      );

      // Trashed photo must be rejected
      await expect(
        licenceService.createLicenceRequest({
          gallery,
          requester: { name: 'Jane', email: 'jane@example.com' },
          photoIds: [102],
          selectedOptions: [
            { groupSlug: 'usage-media', optionKeys: ['editorial'] },
            { groupSlug: 'territory', optionKeys: ['worldwide'] },
            { groupSlug: 'duration', optionKeys: ['1-year'] },
          ],
        }),
      ).rejects.toThrow(/not available/i);

      // Missing required option group must be rejected
      await expect(
        licenceService.createLicenceRequest({
          gallery,
          requester: { name: 'Jane', email: 'jane@example.com' },
          photoIds: [101],
          selectedOptions: [{ groupSlug: 'usage-media', optionKeys: ['editorial'] }],
        }),
      ).rejects.toThrow(/please select an option/i);

      // Valid submission succeeds
      const reqRecord = await licenceService.createLicenceRequest({
        gallery,
        requester: { name: 'Jane Doe', company: 'Acme Ltd', email: 'jane@acme.example' },
        photoIds: [101],
        selectedOptions: [
          { groupSlug: 'usage-media', optionKeys: ['editorial', 'website-social'] },
          { groupSlug: 'territory', optionKeys: ['worldwide'] },
          { groupSlug: 'duration', optionKeys: ['1-year'] },
        ],
        note: 'For annual press release.',
      });

      expect(reqRecord.status).toBe('pending');
      expect(reqRecord.photoIds).toEqual([101]);
      expect(reqRecord.summaryText).toContain('Images: 1 photo');
      expect(reqRecord.summaryText).toContain('Editorial / Press');
      expect(reqRecord.customerNote).toBe('For annual press release.');
    });
  });

  describe('frozen immutability, renewals, and PDF confirmation', () => {
    test('editing or deleting option groups never alters an already-issued frozen licence', async () => {
      const gallery = { id: 12, event_name: 'Editorial Shoot', slug: 'editorial-shoot', allow_licence_requests: true };
      store.events.push(gallery);
      store.photos.push({ id: 201, event_id: 12, filename: 'HERO_01.jpg', original_filename: 'HERO_01.jpg', deleted_at: null });

      const reqRecord = await licenceService.createLicenceRequest({
        gallery,
        requester: { name: 'Alex', company: 'Media Co', email: 'alex@media.example' },
        photoIds: [201],
        selectedOptions: [
          { groupSlug: 'usage-media', optionKeys: ['editorial'] },
          { groupSlug: 'territory', optionKeys: ['regional-eu'] },
          { groupSlug: 'duration', optionKeys: ['1-year'] },
        ],
      });

      const issued = await licenceService.issueFrozenLicence({
        requestId: reqRecord.id,
        priceCents: 25000,
        currency: 'EUR',
      });

      expect(issued.licenceNumber).toMatch(/^LIC-\d{4}-\d{4}$/);
      expect(issued.photos).toHaveLength(1);
      expect(issued.photos[0].filename).toBe('HERO_01.jpg');
      expect(issued.scope.find((s) => s.groupSlug === 'territory').labels).toEqual([
        'Europe / Regional (target market)',
      ]);

      // Mutate and delete the underlying option group
      const groups = await licenceService.listOptionGroups();
      const territoryGroup = groups.find((g) => g.slug === 'territory');
      await licenceService.updateOptionGroup(territoryGroup.id, {
        label: 'Changed Territory Name',
        options: [{ key: 'mars', label: 'Mars Only' }],
      });
      await licenceService.deleteOptionGroup(territoryGroup.id);

      // Re-read issued licence — frozen snapshot MUST remain completely unchanged
      const reloaded = await licenceService.getLicenceById(issued.id);
      expect(reloaded.scope.find((s) => s.groupSlug === 'territory').labels).toEqual([
        'Europe / Regional (target market)',
      ]);
      expect(reloaded.licenceNumber).toBe(issued.licenceNumber);
      expect(reloaded.priceCents).toBe(25000);
    });

    test('renewLicence creates a NEW record linked via renewedFromId and leaves the original untouched', async () => {
      const gallery = { id: 13, event_name: 'Product Shoot', slug: 'product-shoot', allow_licence_requests: true };
      store.events.push(gallery);
      store.photos.push({ id: 301, event_id: 13, filename: 'PROD_01.jpg', original_filename: 'PROD_01.jpg', deleted_at: null });

      const original = await licenceService.issueFrozenLicence({
        galleryId: 13,
        licensee: { name: 'Sam', company: 'Shop Inc', email: 'sam@shop.example' },
        photos: [301],
        scope: [{ groupSlug: 'duration', groupLabel: 'Duration', labels: ['1 Year'], options: [{ key: '1-year', label: '1 Year', durationDays: 365 }] }],
        priceCents: 15000,
        currency: 'EUR',
        startsAt: '2025-01-01T00:00:00.000Z',
        expiresAt: '2026-01-01T00:00:00.000Z',
      });

      const renewed = await licenceService.renewLicence(original.id, {
        priceCents: 18000,
        durationDays: 365,
      });

      expect(renewed.id).not.toBe(original.id);
      expect(renewed.licenceNumber).not.toBe(original.licenceNumber);
      expect(renewed.renewedFromId).toBe(original.id);
      expect(renewed.priceCents).toBe(18000);
      expect(renewed.photos).toEqual(original.photos);

      // Original record must remain untouched
      const reloadedOriginal = await licenceService.getLicenceById(original.id);
      expect(reloadedOriginal.priceCents).toBe(15000);
      expect(reloadedOriginal.renewedFromId).toBeNull();
      expect(new Date(reloadedOriginal.expiresAt).toISOString()).toBe('2026-01-01T00:00:00.000Z');
    });

    test('renderLicenceConfirmationPdf returns a valid %PDF- Buffer', async () => {
      const pdfBuffer = await licenceService.renderLicenceConfirmationPdf(
        {
          id: 1,
          licenceNumber: 'LIC-2026-0001',
          status: 'active',
          galleryName: 'Summer Campaign',
          licenseeName: 'Jane Doe',
          licenseeCompany: 'Acme Corp',
          licenseeEmail: 'jane@acme.example',
          startsAt: '2026-01-01T00:00:00.000Z',
          expiresAt: '2027-01-01T00:00:00.000Z',
          priceCents: 50000,
          currency: 'EUR',
          scope: [
            { groupLabel: 'Usage / Media', labels: ['Website & Organic Social Media'] },
            { groupLabel: 'Territory / Target Market', labels: ['Worldwide (target market)'] },
          ],
          photos: [{ id: 101, filename: 'IMG_101.jpg', originalFilename: 'IMG_101.jpg' }],
          licenceText: licenceService.EXAMPLE_LEGAL_DISCLAIMER,
          issuedAt: '2026-01-01T00:00:00.000Z',
        },
        { studioName: 'PicPeak Test Studio' },
      );

      expect(Buffer.isBuffer(pdfBuffer)).toBe(true);
      expect(pdfBuffer.length).toBeGreaterThan(500);
      expect(pdfBuffer.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    });

    test('rejects hidden photos for guest viewers', async () => {
      await licenceService.ensureExampleOptionGroups();
      const gallery = { id: 14, event_name: 'Private Shoot', slug: 'private-shoot', allow_licence_requests: true };
      store.events.push(gallery);
      store.photos.push({
        id: 401,
        event_id: 14,
        filename: 'SECRET_01.jpg',
        original_filename: 'SECRET_01.jpg',
        visibility: 'hidden',
        deleted_at: null,
      });

      await expect(
        licenceService.createLicenceRequest({
          gallery,
          viewer: { accessLevel: 'guest', fullView: false },
          requester: { name: 'Guest', email: 'guest@example.com' },
          photoIds: [401],
          selectedOptions: [
            { groupSlug: 'usage-media', optionKeys: ['editorial'] },
            { groupSlug: 'territory', optionKeys: ['worldwide'] },
            { groupSlug: 'duration', optionKeys: ['1-year'] },
          ],
        }),
      ).rejects.toThrow(/not available/i);
    });

    test('rejects duplicate manual licence issuance for the same request', async () => {
      await licenceService.ensureExampleOptionGroups();
      const gallery = { id: 15, event_name: 'Dup Test', slug: 'dup-test', allow_licence_requests: true };
      store.events.push(gallery);
      store.photos.push({ id: 501, event_id: 15, filename: 'DUP_01.jpg', original_filename: 'DUP_01.jpg', deleted_at: null });

      const req = await licenceService.createLicenceRequest({
        gallery,
        requester: { name: 'Alex', email: 'alex@example.com' },
        photoIds: [501],
        selectedOptions: [
          { groupSlug: 'usage-media', optionKeys: ['editorial'] },
          { groupSlug: 'territory', optionKeys: ['worldwide'] },
          { groupSlug: 'duration', optionKeys: ['1-year'] },
        ],
      });

      await licenceService.issueFrozenLicence({ requestId: req.id, priceCents: 10000, currency: 'EUR' });
      await expect(
        licenceService.issueFrozenLicence({ requestId: req.id, priceCents: 10000, currency: 'EUR' }),
      ).rejects.toThrow(/already been issued/i);
    });

    test('revokeLicenceForDeclinedQuote revokes issued licence and marks request declined', async () => {
      await licenceService.ensureExampleOptionGroups();
      const gallery = { id: 16, event_name: 'Revoke Test', slug: 'revoke-test', allow_licence_requests: true };
      store.events.push(gallery);
      store.photos.push({ id: 601, event_id: 16, filename: 'REV_01.jpg', original_filename: 'REV_01.jpg', deleted_at: null });

      const req = await licenceService.createLicenceRequest({
        gallery,
        requester: { name: 'Taylor', email: 'taylor@example.com' },
        photoIds: [601],
        selectedOptions: [
          { groupSlug: 'usage-media', optionKeys: ['editorial'] },
          { groupSlug: 'territory', optionKeys: ['worldwide'] },
          { groupSlug: 'duration', optionKeys: ['1-year'] },
        ],
      });

      // Link request to a quote and freeze
      store.licence_requests.find((r) => r.id === req.id).quote_id = 999;
      store.quotes.push({ id: 999, total_amount_minor: 25000, currency: 'EUR' });

      const frozen = await licenceService.freezeLicenceForAcceptedQuote(999);
      expect(frozen.status).toBe('active');
      expect(frozen.expiresAt).not.toBeNull();

      const res = await licenceService.revokeLicenceForDeclinedQuote(999);
      expect(res.revokedCount).toBe(1);

      const reloaded = await licenceService.getLicenceById(frozen.id);
      expect(reloaded.status).toBe('revoked');
      const reloadedReq = await licenceService.getLicenceRequestById(req.id);
      expect(reloadedReq.status).toBe('declined');
    });

    test('deleting all option groups does not re-seed examples on the next list call', async () => {
      const initial = await licenceService.listOptionGroups();
      expect(initial.length).toBe(5);
      for (const group of initial) {
        await licenceService.deleteOptionGroup(group.id);
      }
      const afterDelete = await licenceService.listOptionGroups();
      expect(afterDelete).toEqual([]);
    });

    test('shapeCustomerLicenceRequest omits internal adminNotes', () => {
      const shaped = licenceService.shapeCustomerLicenceRequest({
        id: 1,
        gallery_id: 10,
        status: 'quoted',
        admin_notes: 'Confidential margin note\n[quoted_terms_b64:e30=]',
        photo_ids_json: '[1]',
        selected_options_json: '[]',
      });
      expect(shaped).not.toHaveProperty('adminNotes');
      expect(shaped.status).toBe('quoted');
    });
  });

  describe('route-level feature flags, scoping & privacy', () => {
    test('admin and gallery licence routes return 403 when licences feature flag is off', async () => {
      const request = require('supertest');
      let adminApp;
      let galleryApp;

      jest.isolateModules(() => {
        jest.doMock('../../src/middleware/auth', () => ({
          adminAuth: (req, _res, next) => {
            req.admin = { id: 1, is_super_admin: true, permissions: ['events.view', 'quotes.manage'] };
            next();
          },
        }));
        jest.doMock('../../src/middleware/permissions', () => ({
          requirePermission: () => (_req, _res, next) => next(),
        }));
        jest.doMock('../../src/middleware/requireFeatureFlag', () => ({
          requireFeatureFlag: (flag) => (_req, res) => res.status(403).json({ error: `${flag} disabled`, code: 'FEATURE_DISABLED' }),
          isFeatureEnabled: jest.fn(async () => false),
        }));
        jest.doMock('../../src/middleware/gallery', () => ({
          verifyGalleryAccess: (req, _res, next) => {
            req.event = { id: 10, slug: 'test', allow_licence_requests: true };
            next();
          },
          denySlideshowToken: (_req, _res, next) => next(),
        }));

        const express = require('express');
        adminApp = express();
        adminApp.use(express.json());
        adminApp.use('/api/admin/licences', require('../../src/routes/adminLicences'));

        galleryApp = express();
        galleryApp.use(express.json());
        galleryApp.use('/api/gallery', require('../../src/routes/gallery/licences'));
      });

      const adminRes = await request(adminApp).get('/api/admin/licences');
      expect(adminRes.status).toBe(403);
      expect(adminRes.body.code).toBe('FEATURE_DISABLED');

      const galleryRes = await request(galleryApp).get('/api/gallery/test/licence-options');
      expect(galleryRes.status).toBe(403);
      expect(galleryRes.body.code).toBe('FEATURE_DISABLED');
    });

    test('admin POST /requests/:id/quote requires quotes.manage permission and quotes feature flag', async () => {
      const request = require('supertest');

      function buildAdminApp({ perms, quotesEnabled }) {
        let app;
        jest.isolateModules(() => {
          jest.doMock('../../src/middleware/auth', () => ({
            adminAuth: (req, _res, next) => {
              req.admin = { id: 1, permissions: perms };
              next();
            },
          }));
          jest.doMock('../../src/middleware/permissions', () => ({
            requirePermission: (required) => (_req, res, next) => {
              const list = Array.isArray(required) ? required : [required];
              if (list.some((p) => perms.includes(p))) return next();
              return res.status(403).json({ error: 'Forbidden', code: 'FORBIDDEN' });
            },
          }));
          jest.doMock('../../src/middleware/requireFeatureFlag', () => ({
            requireFeatureFlag: () => (_req, _res, next) => next(),
            isFeatureEnabled: jest.fn(async (flag) => (flag === 'quotes' ? quotesEnabled : true)),
          }));
          jest.doMock('../../src/services/licenceService', () => ({
            createQuoteForRequest: jest.fn(async () => ({ request: { id: 1, status: 'quoted' }, quoteId: 77, quoteCreated: true })),
          }));

          const express = require('express');
          app = express();
          app.use(express.json());
          app.use('/api/admin/licences', require('../../src/routes/adminLicences'));
        });
        return app;
      }

      // Missing quotes.manage -> 403
      const noPermRes = await request(buildAdminApp({ perms: ['events.edit'], quotesEnabled: true }))
        .post('/api/admin/licences/requests/1/quote')
        .send({ priceCents: 15000, currency: 'EUR' });
      expect(noPermRes.status).toBe(403);

      // Has quotes.manage but quotes flag is OFF -> 403 FEATURE_DISABLED
      const flagOffRes = await request(buildAdminApp({ perms: ['quotes.manage'], quotesEnabled: false }))
        .post('/api/admin/licences/requests/1/quote')
        .send({ priceCents: 15000, currency: 'EUR' });
      expect(flagOffRes.status).toBe(403);
      expect(flagOffRes.body.code).toBe('FEATURE_DISABLED');

      // Both present -> 200
      const okRes = await request(buildAdminApp({ perms: ['quotes.manage'], quotesEnabled: true }))
        .post('/api/admin/licences/requests/1/quote')
        .send({ priceCents: 15000, currency: 'EUR' });
      expect(okRes.status).toBe(200);
      expect(okRes.body.quoteId).toBe(77);
    });

    test('customer portal GET /api/customer/licences omits adminNotes and GET /:id/pdf returns 404 for wrong owner', async () => {
      const request = require('supertest');
      store.licence_requests.push({
        id: 50,
        gallery_id: 10,
        customer_account_id: 42,
        requester_name: 'Alice',
        requester_email: 'alice@example.com',
        photo_ids_json: '[1]',
        selected_options_json: '[]',
        summary_text: 'Editorial',
        status: 'quoted',
        admin_notes: 'SECRET INTERNAL MARGIN NOTE',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      store.image_licences.push({
        id: 60,
        licence_number: 'LIC-2026-0060',
        gallery_id: 10,
        customer_account_id: 42,
        photo_snapshot_json: '[]',
        scope_snapshot_json: '[]',
        licence_text: 'Terms',
        price_cents: 10000,
        currency: 'EUR',
        status: 'active',
        issued_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });

      function buildCustomerApp(customerId) {
        let app;
        jest.isolateModules(() => {
          jest.dontMock('../../src/services/licenceService');
          jest.doMock('../../src/middleware/customerAuth', () => ({
            customerAuth: (req, _res, next) => {
              req.customer = { id: customerId, rights: { galleries: 'view' } };
              next();
            },
            optionalCustomerAccountId: jest.fn(async () => customerId),
          }));
          jest.doMock('../../src/services/customerAccountsService', () => ({
            getEffectiveFeaturesForSession: jest.fn(async () => ({ licences: true })),
          }));

          const express = require('express');
          app = express();
          app.use(express.json());
          app.use('/api/customer', require('../../src/routes/customer'));
        });
        return app;
      }

      const listRes = await request(buildCustomerApp(42)).get('/api/customer/licences');
      expect(listRes.status).toBe(200);
      expect(listRes.body.requests).toHaveLength(1);
      expect(listRes.body.requests[0]).not.toHaveProperty('adminNotes');
      expect(JSON.stringify(listRes.body)).not.toContain('SECRET INTERNAL MARGIN NOTE');

      const wrongOwnerPdf = await request(buildCustomerApp(99)).get('/api/customer/licences/60/pdf');
      expect(wrongOwnerPdf.status).toBe(404);
    });
  });
});
