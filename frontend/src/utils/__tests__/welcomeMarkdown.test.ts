/**
 * The welcome message's Markdown subset (issue 2701): paragraphs, line
 * breaks, bold, italic, http(s)/mailto links and bullet/numbered lists,
 * everything else escaped. The cases are shared with the backend renderer
 * (backend/src/utils/welcomeMarkdown.js), which formats the same message
 * for the e-mails, so both render it alike.
 */
import { describe, expect, it } from 'vitest';
import { renderWelcomeMarkdown } from '../welcomeMarkdown';
import shared from './welcomeMarkdown.cases.json';

describe('renderWelcomeMarkdown', () => {
  it.each(shared.cases.map((c) => [c.name, c.input, c.html]))('%s', (_name, input, html) => {
    expect(renderWelcomeMarkdown(input)).toBe(html);
  });

  it('renders nothing for null and undefined', () => {
    expect(renderWelcomeMarkdown(null)).toBe('');
    expect(renderWelcomeMarkdown(undefined)).toBe('');
  });

  it('emits only the allowed elements and attributes, whatever the input', () => {
    const hostile = [
      '<svg onload=alert(1)>', '"><img src=x onerror=alert(1)>', "'><a href=javascript:alert(1)>x</a>",
      '[x](https://e.example" onclick="alert(1))', '**[x](javascript:alert(1))**', '- [x](data:text/html;base64,PHNjcmlwdD4=)',
      '<style>*{}</style>', '<!-- c -->', '&lt;script&gt;', '\u0000<script>', '[x](https://e.example/<script>)',
    ].join('\n');
    const html = renderWelcomeMarkdown(hostile);
    const tags = Array.from(html.matchAll(/<\/?([a-z0-9]+)([^>]*)>/gi));
    for (const [, name, attrs] of tags) {
      expect(['p', 'br', 'strong', 'em', 'a', 'ul', 'ol', 'li']).toContain(name);
      const names = Array.from(attrs.matchAll(/\s([a-z-]+)=/gi)).map((m) => m[1]);
      for (const attr of names) expect(['href', 'target', 'rel', 'start']).toContain(attr);
    }
    expect(html).not.toMatch(/href="(?!https?:|mailto:)/i);
  });

  it('stays fast on pathological emphasis', () => {
    const started = Date.now();
    renderWelcomeMarkdown('*a '.repeat(3400));
    renderWelcomeMarkdown('*_'.repeat(5000));
    renderWelcomeMarkdown('**'.repeat(5000));
    renderWelcomeMarkdown('['.repeat(5000) + '](https://e.example)');
    expect(Date.now() - started).toBeLessThan(1500);
  });
});
