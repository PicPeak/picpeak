/**
 * A video's ZIP entry date on servers in different zones (issue 2705).
 *
 * From the ffprobe tags to the time in the archive's central directory: the
 * row the upload writes (videoCapture), zipEntryDate, and archiver. TZ does
 * not re-bind in a running process, so each server zone runs in a child, as
 * in dateNormalizeWallClock.test.js.
 */
const path = require('path');
const { execFileSync } = require('child_process');

const src = (p) => JSON.stringify(path.resolve(__dirname, '../../src', p));

function run(tz) {
  return JSON.parse(execFileSync(process.execPath, ['-e', `
    const archiver = require('archiver');
    const { videoCapture } = require(${src('utils/videoProbe')});
    const { zipEntryDate } = require(${src('services/downloadFilenameService')});

    // What the upload stores for a clip with these tags.
    const row = (tags) => {
      const capture = videoCapture({ format: { tags }, streams: [{ codec_type: 'video' }] });
      return {
        media_type: 'video', mime_type: 'video/quicktime', uploaded_at: '2026-07-01T10:00:00.000Z',
        captured_at: capture.capturedAt.toISOString(), captured_at_wall: capture.wall || '',
      };
    };
    const iphone = row({ 'com.apple.quicktime.creationdate': '2026-06-14T14:00:00-0600', creation_time: '2026-06-14T20:00:01.000000Z' });
    const utcOnly = row({ creation_time: '2026-06-14T20:00:00.000000Z' });

    // DOS date/time per entry name, from the central directory.
    const entryTimes = (buffer) => {
      const eocd = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
      let offset = buffer.readUInt32LE(eocd + 16);
      const pad = (n) => String(n).padStart(2, '0');
      const times = {};
      for (let i = 0; i < buffer.readUInt16LE(eocd + 10); i += 1) {
        const time = buffer.readUInt16LE(offset + 12);
        const date = buffer.readUInt16LE(offset + 14);
        const nameLength = buffer.readUInt16LE(offset + 28);
        const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLength);
        times[name] = (date >> 9) + 1980 + '-' + pad((date >> 5) & 0x0f) + '-' + pad(date & 0x1f)
          + 'T' + pad(time >> 11) + ':' + pad((time >> 5) & 0x3f) + ':' + pad((time & 0x1f) * 2);
        offset += 46 + nameLength + buffer.readUInt16LE(offset + 30) + buffer.readUInt16LE(offset + 32);
      }
      return times;
    };

    const archive = archiver('zip', { store: true });
    const chunks = [];
    archive.on('data', (c) => chunks.push(c));
    archive.on('end', () => process.stdout.write(JSON.stringify({
      offset: new Date(2026, 5, 14).getTimezoneOffset(),
      times: entryTimes(Buffer.concat(chunks)),
    })));
    archive.append('x', { name: 'iphone.mov', date: zipEntryDate(iphone) });
    archive.append('x', { name: 'iphone-studio.mov', date: zipEntryDate(iphone, 'Europe/Berlin') });
    archive.append('x', { name: 'utc-studio.mp4', date: zipEntryDate(utcOnly, 'America/Denver') });
    archive.append('x', { name: 'utc-server.mp4', date: zipEntryDate(utcOnly) });
    archive.finalize();
  `], { env: { ...process.env, TZ: tz }, encoding: 'utf8' }));
}

describe('a video\'s ZIP entry date by server zone (issue 2705)', () => {
  it.each([
    ['UTC', 0, '2026-06-14T20:00:00'],
    ['Asia/Tokyo', -540, '2026-06-15T05:00:00'],
    ['America/Los_Angeles', 420, '2026-06-14T13:00:00'],
  ])('on a server in %s', (tz, offset, serverShown) => {
    const seen = run(tz);
    expect(seen.offset).toBe(offset); // the zone really applies in the child
    expect(seen.times).toEqual({
      // The recording's own clock, on any server and in any studio zone.
      'iphone.mov': '2026-06-14T14:00:00',
      'iphone-studio.mov': '2026-06-14T14:00:00',
      // Only a UTC instant: the studio's zone, else the server's.
      'utc-studio.mp4': '2026-06-14T14:00:00',
      'utc-server.mp4': serverShown,
    });
  });
});
