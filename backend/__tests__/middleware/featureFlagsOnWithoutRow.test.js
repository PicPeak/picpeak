/**
 * A flag that reads on without its feature_flags row (requireFeatureFlag's
 * ON_WITHOUT_ROW) must default to true in adminFeatureFlags' DEFAULT_FLAGS,
 * and the other way round for the flags that list it: enforcement and the
 * Features page have to agree (codex review of issue 2742).
 */
const fs = require('fs');
const path = require('path');

jest.mock('../../src/database/db', () => ({ db: jest.fn() }));
const { ON_WITHOUT_ROW } = require('../../src/middleware/requireFeatureFlag');

test('every flag that is on without a row defaults to true on the Features page', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../../src/routes/adminFeatureFlags.js'), 'utf8');
  const block = source.match(/const DEFAULT_FLAGS = \{([\s\S]*?)\n\};/)[1];
  for (const key of ON_WITHOUT_ROW) {
    expect(block).toMatch(new RegExp(`\\n\\s*${key}: true,`));
  }
});
