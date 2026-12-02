/**
 * The welcome message's Markdown subset (issue 2701).
 *
 * Paragraphs (a blank line between), line breaks, **bold** / __bold__,
 * *italic* / _italic_, [links](https://…) to http, https and mailto only,
 * and bullet (-, *, +) or numbered (1. / 1)) lists. Nothing else: headings,
 * images, code and raw HTML stay as the text they were typed as.
 *
 * Every character of the input is escaped; the only markup in the output
 * is what this file writes. frontend/src/utils/welcomeMarkdown.ts is the same
 * renderer for the gallery; both run the cases in
 * frontend/src/utils/__tests__/welcomeMarkdown.cases.json, so keep them in step.
 */

const SAFE_URL = /^(?:https?:\/\/|mailto:)[^\s<>]+$/i;
// Sticky: tried at one position without copying the rest of the line.
const LINK = /\[([^[\]\n]+)\]\(([^\s()]+)\)/y;
const BULLET = /^\s*[-*+]\s+(\S.*)$/;
const ORDERED = /^\s*(\d{1,9})[.)]\s+(\S.*)$/;
const CONTINUATION = /^(?: {2,}|\t)\S/;
const ESCAPABLE = '\\*_[]()#+-.!`';

const escapeHtml = (text) => text
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

const isSpace = (ch) => ch === undefined || /\s/.test(ch);
const isWordChar = (ch) => ch !== undefined && /[\p{L}\p{N}]/u.test(ch);

/**
 * One line's inline markup. Emphasis is matched with a delimiter stack, as
 * CommonMark does, in a single pass: each closer looks down the stack for
 * the nearest opener of its character, takes two characters from both when
 * both have two (strong), else one (em), and drops the openers in between.
 * A closer that finds none raises a floor for its character, so the next
 * one never searches below it again; the whole line stays linear.
 */
function renderInline(text, allowLinks) {
  const tokens = [];
  const delimiters = [];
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
      const before = text[i - 1];
      const after = text[j];
      const leftFlanking = !isSpace(after);
      const rightFlanking = !isSpace(before);
      flush();
      delimiters.push({
        ch,
        token: tokens.length,
        length: j - i,
        // An underscore inside a word (snake_case) neither opens nor closes.
        canOpen: ch === '*' ? leftFlanking : leftFlanking && !isWordChar(before),
        canClose: ch === '*' ? rightFlanking : rightFlanking && !isWordChar(after),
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

  const openers = [];
  const floor = { '*': 0, _: 0 };
  for (const closer of delimiters) {
    while (closer.canClose && closer.length > 0) {
      let k = openers.length - 1;
      while (k >= floor[closer.ch] && openers[k].ch !== closer.ch) k -= 1;
      if (k < floor[closer.ch]) { floor[closer.ch] = openers.length; break; }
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

/** The welcome message as HTML; '' when there is nothing to show. */
function renderWelcomeMarkdown(source) {
  if (!source) return '';
  const lines = String(source).replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let current = null;

  for (const raw of lines) {
    if (raw.trim() === '') { current = null; continue; }
    const bullet = BULLET.exec(raw);
    const ordered = bullet ? null : ORDERED.exec(raw);
    if (bullet || ordered) {
      const kind = bullet ? 'ul' : 'ol';
      const text = (bullet ? bullet[1] : ordered[2]).trim();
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

  const inline = (parts) => parts.map((line) => renderInline(line, true)).join('<br />');
  return blocks.map((block) => {
    if (block.kind === 'p') return `<p>${inline(block.lines)}</p>`;
    const start = block.kind === 'ol' && block.start !== 1 ? ` start="${block.start}"` : '';
    return `<${block.kind}${start}>${block.items.map((item) => `<li>${inline(item)}</li>`).join('')}</${block.kind}>`;
  }).join('');
}

/** The welcome message as one line of plain text (the share preview). */
function welcomeMarkdownToText(source) {
  return renderWelcomeMarkdown(source)
    .replace(/<br \/>|<\/(?:p|li)>/g, ' ')
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, '\'')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

module.exports = { renderWelcomeMarkdown, welcomeMarkdownToText };
