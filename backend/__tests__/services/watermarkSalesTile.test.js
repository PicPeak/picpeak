/**
 * The tiled photo-sales mark through the real isolated sharp worker
 * (issue 2904).
 *
 * A priced gallery forces the tiled mark onto every thumbnail and preview,
 * fail-closed. With a watermark logo configured, salesTile pads the logo with
 * extend(), an operation the worker's allowlist did not carry, so every image
 * of the gallery answered 500. The other watermark tests swap isolatedSharp
 * for plain sharp and never saw it.
 */
const fs = require('fs').promises;
const os = require('os');
const path = require('path');
const sharp = require('sharp');

jest.mock('../../src/database/db', () => ({ db: () => ({ where: () => ({ first: async () => null }) }) }));

const watermarkService = require('../../src/services/watermarkService');
const isolatedSharp = require('../../src/services/isolatedSharp');

const forced = (logoPath) => ({
  enabled: true, tiled: true, position: 'center', opacity: 40, size: 20,
  text: 'Studio', companyName: 'Studio', logoPath,
});

describe('tiled photo-sales watermark (issue 2904)', () => {
  let dir;
  let logo;

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sales-tile-'));
    logo = path.join(dir, 'logo.png');
    await sharp({ create: { width: 800, height: 200, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0.5 } } }).png().toFile(logo);
  });

  afterAll(async () => {
    await isolatedSharp.shutdown();
    await fs.rm(dir, { recursive: true, force: true });
  });

  afterEach(() => watermarkService.clearCache());

  const image = async (name, width, height) => {
    const file = path.join(dir, name);
    await sharp({ create: { width, height, channels: 3, background: '#88aacc' } }).jpeg().toFile(file);
    return file;
  };

  test('a thumbnail of a priced gallery with a watermark logo is marked, not refused', async () => {
    const thumb = await image('thumb.jpg', 300, 200);
    const out = await watermarkService.applyWatermark(thumb, forced(logo), { failClosed: true });
    const meta = await sharp(out).metadata();
    expect(meta.width).toBe(300);
    expect(meta.height).toBe(200);
    expect(out.equals(await fs.readFile(thumb))).toBe(false);
  });

  test('a logo that cannot be read falls back to the text tile', async () => {
    const thumb = await image('fallback.jpg', 300, 200);
    const out = await watermarkService.applyWatermark(thumb, forced(path.join(dir, 'missing.png')), { failClosed: true });
    expect((await sharp(out).metadata()).width).toBe(300);
  });

  test('an image smaller than the minimum tile is still marked', async () => {
    const tiny = await image('tiny.jpg', 40, 24);
    const out = await watermarkService.applyWatermark(tiny, forced(null), { failClosed: true });
    const meta = await sharp(out).metadata();
    expect([meta.width, meta.height]).toEqual([40, 24]);
  });
});
