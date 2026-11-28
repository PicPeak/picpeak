/**
 * Every guest-facing path that ships a photo's full-size bytes takes the
 * delivered row (issue 2619), so an edited photo never goes out as its
 * original. A new download path that reads the original from the row would
 * leak what an edit crops; this list makes adding one a conscious decision.
 * The routes themselves are exercised in routes/adminPhotoEditor.test.js.
 */
const { sourceCode } = require('../helpers/sourceCode');

describe('guest delivery paths serve the edit', () => {
  it.each([
    'routes/gallery/media.js',
    'routes/gallery/downloads.js',
    'routes/gallery/purchasedDownloads.js',
    'routes/v1/events.js',
    'services/downloadZipService.js',
    'services/downloadJobService.js',
    'services/transferService.js',
    'services/printSales/orders.js',
    'services/watermarkGeneratorService.js',
  ])('%s takes the delivered row', (file) => {
    // In its code, not in a comment: deliveredPhoto, or deliveredForArchive where a failed render is skipped.
    expect(sourceCode(file)).toMatch(/photoEdits\.delivered(Photo|ForArchive)\(/);
  });

  it('the check reads code, not comments', () => {
    expect(sourceCode('services/photoResolver.js')).not.toMatch(/photoEdits\.deliveredPhoto/);
    expect(require('fs').readFileSync(require.resolve('../../src/services/photoResolver'), 'utf8')).toMatch(/photoEdits\.deliveredPhoto/);
  });

  it('a download job of edited photos changes identity with every edit', () => {
    const jobs = require('../../src/services/downloadJobService');
    const key = (edits) => jobs.dedupKey(1, 'original', [1, 2], null, 'guest', false, { version: 3, edits });
    expect(key(0)).toBe(jobs.dedupKey(1, 'original', [1, 2], null, 'guest', false, { version: 3 }));
    expect(key(3)).not.toBe(key(0));
    expect(key(4)).not.toBe(key(3));
  });
});
