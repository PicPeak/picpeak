// Set the test environment at module scope so it lands before any test file
// requires knexfile (which calls dotenv.config() at load). A local .env with
// DATABASE_CLIENT=pg would otherwise point the suite at the developer's real
// Postgres — dotenv does not override vars already set here (fork survey A5).
// Only a default: an explicit `DATABASE_CLIENT=pg npx jest …` from the shell
// is how engine-sensitive changes are checked on Postgres, and must win.
process.env.NODE_ENV = 'test';
if (!process.env.DATABASE_CLIENT) process.env.DATABASE_CLIENT = 'sqlite3';
require('./src/database/crmAccess').enterTrustedCrmFixtureContext();
// A suite may reset the module registry in beforeAll; its fixture writes
// must use the reloaded policy instance too. Real auth replaces this scope.
beforeEach(() => require('./src/database/crmAccess').enterTrustedCrmFixtureContext());
// Fixture-only signing material; never create a trust anchor in a checkout
// or inherit a developer's production key file during ordinary Jest runs.
if (!process.env.BACKUP_MANIFEST_KEY) process.env.BACKUP_MANIFEST_KEY = '91'.repeat(32);

// Supertest 6 binds an IPv6 wildcard listener but hardcodes an IPv4 URL.
// macOS can allocate that IPv6 port while a different IPv4 service owns it.
// Address the listener's actual family so a test cannot reach that service.
jest.mock('supertest/lib/test', () => {
  const Test = jest.requireActual('supertest/lib/test');
  const serverAddress = Test.prototype.serverAddress;
  Test.prototype.serverAddress = function(app, path) {
    const url = serverAddress.call(this, app, path);
    return app.address()?.family === 'IPv6'
      ? url.replace('://127.0.0.1:', '://[::1]:')
      : url;
  };
  return Test;
});

// PDFs render in this process under test, so spies on the renderers (and on
// PDFKit) see the calls; the render worker has its own suite
// (__tests__/services/pdfRenderIsolation.test.js).
if (!process.env.PDF_RENDER_ISOLATION) process.env.PDF_RENDER_ISOLATION = 'off';

beforeAll(() => {
  process.env.NODE_ENV = 'test';
  process.env.JWT_SECRET = 'test-secret';
  if (!process.env.SKIP_S3_TESTS) {
    process.env.SKIP_S3_TESTS = 'true';
  }
  if (!process.env.STORAGE_PATH) {
    process.env.STORAGE_PATH = '/storage';
  }
});

// Dispose resources loaded by this suite using the application's draining
// shutdown. Individual fixtures still own temporary files and other DB pools.
afterAll(async () => {
  await require('./src/services/serviceShutdown').stopServices();
  const loadedDb = require.cache[require.resolve('./src/database/db')];
  if (typeof loadedDb?.exports.db?.destroy === 'function') await loadedDb.exports.db.destroy();
});

// Beta-only features (src/utils/releaseChannel.js) follow the version in
// package.json, which differs between main (beta) and stable. Suites run as
// the beta channel on both branches; the gate's own tests pin 'stable'.
require('./src/utils/releaseChannel').setBuildChannelOverride('beta');
