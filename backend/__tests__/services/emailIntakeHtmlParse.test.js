/**
 * Inbound mail: parsing an HTML-only message stays linear in its size.
 *
 * mailparser, with default options, derives the plain text of an HTML-only
 * mail with html-to-text, whose DOM walk grows worse than quadratically with
 * the node count: a ~10 MB table of short cells blocked the event loop for
 * over a minute. parseIntakeMessage skips that conversion and derives the
 * text from the sanitized HTML with the linear htmlToText instead.
 */

const path = require('path');
const fs = require('fs');
const os = require('os');

process.env.NODE_ENV = 'test';
process.env.TEST_DATABASE_PATH = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-intake-html-')), 'db.sqlite',
);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'intake-test-secret';

const { parseIntakeMessage } = require('../../src/services/emailIntakeService');

const ROWS = 300000;

function rawMessage(contentType, body, extraHeaders = []) {
  return Buffer.from([
    'From: sender@example.com',
    'To: intake@example.com',
    'Subject: table',
    'Message-ID: <table@example.com>',
    'MIME-Version: 1.0',
    ...extraHeaders,
    `Content-Type: ${contentType}`,
    '',
    body,
    '',
  ].join('\r\n'));
}

describe('parseIntakeMessage', () => {
  it('parses a huge HTML-only table quickly and derives the text from the sanitized HTML', async () => {
    const rows = '<tr><td>i</td><td>x</td></tr>'.repeat(ROWS);
    const html = `<html><body><p>Hello <b>there</b></p><script>alert(1)</script><table>${rows}</table></body></html>`;
    const source = rawMessage('text/html; charset=utf-8', html);
    expect(source.length).toBeGreaterThan(8 * 1024 * 1024);

    const started = Date.now();
    const { parsed, bodyHtml, bodyText } = await parseIntakeMessage(source);
    const elapsed = Date.now() - started;
    // eslint-disable-next-line no-console
    console.log(`parseIntakeMessage: ${source.length} bytes in ${elapsed} ms`);

    // ~1.6 s locally, ~5.7 s on a busy CI runner; the old html-to-text path
    // needs ~17 s for this payload locally, so the bound still separates them.
    expect(elapsed).toBeLessThan(12000);
    expect(parsed.subject).toBe('table');
    expect(bodyHtml).toContain('<table>');
    expect(bodyHtml).not.toContain('<script');
    expect(bodyHtml).not.toContain('alert(1)');
    expect(bodyText.startsWith('Hello there')).toBe(true);
    expect(bodyText).toContain('ixix');
    expect(bodyText).not.toContain('<');
  }, 30000);

  it('keeps the text/plain part of a multipart/alternative mail as the text', async () => {
    const source = rawMessage('multipart/alternative; boundary="b1"', [
      '--b1',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Plain body line',
      '--b1',
      'Content-Type: text/html; charset=utf-8',
      '',
      '<p>HTML body <i>line</i></p>',
      '--b1--',
    ].join('\r\n'));
    const { bodyHtml, bodyText } = await parseIntakeMessage(source);
    expect(bodyText.trim()).toBe('Plain body line');
    expect(bodyHtml).toContain('<p>HTML body <i>line</i></p>');
  });

  it('keeps a text/plain-only mail as the text', async () => {
    const source = rawMessage('text/plain; charset=utf-8', 'Just text');
    const { bodyHtml, bodyText } = await parseIntakeMessage(source);
    expect(bodyText.trim()).toBe('Just text');
    expect(bodyHtml).toBeNull();
  });
});
