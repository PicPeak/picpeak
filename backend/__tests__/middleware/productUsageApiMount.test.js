'use strict';

const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');

jest.mock('../../src/services/productUsageService', () => ({
  markUsed: jest.fn(async () => {}),
}));

const productUsageService = require('../../src/services/productUsageService');
const { productUsageApi } = require('../../src/middleware/productUsage');

function makeRouter(routePath) {
  const router = express.Router();
  router.get(routePath, (req, res) => {
    // Match production order: apiTokenAuth populates req.admin / req.apiToken
    // inside the v1 router after productUsageApi registers its finish listener.
    req.admin = { id: 1 };
    req.apiToken = { id: 9 };
    res.json({ ok: true });
  });
  return router;
}

describe('productUsageApi /api/v1 mount', () => {
  beforeEach(() => {
    productUsageService.markUsed.mockClear();
  });

  it('records api_integration once for both /api/v1/events and /api/v1/transfers when mounted once', async () => {
    const app = express();
    app.use('/api/v1', productUsageApi);
    app.use('/api/v1', makeRouter('/events'));
    app.use('/api/v1', makeRouter('/transfers'));

    await request(app).get('/api/v1/events').expect(200);
    expect(productUsageService.markUsed).toHaveBeenCalledTimes(1);
    expect(productUsageService.markUsed).toHaveBeenCalledWith(['api_integration'], { legacyFeatures: [] });

    productUsageService.markUsed.mockClear();

    await request(app).get('/api/v1/transfers').expect(200);
    expect(productUsageService.markUsed).toHaveBeenCalledTimes(1);
    expect(productUsageService.markUsed).toHaveBeenCalledWith(['api_integration'], { legacyFeatures: [] });
  });

  it('mounts productUsageApi exactly once before v1/events and v1/transfers in server.js', () => {
    const serverSrc = fs.readFileSync(path.join(__dirname, '../../server.js'), 'utf8');
    const mountMatches = serverSrc.match(/app\.use\(\s*'\/api\/v1'[^\n]*?productUsageApi/g) || [];
    expect(mountMatches).toHaveLength(1);

    const middlewareIdx = serverSrc.indexOf('app.use(\'/api/v1\', require(\'./src/middleware/productUsage\').productUsageApi);');
    const eventsIdx = serverSrc.indexOf('app.use(\'/api/v1\', require(\'./src/routes/v1/events\'));');
    const transfersIdx = serverSrc.indexOf('app.use(\'/api/v1\', require(\'./src/routes/v1/transfers\'));');
    expect(middlewareIdx).toBeGreaterThan(-1);
    expect(eventsIdx).toBeGreaterThan(middlewareIdx);
    expect(transfersIdx).toBeGreaterThan(middlewareIdx);
  });
});
