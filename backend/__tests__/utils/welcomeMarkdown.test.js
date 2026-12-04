/**
 * The welcome message's Markdown subset on the server (issue 2701): the
 * e-mails and the share preview read the same message the gallery shows.
 * The cases are the frontend renderer's (frontend/src/utils/welcomeMarkdown.ts),
 * so both render it alike.
 */
const fs = require('fs');
const path = require('path');
const { renderWelcomeMarkdown, welcomeMarkdownToText } = require('../../src/utils/welcomeMarkdown');

const shared = JSON.parse(fs.readFileSync(
  path.join(__dirname, '../../../frontend/src/utils/__tests__/welcomeMarkdown.cases.json'), 'utf8',
));

describe('renderWelcomeMarkdown (shared cases)', () => {
  it.each(shared.cases.map((c) => [c.name, c.input, c.html]))('%s', (_name, input, html) => {
    expect(renderWelcomeMarkdown(input)).toBe(html);
  });

  it('renders nothing for null and undefined', () => {
    expect(renderWelcomeMarkdown(null)).toBe('');
    expect(renderWelcomeMarkdown(undefined)).toBe('');
  });
});

describe('renderWelcomeMarkdown on hostile input', () => {
  it('stays linear on hostile emphasis and brackets (30 KB each)', () => {
    const inputs = [
      '*a '.repeat(10000), 'a* '.repeat(10000), '_a '.repeat(10000), '**a '.repeat(7500),
      '*_'.repeat(15000), '**'.repeat(15000), '_a '.repeat(5000) + 'a* '.repeat(5000),
      '['.repeat(30000) + '](https://e.example)', '[a](https://e.example '.repeat(1500),
    ];
    for (const input of inputs) {
      const started = performance.now();
      renderWelcomeMarkdown(input);
      expect(performance.now() - started).toBeLessThan(250);
    }
  });
});

describe('welcomeMarkdownToText', () => {
  it('drops the markup for a plain-text preview', () => {
    expect(welcomeMarkdownToText('**Welcome** to [our day](https://example.com)!\n\n- one\n- two & three'))
      .toBe('Welcome to our day! one two & three');
  });

  it('keeps raw HTML as the text it was typed as', () => {
    expect(welcomeMarkdownToText('<b>hi</b> "quoted"')).toBe('<b>hi</b> "quoted"');
  });

  it('is empty for an empty message', () => {
    expect(welcomeMarkdownToText('  \n ')).toBe('');
  });
});
