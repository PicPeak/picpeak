'use strict';

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const sharp = require('sharp');
const exifr = require('exifr');
const { readIngestMetadata, captureFromExif, reviveExifDate, exifWallClock } = require('../../src/utils/ingestMetadata');

async function buildSampleJpeg({ withXmp = false, padBeforeExifBytes = 0 } = {}) {
  const base = await sharp({
    create: { width: 16, height: 16, channels: 3, background: { r: 10, g: 20, b: 30 } },
  })
    .withExif({
      IFD0: { Make: 'Canon', Model: 'EOS R5', Copyright: '© 2025 Jane Doe. All rights reserved.' },
      IFD2: {
        DateTimeOriginal: '2025:04:10 14:30:00',
        OffsetTimeOriginal: '+02:00',
        ISOSpeedRatings: '400',
        FNumber: '2.8',
        ExposureTime: '1/250',
        FocalLength: '50',
      },
    })
    .jpeg()
    .toBuffer();

  const segments = [base.subarray(0, 2)];

  if (padBeforeExifBytes > 0) {
    // Inject APP2 padding segments before EXIF (>64 KiB) to exercise issue #2617.
    let remaining = padBeforeExifBytes;
    while (remaining > 0) {
      const chunkLen = Math.min(remaining, 60000);
      const seg = Buffer.alloc(4 + chunkLen, 0x41);
      seg[0] = 0xff;
      seg[1] = 0xe2;
      seg.writeUInt16BE(2 + chunkLen, 2);
      segments.push(seg);
      remaining -= chunkLen;
    }
  }

  if (withXmp) {
    const xmp = '<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>'
      + '<x:xmpmeta xmlns:x="adobe:ns:meta/">'
      + '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
      + '<rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/">'
      + '<dc:creator><rdf:Seq><rdf:li>XMP Creator</rdf:li></rdf:Seq></dc:creator>'
      + '</rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>';
    const hdr = Buffer.from('http://ns.adobe.com/xap/1.0/\0', 'latin1');
    const body = Buffer.concat([hdr, Buffer.from(xmp, 'utf8')]);
    const app1 = Buffer.alloc(4 + body.length);
    app1[0] = 0xff;
    app1[1] = 0xe1;
    app1.writeUInt16BE(2 + body.length, 2);
    body.copy(app1, 4);
    segments.push(app1);
  }

  segments.push(base.subarray(2));
  return Buffer.concat(segments);
}

function buildMinimalTiff(magic2Bytes) {
  // Minimal little-endian TIFF with IFD0: Make ("Olympus\0") + DateTime ("2024:06:15 10:20:30\0")
  const makeStr = Buffer.from('Olympus\0', 'latin1');
  const dateStr = Buffer.from('2024:06:15 10:20:30\0', 'latin1');
  const ifdOffset = 8;
  const entryCount = 2;
  const dataOffset = ifdOffset + 2 + entryCount * 12 + 4;
  const buf = Buffer.alloc(dataOffset + makeStr.length + dateStr.length);
  buf[0] = 0x49; // 'I'
  buf[1] = 0x49; // 'I'
  buf[2] = magic2Bytes[0];
  buf[3] = magic2Bytes[1];
  buf.writeUInt32LE(ifdOffset, 4);
  buf.writeUInt16LE(entryCount, ifdOffset);

  // Tag 0x010f (Make), ASCII (2)
  const e0 = ifdOffset + 2;
  buf.writeUInt16LE(0x010f, e0);
  buf.writeUInt16LE(2, e0 + 2);
  buf.writeUInt32LE(makeStr.length, e0 + 4);
  buf.writeUInt32LE(dataOffset, e0 + 8);

  // Tag 0x0132 (ModifyDate / DateTime), ASCII (2)
  const e1 = e0 + 12;
  buf.writeUInt16LE(0x0132, e1);
  buf.writeUInt16LE(2, e1 + 2);
  buf.writeUInt32LE(dateStr.length, e1 + 4);
  buf.writeUInt32LE(dataOffset + makeStr.length, e1 + 8);

  // Next IFD = 0
  buf.writeUInt32LE(0, e1 + 12);
  makeStr.copy(buf, dataOffset);
  dateStr.copy(buf, dataOffset + makeStr.length);
  return buf;
}

describe('utils/ingestMetadata', () => {
  let tmpDir;

  beforeAll(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'picpeak-ingest-meta-'));
  });

  afterAll(async () => {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('reads EXIF, capture date/wall clock, and IFD0 Artist in a single exifr.parse call', async () => {
    const base = await sharp({
      create: { width: 16, height: 16, channels: 3, background: { r: 10, g: 20, b: 30 } },
    })
      .withExif({
        IFD0: { Make: 'Canon', Model: 'EOS R5', Artist: 'IFD0 Artist', Copyright: '© 2025 Jane Doe' },
        IFD2: {
          DateTimeOriginal: '2025:04:10 14:30:00',
          OffsetTimeOriginal: '+02:00',
          ISOSpeedRatings: '400',
          FNumber: '2.8',
          ExposureTime: '1/250',
          FocalLength: '50',
        },
      })
      .jpeg()
      .toBuffer();
    const file = path.join(tmpDir, 'single-open-artist.jpg');
    await fsp.writeFile(file, base);

    const parseSpy = jest.spyOn(exifr, 'parse');
    const meta = await readIngestMetadata(file);

    expect(parseSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(meta.exif.exif_json)).toMatchObject({
      make: 'Canon',
      model: 'EOS R5',
      iso: 400,
      aperture: 2.8,
      focal_length: 50,
    });
    expect(meta.capture.capturedAt).toBeInstanceOf(Date);
    expect(meta.capture.wall).toBe('2025-04-10T14:30:00+02:00');
    expect(meta.credit).toEqual({ credit_name: 'IFD0 Artist', credit_source: 'exif' });
  });

  test('does not bleed XMP make/lens/dates into exif_json or capture when reading XMP credit', async () => {
    // Plain JPEG with NO EXIF block, only XMP carrying tiff:Make, exifEX:LensModel,
    // exif:DateTimeOriginal (+01:00), xmp:CreateDate, and dc:creator.
    const plain = await sharp({
      create: { width: 16, height: 16, channels: 3, background: { r: 10, g: 20, b: 30 } },
    }).jpeg().toBuffer();
    const xmp = '<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>'
      + '<x:xmpmeta xmlns:x="adobe:ns:meta/">'
      + '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
      + '<rdf:Description'
      + ' xmlns:dc="http://purl.org/dc/elements/1.1/"'
      + ' xmlns:tiff="http://ns.adobe.com/tiff/1.0/"'
      + ' xmlns:exif="http://ns.adobe.com/exif/1.0/"'
      + ' xmlns:exifEX="http://cipa.jp/exif/1.0/"'
      + ' xmlns:xmp="http://ns.adobe.com/xap/1.0/"'
      + ' tiff:Make="XmpMake"'
      + ' exifEX:LensModel="XmpLens"'
      + ' exif:DateTimeOriginal="2025-04-10T14:30:00+01:00"'
      + ' xmp:CreateDate="2025-04-10T14:30:00+01:00">'
      + '<dc:creator><rdf:Seq><rdf:li>XMP Creator</rdf:li></rdf:Seq></dc:creator>'
      + '</rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>';
    const hdr = Buffer.from('http://ns.adobe.com/xap/1.0/\0', 'latin1');
    const body = Buffer.concat([hdr, Buffer.from(xmp, 'utf8')]);
    const app1 = Buffer.alloc(4 + body.length);
    app1[0] = 0xff;
    app1[1] = 0xe1;
    app1.writeUInt16BE(2 + body.length, 2);
    body.copy(app1, 4);
    const file = path.join(tmpDir, 'xmp-no-bleed.jpg');
    await fsp.writeFile(file, Buffer.concat([plain.subarray(0, 2), app1, plain.subarray(2)]));

    const adminMeta = await readIngestMetadata(file, { uploadedBy: 'admin' });
    const guestMeta = await readIngestMetadata(file, { uploadedBy: 'guest' });

    // XMP must NOT bleed into exif_json or capture, regardless of uploader
    expect(JSON.parse(adminMeta.exif.exif_json)).toEqual({});
    expect(adminMeta.capture).toEqual({ capturedAt: null, wall: null });
    expect(guestMeta.exif).toEqual(adminMeta.exif);
    expect(guestMeta.capture).toEqual(adminMeta.capture);
    // Admin still gets XMP dc:creator credit; guest does not
    expect(adminMeta.credit).toEqual({ credit_name: 'XMP Creator', credit_source: 'exif' });
    expect(guestMeta.credit).toEqual({});
  });

  test('XMP tiff:Artist beats dc:creator when IFD0 Artist is absent, and dc:creator beats IFD0 Copyright', async () => {
    const plain = await sharp({
      create: { width: 16, height: 16, channels: 3, background: { r: 10, g: 20, b: 30 } },
    }).jpeg().toBuffer();
    const xmpWithArtist = '<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>'
      + '<x:xmpmeta xmlns:x="adobe:ns:meta/">'
      + '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
      + '<rdf:Description'
      + ' xmlns:dc="http://purl.org/dc/elements/1.1/"'
      + ' xmlns:tiff="http://ns.adobe.com/tiff/1.0/"'
      + ' tiff:Artist="Xmp Artist">'
      + '<dc:creator><rdf:Seq><rdf:li>Xmp Creator</rdf:li></rdf:Seq></dc:creator>'
      + '</rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>';
    const hdr = Buffer.from('http://ns.adobe.com/xap/1.0/\0', 'latin1');
    const body = Buffer.concat([hdr, Buffer.from(xmpWithArtist, 'utf8')]);
    const app1 = Buffer.alloc(4 + body.length);
    app1[0] = 0xff;
    app1[1] = 0xe1;
    app1.writeUInt16BE(2 + body.length, 2);
    body.copy(app1, 4);
    const artistFile = path.join(tmpDir, 'xmp-artist-wins.jpg');
    await fsp.writeFile(artistFile, Buffer.concat([plain.subarray(0, 2), app1, plain.subarray(2)]));

    const artistMeta = await readIngestMetadata(artistFile);
    expect(artistMeta.credit).toEqual({ credit_name: 'Xmp Artist', credit_source: 'exif' });
    expect(JSON.parse(artistMeta.exif.exif_json)).toEqual({});

    // dc:creator beats IFD0 Copyright when neither IFD0 nor XMP has Artist
    const creatorVsCopyright = path.join(tmpDir, 'xmp-creator-vs-copyright.jpg');
    await fsp.writeFile(creatorVsCopyright, await buildSampleJpeg({ withXmp: true }));
    const creatorMeta = await readIngestMetadata(creatorVsCopyright);
    expect(creatorMeta.credit).toEqual({ credit_name: 'XMP Creator', credit_source: 'exif' });
  });

  test('finds EXIF behind >64 KiB leading APP2 segments (issue #2617)', async () => {
    const file = path.join(tmpDir, 'late-exif.jpg');
    await fsp.writeFile(file, await buildSampleJpeg({ padBeforeExifBytes: 80000 }));

    const meta = await readIngestMetadata(file);
    expect(JSON.parse(meta.exif.exif_json)).toMatchObject({ make: 'Canon', model: 'EOS R5' });
    expect(meta.capture.wall).toBe('2025-04-10T14:30:00+02:00');
    expect(meta.credit).toEqual({ credit_name: 'Jane Doe', credit_source: 'exif' });
  });

  test('reads Olympus .orf (IIRO) and Panasonic .rw2 (IIU\\0) TIFF-based RAW headers', async () => {
    const orf = path.join(tmpDir, 'sample.orf');
    const rw2 = path.join(tmpDir, 'sample.rw2');
    await fsp.writeFile(orf, buildMinimalTiff([0x52, 0x4f])); // 'RO'
    await fsp.writeFile(rw2, buildMinimalTiff([0x55, 0x00])); // 0x0055

    const orfMeta = await readIngestMetadata(orf);
    expect(JSON.parse(orfMeta.exif.exif_json)).toEqual({ make: 'Olympus' });
    expect(orfMeta.capture.wall).toBe('2024-06-15T10:20:30');

    const rw2Meta = await readIngestMetadata(rw2);
    expect(JSON.parse(rw2Meta.exif.exif_json)).toEqual({ make: 'Olympus' });
    expect(rw2Meta.capture.wall).toBe('2024-06-15T10:20:30');
  });

  test('respects guest upload credit skipping, video skipping, and selective read flags', async () => {
    const file = path.join(tmpDir, 'gating.jpg');
    await fsp.writeFile(file, await buildSampleJpeg({ withXmp: true }));

    const guestMeta = await readIngestMetadata(file, { uploadedBy: 'guest' });
    expect(guestMeta.credit).toEqual({});
    expect(JSON.parse(guestMeta.exif.exif_json).make).toBe('Canon');

    const parseSpy = jest.spyOn(exifr, 'parse');
    const videoMeta = await readIngestMetadata(file, { isVideo: true });
    expect(videoMeta).toEqual({ exif: {}, capture: null, credit: {} });
    expect(parseSpy).not.toHaveBeenCalled();

    const exifOnly = await readIngestMetadata(file, { readCredit: false, readCapture: false, readExif: true });
    expect(exifOnly.capture).toBeNull();
    expect(exifOnly.credit).toEqual({});
    expect(JSON.parse(exifOnly.exif.exif_json).make).toBe('Canon');
  });

  test('preserves OS error (retryable null/{}) vs non-EXIF file (final empty {}) semantics', async () => {
    const missing = await readIngestMetadata(path.join(tmpDir, 'does-not-exist.jpg'));
    expect(missing).toEqual({ exif: {}, capture: null, credit: {} });

    const dirErr = await readIngestMetadata(tmpDir);
    expect(dirErr).toEqual({ exif: {}, capture: null, credit: {} });

    const plain = path.join(tmpDir, 'no-exif.jpg');
    await fsp.writeFile(plain, await sharp({
      create: { width: 8, height: 8, channels: 3, background: { r: 0, g: 0, b: 0 } },
    }).jpeg().toBuffer());

    const plainMeta = await readIngestMetadata(plain);
    expect(plainMeta).toEqual({
      exif: { exif_json: '{}' },
      capture: { capturedAt: null, wall: null },
      credit: {},
    });
  });

  test('captureFromExif revives dates and formats wall clock', () => {
    const res = captureFromExif({
      DateTimeOriginal: '2024:06:15 14:30:00',
      OffsetTimeOriginal: '+02:00',
    });
    expect(res.capturedAt).toBeInstanceOf(Date);
    expect(res.wall).toBe('2024-06-15T14:30:00+02:00');
    expect(reviveExifDate('2024:06:15 14:30:00')).toBeInstanceOf(Date);
    expect(exifWallClock('2024:06:15 14:30:00', '+02:00')).toBe('2024-06-15T14:30:00+02:00');
  });
});
