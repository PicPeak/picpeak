'use strict';

const fs = require('fs').promises;
const os = require('os');
const path = require('path');
const sharp = require('../../src/services/isolatedSharp');
const { computeThumbHash } = require('../../src/services/thumbHash');

describe('isolatedSharp.multiTier', () => {
  let tmpDir;
  let samplePath;

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'picpeak-multitier-'));
    samplePath = path.join(tmpDir, 'sample.jpg');
    const width = 1200;
    const height = 800;
    const raw = Buffer.alloc(width * height * 3);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const off = (y * width + x) * 3;
        raw[off] = (x * 255) / width;
        raw[off + 1] = (y * 255) / height;
        raw[off + 2] = ((x + y) * 127) / (width + height);
      }
    }
    await sharp(raw, { raw: { width, height, channels: 3 } })
      .jpeg({ quality: 92 })
      .toFile(samplePath);
  });

  afterAll(async () => {
    await sharp.shutdown();
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
  });

  test('generates multiple inside tiers and a matching fused ThumbHash in one isolated worker call', async () => {
    const res = await sharp.multiTier(samplePath, {
      options: { sequentialRead: true, failOn: 'none' },
      tiers: [
        { width: 800, height: 800, fit: 'inside', format: 'jpeg', quality: 82 },
        { width: 400, height: 400, fit: 'inside', format: 'jpeg', quality: 82 },
        { width: 200, height: 200, fit: 'inside', format: 'webp', quality: 80 },
      ],
      includeThumbHash: true,
    });

    expect(res.tiers).toHaveLength(3);
    expect(res.tiers[0].info.width).toBe(800);
    expect(res.tiers[0].info.height).toBe(533);
    expect(res.tiers[1].info.width).toBe(400);
    expect(res.tiers[1].info.height).toBe(267);
    expect(res.tiers[2].info.width).toBe(200);
    expect(res.tiers[2].info.format).toBe('webp');
    expect(typeof res.thumbHash).toBe('string');
    expect(res.thumbHash.length).toBeGreaterThan(10);

    // Fused ThumbHash should closely match standalone computeThumbHash on the largest tier.
    const standalone = await computeThumbHash(res.tiers[0].data);
    expect(standalone).toBeTruthy();
    expect(Buffer.from(res.thumbHash, 'base64').length).toBe(Buffer.from(standalone, 'base64').length);
  });

  test('supports cover tiers with focalWindow', async () => {
    const res = await sharp.multiTier(samplePath, {
      tiers: [
        { width: 400, height: 400, fit: 'cover', format: 'jpeg', quality: 80 },
        { width: 200, height: 200, fit: 'cover', format: 'jpeg', quality: 80 },
      ],
      focalWindow: { left: 200, top: 0, width: 800, height: 800 },
    });

    expect(res.tiers).toHaveLength(2);
    expect(res.tiers[0].info.width).toBe(400);
    expect(res.tiers[0].info.height).toBe(400);
    expect(res.tiers[1].info.width).toBe(200);
    expect(res.tiers[1].info.height).toBe(200);
  });

  test('rejects invalid tier specs, out-of-bounds focalWindow, mixed fits, and oversized dimensions', async () => {
    await expect(sharp.multiTier(samplePath, { tiers: [] })).rejects.toMatchObject({ code: 'SHARP_PROCESSING_FAILED' });
    await expect(sharp.multiTier(samplePath, {
      tiers: [{ width: 400, height: 400, fit: 'inside', format: 'avif', quality: 80 }],
    })).rejects.toMatchObject({ code: 'SHARP_PROCESSING_FAILED' });
    await expect(sharp.multiTier(samplePath, {
      tiers: [
        { width: 400, height: 400, fit: 'inside', format: 'jpeg', quality: 80 },
        { width: 200, height: 200, fit: 'cover', format: 'jpeg', quality: 80 },
      ],
    })).rejects.toMatchObject({ code: 'SHARP_PROCESSING_FAILED' });
    await expect(sharp.multiTier(samplePath, {
      tiers: [{ width: 400, height: 400, fit: 'cover', format: 'jpeg', quality: 80 }],
      focalWindow: { left: 1000, top: 0, width: 500, height: 500 },
    })).rejects.toMatchObject({ code: 'SHARP_PROCESSING_FAILED' });
    await expect(sharp.multiTier(samplePath, {
      tiers: [{ width: 999999, height: 999999, fit: 'inside', format: 'jpeg', quality: 80 }],
    })).rejects.toMatchObject({ code: 'IMAGE_RESOURCE_LIMIT' });
  });

  test('watermarkService resizeBox handles 104x52 -> 99x99 ULP boundary without composite failure', async () => {
    const watermarkService = require('../../src/services/watermarkService');
    const edgePath = path.join(tmpDir, 'edge-104x52.jpg');
    await sharp(Buffer.alloc(104 * 52 * 3, 128), { raw: { width: 104, height: 52, channels: 3 } })
      .jpeg({ quality: 90 })
      .toFile(edgePath);

    const marked = await watermarkService.applyWatermark(
      edgePath,
      { enabled: true, text: 'WATERMARK', position: 'bottom-right', opacity: 50, size: 100 },
      { keepMetadata: true, failClosed: true, resizeBox: { width: 99, height: 99 } },
    );
    const meta = await sharp(marked).metadata();
    expect(meta.width).toBe(99);
    expect(meta.height).toBe(50);
  });
});
