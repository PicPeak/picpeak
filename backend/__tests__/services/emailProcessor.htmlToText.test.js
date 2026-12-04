/**
 * Unit tests for emailProcessor.htmlToText.
 *
 * Regression: when a template ships without a body_text, sendTemplateEmail
 * used `htmlBody.replace(/<[^>]*>/g, '')` to derive the plain-text fallback.
 * That regex strips angle-bracket tags but leaves the *contents* of <style>
 * and <script> blocks intact — so any HTML wrapped by wrapEmailHtml() (which
 * embeds a 100+ line <style> block) produced a "plain-text" email starting
 * with `body { margin: 0; padding: 0; … }`. htmlToText fixes that.
 */

jest.mock('../../src/database/db', () => ({ db: jest.fn() }));

const { htmlToText } = require('../../src/services/emailProcessor');

describe('htmlToText', () => {
  it('keeps text after a link when characters before it change length in lower case', () => {
    const text = htmlToText('<p>İpek: <a href="https://example.com/g">gallery</a>. Keep private.</p>');
    expect(text).toContain('İpek: gallery (https://example.com/g). Keep private.');
  });

  it('returns empty string for empty input', () => {
    expect(htmlToText('')).toBe('');
    expect(htmlToText(null)).toBe('');
    expect(htmlToText(undefined)).toBe('');
  });

  it('strips <style> blocks and their contents', () => {
    const html = '<html><head><style>body { margin: 0; color: red; }</style></head><body>Hello</body></html>';
    const out = htmlToText(html);
    expect(out).toBe('Hello');
    expect(out).not.toMatch(/margin/);
    expect(out).not.toMatch(/color/);
  });

  it('strips <script> blocks and their contents', () => {
    const html = '<body><script>alert("x")</script>Hi</body>';
    expect(htmlToText(html)).toBe('Hi');
  });

  it('converts <br> tags to newlines', () => {
    expect(htmlToText('a<br>b<br />c<BR/>d')).toBe('a\nb\nc\nd');
  });

  it('keeps a paragraph break between adjacent <p> tags', () => {
    expect(htmlToText('<p>one</p><p>two</p>')).toBe('one\n\ntwo');
  });

  it('decodes the common HTML entities', () => {
    expect(htmlToText('Tom &amp; Jerry &lt;3 &quot;hi&quot;'))
      .toBe('Tom & Jerry <3 "hi"');
  });

  it('handles a fully-wrapped email body without leaking CSS rules', () => {
    // Shape mirrors what wrapEmailHtml() produces: a <style> block with many
    // CSS rules followed by the actual content.
    const wrapped = `
<!DOCTYPE html>
<html>
<head>
  <style>
    body { margin: 0; padding: 0; font-family: sans-serif; background-color: #f5f5f5; }
    .email-container { max-width: 600px; }
    .button { background-color: #5C8762; color: white !important; }
  </style>
</head>
<body>
  <h2>Galerie erfolgreich erstellt</h2>
  <p>Liebe(r) Natalie,</p>
</body>
</html>`;
    const out = htmlToText(wrapped);
    expect(out).toContain('Galerie erfolgreich erstellt');
    expect(out).toContain('Liebe(r) Natalie');
    expect(out).not.toMatch(/margin/);
    expect(out).not.toMatch(/font-family/);
    expect(out).not.toMatch(/background-color/);
    expect(out).not.toMatch(/\.button/);
  });

  // Issue 2701: a welcome message with a list keeps its items apart in the
  // plain-text part of the e-mail.
  it('writes list items as "- item" and "1. item" lines', () => {
    const { formatWelcomeMessage } = require('../../src/utils/formatters');
    expect(htmlToText(`<p><em>${formatWelcomeMessage('Rules:\n- one\n- **two**\n\n1. first\n2. second')}</em></p>`))
      .toBe('Rules:\n- one\n- two\n\n1. first\n2. second');
    expect(htmlToText('<ol start="3"><li>c</li><li>d</li></ol>')).toBe('3. c\n4. d');
    expect(htmlToText('<p>Hi<br />there</p><ul><li>a</li></ul><p>Bye</p>')).toBe('Hi\nthere\n- a\nBye');
  });

  // Codex round 2: sendRawEmail runs arbitrary HTML (newsletters, composed
  // mails) through this, so a list conversion must never drop text.
  it('indents nested lists and keeps text after a nested list', () => {
    expect(htmlToText('<ul><li>Parent<ol><li>Child</li><li>Second</li></ol>Important tail</li><li>Next</li></ul>'))
      .toBe('- Parent\n  1. Child\n  2. Second\n  Important tail\n- Next');
    expect(htmlToText('<ol><li>a<ul><li>b<ol start="4"><li>c</li></ol>after c</li></ul>after b</li></ol>end'))
      .toBe('1. a\n  - b\n    4. c\n    after c\n  after b\nend');
  });

  it('keeps text that sits between items and ignores source indentation', () => {
    expect(htmlToText('<ul>\n  <li>a</li>\n  stray\n  <li>b</li>\n</ul>')).toBe('- a\nstray\n- b');
    expect(htmlToText('<p>x</p></li></ul><li>lonely</li>')).toBe('x\n- lonely');
  });

  it('keeps a link target the label does not already show', () => {
    expect(htmlToText('<p>See <a href="https://example.com/venue">venue</a></p>')).toBe('See venue (https://example.com/venue)');
    expect(htmlToText('<a href="https://example.com/a?b=1&amp;c=2">here</a>')).toBe('here (https://example.com/a?b=1&c=2)');
    expect(htmlToText('<a href="https://example.com/">https://example.com/</a>')).toBe('https://example.com/');
    expect(htmlToText('<a href="https://example.com">example.com</a>')).toBe('example.com');
    expect(htmlToText('<a href="mailto:hi@example.com">hi@example.com</a>')).toBe('hi@example.com');
    expect(htmlToText('<a href="mailto:hi@example.com">Write us</a>')).toBe('Write us (mailto:hi@example.com)');
  });

  it('does not repeat a URL the mail already prints, nor add non-web targets', () => {
    expect(htmlToText('<p><a href="https://g.example/x">Open gallery</a></p><p>Or copy: https://g.example/x</p>'))
      .toBe('Open gallery\n\nOr copy: https://g.example/x');
    expect(htmlToText('<a href="tel:+491">+49 1</a> <a href="#top">top</a> <a href="javascript:x()">x</a>')).toBe('+49 1 top x');
    expect(htmlToText('<a href="https://example.com"><img src="logo.png"></a>Hi')).toBe('Hi');
  });

  it('keeps the welcome message link in the text derived for a template without body_text', () => {
    const { formatWelcomeMessage } = require('../../src/utils/formatters');
    const { safeTemplateReplace } = require('../../src/services/emailProcessor');
    const html = safeTemplateReplace('<p>Your gallery is ready.</p>{{#if welcome_message}}<p><em>{{welcome_message}}</em></p>{{/if}}', {
      welcome_message: formatWelcomeMessage('See [venue](https://example.com/venue)\n- bring **shoes**'),
    });
    expect(htmlToText(html)).toBe('Your gallery is ready.\n\nSee venue (https://example.com/venue)\n- bring shoes');
  });

  // Codex round 3: sendRawEmail runs this per recipient on newsletter-sized
  // HTML, so it has to stay linear.
  it('stays linear on large lists, many links and broken tags', () => {
    const items = `<ul>${'<li>item</li>'.repeat(15000)}</ul>`;
    const block = '<p>Hi <a href="https://e.example/a">a</a> and https://e.example/b <a href="https://e.example/b">b</a></p>'
      + '<ol><li>x<ul><li>y</li></ul>tail</li></ol>';
    const mixed = block.repeat(Math.ceil(200000 / block.length));
    const broken = '<a '.repeat(30000) + '<li '.repeat(30000) + '<a href="https://e.example">x'.repeat(5000);
    for (const html of [items, mixed, broken]) {
      htmlToText(html); // warm-up
      const started = performance.now();
      htmlToText(html);
      expect(performance.now() - started).toBeLessThan(300);
    }
    expect(htmlToText(items).split('\n')).toHaveLength(15000);
  });

  // Codex challenge round: a URL's path and query are case-sensitive.
  it('keeps the destination when only the case of the path or query differs', () => {
    expect(htmlToText('<a href="https://e.example/a?token=ABC">https://e.example/a?token=abc</a>'))
      .toBe('https://e.example/a?token=abc (https://e.example/a?token=ABC)');
    expect(htmlToText('<a href="https://e.example/Path">https://e.example/path</a>'))
      .toBe('https://e.example/path (https://e.example/Path)');
    // Scheme and host are not.
    expect(htmlToText('<a href="HTTPS://E.Example/Path">https://e.example/Path</a>')).toBe('https://e.example/Path');
    expect(htmlToText('<a href="mailto:Anna@Example.com">Anna@example.com</a>')).toBe('Anna@example.com');
  });

  it('keeps paragraph-wrapped nested lists, as the e-mail editor writes them, in their items', () => {
    expect(htmlToText('<ul><li><p>Parent</p><ul><li><p>Child</p></li></ul><p>Tail</p></li><li><p>Next</p></li></ul><p>After</p>'))
      .toBe('- Parent\n  - Child\n  Tail\n- Next\nAfter');
    expect(htmlToText('<ol><li><p>One</p><p>more</p></li></ol>')).toBe('1. One\n  more');
  });

  it('stays linear on unclosed tags and blocks', () => {
    for (const html of ['<'.repeat(40000), '<style'.repeat(10000), '<script'.repeat(10000), '</p><p'.repeat(10000), '<p'.repeat(20000)]) {
      htmlToText(html); // warm-up
      const started = performance.now();
      htmlToText(html);
      expect(performance.now() - started).toBeLessThan(300);
    }
  });

  it('keeps what follows a style block after a character that grows in lower case', () => {
    expect(htmlToText('<p>\u0130\u0130 \u0130stanbul</p><style>p{}</style><p>after</p>')).toBe('\u0130\u0130 \u0130stanbul\n\nafter');
  });

  // Codex round 8: deep nesting must not blow up the indentation, and the
  // trailing-whitespace trim must stay linear.
  it('caps the list indent at 8 levels and stays linear on deep nesting and long space runs', () => {
    const deep = '<ul><li>x'.repeat(2000) + '</li></ul>'.repeat(2000);
    const lines = htmlToText(deep).split('\n');
    expect(lines).toHaveLength(2000);
    expect(lines[3]).toBe('      - x');
    expect(lines[8]).toBe(`${' '.repeat(16)}- x`);
    expect(lines[1999]).toBe(`${' '.repeat(16)}- x`);
    for (const html of [deep, `a${' '.repeat(100000)}b`, `${'a \t '.repeat(50000)}\n`]) {
      htmlToText(html); // warm-up
      const started = performance.now();
      htmlToText(html);
      expect(performance.now() - started).toBeLessThan(300);
    }
  });

  // Codex round 9: suffix-anchored regexes rescanned long runs from every
  // start: whitespace inside a list item, punctuation after a printed URL,
  // and a link label made of many '@'.
  it('stays linear on long whitespace, punctuation and @ runs', () => {
    const inputs = [
      `<ul><li>a${'\n'.repeat(40000)}b</li></ul>`,
      `<ul><li>a${' \t'.repeat(20000)}</li><li>b</li></ul>`,
      `<p>see https://e.example/${'.'.repeat(40000)}x and <a href="https://e.example/">y</a></p>`,
      `<a href="mailto:x@e.example">${'a@'.repeat(40000)}/</a>`,
    ];
    for (const html of inputs) {
      htmlToText(html); // warm-up
      const started = performance.now();
      htmlToText(html);
      expect(performance.now() - started).toBeLessThan(300);
    }
    expect(htmlToText(inputs[0])).toBe('- a\n\nb');
  });
});

