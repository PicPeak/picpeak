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
const LINK = /^\[([^[\]\n]+)\]\(([^\s()]+)\)/;
const BULLET = /^\s*[-*+]\s+(\S.*)$/;
const ORDERED = /^\s*(\d{1,9})[.)]\s+(\S.*)$/;
const CONTINUATION = /^(?: {2,}|\t)\S/;
const ESCAPABLE = '\\*_[]()#+-.!`';
const MAX_DEPTH = 8;

const escapeHtml = (text) => text
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

const isSpace = (ch) => ch === undefined || /\s/.test(ch);
const isWordChar = (ch) => ch !== undefined && /[\p{L}\p{N}]/u.test(ch);

/** Where `marker` closes an emphasis opened before `from`, or -1. */
function findClose(text, from, marker) {
  for (let j = from; j < text.length; j += 1) {
    const ch = text[j];
    if (ch === '\\') { j += 1; continue; }
    if (marker.length === 1 && text.startsWith(ch + ch, j) && (ch === '*' || ch === '_')) { j += 1; continue; }
    if (!text.startsWith(marker, j) || j === from || isSpace(text[j - 1])) continue;
    if (marker[0] === '_' && isWordChar(text[j + marker.length])) continue;
    return j;
  }
  return -1;
}

function renderInline(text, allowLinks, depth) {
  if (depth > MAX_DEPTH) return escapeHtml(text);
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < text.length && ESCAPABLE.includes(text[i + 1])) {
      out += escapeHtml(text[i + 1]);
      i += 2;
      continue;
    }
    if (ch === '[' && allowLinks && text[i - 1] !== '!') {
      const link = LINK.exec(text.slice(i));
      if (link && SAFE_URL.test(link[2])) {
        out += `<a href="${escapeHtml(link[2])}" target="_blank" rel="noopener noreferrer nofollow">${renderInline(link[1], false, depth + 1)}</a>`;
        i += link[0].length;
        continue;
      }
    }
    if (ch === '*' || ch === '_') {
      const double = text[i + 1] === ch;
      const marker = double ? ch + ch : ch;
      const start = i + marker.length;
      const opens = !isSpace(text[start]) && !(ch === '_' && isWordChar(text[i - 1]));
      const end = opens ? findClose(text, start, marker) : -1;
      if (end > start) {
        const tag = double ? 'strong' : 'em';
        out += `<${tag}>${renderInline(text.slice(start, end), allowLinks, depth + 1)}</${tag}>`;
        i = end + marker.length;
        continue;
      }
      // Not an emphasis: the marker is text (both characters of a double).
      out += escapeHtml(marker);
      i = start;
      continue;
    }
    out += escapeHtml(ch);
    i += 1;
  }
  return out;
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

  const inline = (parts) => parts.map((line) => renderInline(line, true, 0)).join('<br />');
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
