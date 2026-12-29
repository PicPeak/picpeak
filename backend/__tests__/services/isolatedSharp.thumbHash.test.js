'use strict';

const fsp = require('fs').promises;
const os = require('os');
const path = require('path');
const sharp = require('../../src/services/isolatedSharp');
const { computeThumbHash } = require('../../src/services/thumbHash');

describe('isolatedSharp toBuffer includeThumbHash', () => {
  let tmpDir;
  let samplePath;

  beforeAll(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'picpeak-fused-th-'));
    samplePath = path.join(tmpDir, 'sample.jpg');
    const w = 640;
    const h = 480;
    const raw = Buffer.alloc(w * h * 3);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const off = (y * w + x) * 3;
        raw[off] = (x * 255 / w) | 0;
        raw[off + 1] = (y * 255 / h) | 0;
        raw[off + 2] = 128;
      }
    }
    await sharp(raw, { raw: { width: w, height: h, channels: 3 } })
      .jpeg({ quality: 90 })
      .toFile(samplePath);
  });

  afterAll(async () => {
    await sharp.shutdown();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  test('produces byte-identical thumbnail and character-identical ThumbHash to two-step computeThumbHash', async () => {
    const baseline = await sharp(samplePath)
      .rotate()
      .resize(300, 300, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 80, progressive: true, mozjpeg: true })
      .toBuffer();
    const expectedHash = await computeThumbHash(baseline);

    const fused = await sharp(samplePath)
      .rotate()
      .resize(300, 300, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 80, progressive: true, mozjpeg: true })
      .toBuffer({ resolveWithObject: true, includeThumbHash: true });

    expect(Buffer.isBuffer(fused.data)).toBe(true);
    expect(fused.data.equals(baseline)).toBe(true);
    expect(fused.thumbHash).toBe(expectedHash);
    expect(fused.info.width).toBe(300);
  });

  test('preserves PNG and WebP output and exact ThumbHash parity', async () => {
    for (const fmt of ['png', 'webp']) {
      const makeChain = () => {
        const c = sharp(samplePath).rotate().resize(200, 200, { fit: 'cover', position: 'center' });
        return fmt === 'png' ? c.png({ compressionLevel: 9 }) : c.webp({ quality: 80, effort: 4 });
      };
      const baseline = await makeChain().toBuffer();
      const expectedHash = await computeThumbHash(baseline);
      const fused = await makeChain().toBuffer({ resolveWithObject: true, includeThumbHash: true });

      expect(fused.data.equals(baseline)).toBe(true);
      expect(fused.thumbHash).toBe(expectedHash);
    }
  });
});
