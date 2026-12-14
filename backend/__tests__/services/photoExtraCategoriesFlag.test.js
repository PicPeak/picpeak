/**
 * isMultiCategoryEnabled (issue 2742, codex review of PR 2794): a missing
 * feature_flags table reads as off (a half-migrated database), but any other
 * failure is passed on — download permission reads this, and a lookup that
 * failed must not read as "off" there.
 */
jest.mock('../../src/database/db', () => ({ db: jest.fn() }));
const mockIsFeatureEnabled = jest.fn();
jest.mock('../../src/middleware/requireFeatureFlag', () => ({ isFeatureEnabled: (...a) => mockIsFeatureEnabled(...a) }));
const { isMultiCategoryEnabled } = require('../../src/services/photoExtraCategories');

test('reads as off without the feature_flags table', async () => {
  mockIsFeatureEnabled.mockRejectedValueOnce(new Error('select * from `feature_flags` - SQLITE_ERROR: no such table: feature_flags'));
  await expect(isMultiCategoryEnabled()).resolves.toBe(false);
  mockIsFeatureEnabled.mockRejectedValueOnce(Object.assign(new Error('relation does not exist'), { code: '42P01' }));
  await expect(isMultiCategoryEnabled()).resolves.toBe(false);
});

test('passes any other failure on', async () => {
  mockIsFeatureEnabled.mockRejectedValueOnce(new Error('connection terminated'));
  await expect(isMultiCategoryEnabled()).rejects.toThrow('connection terminated');
});

test('is on only with both flags', async () => {
  mockIsFeatureEnabled.mockImplementation(async (key) => key === 'separateFolders');
  await expect(isMultiCategoryEnabled()).resolves.toBe(false);
  mockIsFeatureEnabled.mockImplementation(async () => true);
  await expect(isMultiCategoryEnabled()).resolves.toBe(true);
});
