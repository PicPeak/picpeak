const sharp = require('sharp');

describe('patched native image dependencies', () => {
  it('loads patched bundled librsvg rather than the vulnerable native component', () => {
    expect(sharp.versions.sharp).toBe(require('../../package.json').dependencies.sharp);
    const [major, minor, patch] = (sharp.versions.rsvg || '').split('.').map(Number);
    expect(Number.isFinite(major) && (major > 2 || (major === 2
      && (minor > 63 || (minor === 63 && patch >= 2))))).toBe(true);
  });

  it('keeps benign SVG logos, SVG composition and JPEG/PNG transforms working', async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="red"/><text x="2" y="18" font-size="8">PicPeak</text></svg>');
    const png = await sharp(svg).resize(16, 16).png().toBuffer({ resolveWithObject: true });
    expect(png.info).toMatchObject({ format: 'png', width: 16, height: 16 });
    const jpeg = await sharp(png.data).composite([{ input: svg, top: 0, left: 0,
      density: 36 }]).jpeg().toBuffer();
    expect(await sharp(jpeg).metadata()).toMatchObject({ format: 'jpeg', width: 16, height: 16 });
  });
});
