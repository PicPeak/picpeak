/**
 * The welcome message's Markdown subset (issue 2701).
 *
 * Paragraphs (a blank line between), line breaks, **bold** / __bold__,
 * *italic* / _italic_, [links](https://…) to http, https and mailto only,
 * and bullet (-, *, +) or numbered (1. / 1)) lists. Nothing else: headings,
 * images, code and raw HTML stay as the text they were typed as.
 *
 * Every character of the input is escaped; the only markup in the output
 * is what this file writes. backend/src/utils/welcomeMarkdown.js is the same
 * renderer for the e-mails; both run the cases in
 * utils/__tests__/welcomeMarkdown.cases.json, so keep them in step.
 */

const SAFE_URL = /^(?:https?:\/\/|mailto:)[^\s<>]+$/i;
// Sticky: tried at one position without copying the rest of the line.
const LINK = /\[([^[\]\n]+)\]\(([^\s()]+)\)/y;
const BULLET = /^\s*[-*+]\s+(\S.*)$/;
const ORDERED = /^\s*(\d{1,9})[.)]\s+(\S.*)$/;
const CONTINUATION = /^(?: {2,}|\t)\S/;
const ESCAPABLE = '\\*_[]()#+-.!`';

const escapeHtml = (text: string): string => text
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

const isSpace = (ch: string | undefined): boolean => ch === undefined || /\s/.test(ch);
const isPunctuation = (ch: string | undefined): boolean => ch !== undefined && /[\p{P}\p{S}]/u.test(ch);

/** The code point that ends just before `index`, or undefined at the start. */
const codePointBefore = (text: string, index: number): string | undefined => {
  if (index <= 0) return undefined;
  const low = text.charCodeAt(index - 1);
  const start = low >= 0xdc00 && low <= 0xdfff && index >= 2
    && text.charCodeAt(index - 2) >= 0xd800 && text.charCodeAt(index - 2) <= 0xdbff ? index - 2 : index - 1;
  return text.slice(start, index);
};

/** The code point that starts at `index`, or undefined at the end. */
const codePointAt = (text: string, index: number): string | undefined => {
  const code = text.codePointAt(index);
  return code === undefined ? undefined : String.fromCodePoint(code);
};

/** A run of * or _ that may open and/or close emphasis. */
interface Delimiter {
  ch: string;
  token: number;
  length: number;
  /** The run's length as typed, for the multiple-of-3 rule. */
  original: number;
  canOpen: boolean;
  canClose: boolean;
  open: string;
  close: string;
}

/**
 * One line's inline markup. Emphasis follows CommonMark's delimiter-run
 * rules: a run of * or _ opens when it is left-flanking and closes when it
 * is right-flanking (an _ inside a word does neither), and a closer takes
 * the nearest opener of its character down a stack, two characters from
 * both for strong when both have two, else one for em, dropping the
 * openers in between. When either run could both open and close, the two
 * lengths may not add up to a multiple of 3 unless both are (the "multiple
 * of 3" rule). A closer that finds no opener raises a floor for its kind,
 * so no later closer of that kind searches below it: one linear pass.
 */
function renderInline(text: string, allowLinks: boolean): string {
  const tokens: string[] = [];
  const delimiters: Delimiter[] = [];
  let plain = '';
  const flush = () => { if (plain) { tokens.push(escapeHtml(plain)); plain = ''; } };

  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < text.length && ESCAPABLE.includes(text[i + 1])) {
      plain += text[i + 1];
      i += 2;
      continue;
    }
    if (ch === '[' && allowLinks && text[i - 1] !== '!') {
      LINK.lastIndex = i;
      const link = LINK.exec(text);
      if (link && SAFE_URL.test(link[2])) {
        flush();
        tokens.push(`<a href="${escapeHtml(link[2])}" target="_blank" rel="noopener noreferrer nofollow">${renderInline(link[1], false)}</a>`);
        i += link[0].length;
        continue;
      }
    }
    if (ch === '*' || ch === '_') {
      let j = i;
      while (text[j] === ch) j += 1;
      // Whole code points on both sides: an emoji is two UTF-16 units, and
      // its halves are neither punctuation nor symbol.
      const before = codePointBefore(text, i);
      const after = codePointAt(text, j);
      const leftFlanking = !isSpace(after) && (!isPunctuation(after) || isSpace(before) || isPunctuation(before));
      const rightFlanking = !isSpace(before) && (!isPunctuation(before) || isSpace(after) || isPunctuation(after));
      flush();
      delimiters.push({
        ch,
        token: tokens.length,
        length: j - i,
        original: j - i,
        // An underscore run inside a word (snake_case) neither opens nor closes.
        canOpen: ch === '*' ? leftFlanking : leftFlanking && (!rightFlanking || isPunctuation(before)),
        canClose: ch === '*' ? rightFlanking : rightFlanking && (!leftFlanking || isPunctuation(after)),
        open: '',
        close: '',
      });
      tokens.push('');
      i = j;
      continue;
    }
    plain += ch;
    i += 1;
  }
  flush();

  const openers: Delimiter[] = [];
  const floor: Record<string, number> = {};
  const kind = (d: Delimiter) => `${d.ch}${d.canOpen ? 1 : 0}${d.original % 3}`;
  // The multiple-of-3 rule: forbidden when either run can both open and
  // close and the lengths sum to a multiple of 3, unless both are one.
  const forbidden = (opener: Delimiter, closer: Delimiter) => (opener.canClose || closer.canOpen)
    && (opener.original + closer.original) % 3 === 0
    && !(opener.original % 3 === 0 && closer.original % 3 === 0);
  for (const closer of delimiters) {
    while (closer.canClose && closer.length > 0) {
      const bottom = floor[kind(closer)] ?? 0;
      let k = openers.length - 1;
      while (k >= bottom && (openers[k].ch !== closer.ch || forbidden(openers[k], closer))) k -= 1;
      if (k < bottom) { floor[kind(closer)] = openers.length; break; }
      const opener = openers[k];
      const used = opener.length >= 2 && closer.length >= 2 ? 2 : 1;
      const tag = used === 2 ? 'strong' : 'em';
      opener.length -= used;
      closer.length -= used;
      // Later matches wrap earlier ones: outermost tags go outside.
      opener.open = `<${tag}>${opener.open}`;
      closer.close = `${closer.close}</${tag}>`;
      openers.length = opener.length > 0 ? k + 1 : k;
      for (const key of Object.keys(floor)) floor[key] = Math.min(floor[key], openers.length);
    }
    if (closer.canOpen && closer.length > 0) openers.push(closer);
  }
  for (const d of delimiters) tokens[d.token] = d.close + escapeHtml(d.ch.repeat(d.length)) + d.open;
  return tokens.join('');
}

type Block =
  | { kind: 'p'; lines: string[] }
  | { kind: 'ul' | 'ol'; start: number; items: string[][] };

/** The welcome message as HTML; '' when there is nothing to show. */
export function renderWelcomeMarkdown(source: string | null | undefined): string {
  if (!source) return '';
  const lines = String(source).replace(/\r\n?/g, '\n').split('\n');
  const blocks: Block[] = [];
  let current: Block | null = null;

  for (const raw of lines) {
    if (raw.trim() === '') { current = null; continue; }
    const bullet = BULLET.exec(raw);
    const ordered = bullet ? null : ORDERED.exec(raw);
    if (bullet || ordered) {
      const kind = bullet ? 'ul' : 'ol';
      const text = (bullet ? bullet[1] : ordered![2]).trim();
      if (current && current.kind === kind) {
        current.items.push([text]);
      } else {
        current = { kind, start: ordered ? parseInt(ordered[1], 10) : 1, items: [[text]] };
        blocks.push(current);
      }
      continue;
    }
    if (current && current.kind !== 'p' && CONTINUATION.test(raw)) {
      current.items[current.items.length - 1].push(raw.trim());
      continue;
    }
    if (current && current.kind === 'p') {
      current.lines.push(raw.trim());
    } else {
      current = { kind: 'p', lines: [raw.trim()] };
      blocks.push(current);
    }
  }

  const inline = (parts: string[]) => parts.map((line) => renderInline(line, true)).join('<br />');
  return blocks.map((block) => {
    if (block.kind === 'p') return `<p>${inline(block.lines)}</p>`;
    const start = block.kind === 'ol' && block.start !== 1 ? ` start="${block.start}"` : '';
    return `<${block.kind}${start}>${block.items.map((item) => `<li>${inline(item)}</li>`).join('')}</${block.kind}>`;
  }).join('');
}
