/**
 * Formatters for email content and other text transformations
 */

// HTML-escape user-supplied text so it can be safely embedded in an email
// HTML body. Used by formatWelcomeMessage so the resulting <br />-separated
// HTML is safe even when the message contains < or > characters.
function escapeHtml(text) {
  if (text === null || text === undefined) return '';
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Convert plain text line breaks to HTML line breaks
 * @param {string} text - The text to format
 * @returns {string} - Text with HTML line breaks
 */
function nl2br(text) {
  if (!text) return '';

  // Normalize line endings
  text = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  // Convert newlines to <br> tags
  return text
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0)
    .join('<br />');
}

/**
 * Format welcome message for email templates (issue 2701): the same
 * Markdown subset the gallery renders (utils/welcomeMarkdown), with every
 * character of the admin's text escaped. A message that is one paragraph
 * comes back as its bare <br />-joined lines, as it always did: the
 * templates wrap it in <p><em>…</em></p> themselves.
 * @param {string} message - The welcome message
 * @returns {string} - HTML
 */
function formatWelcomeMessage(message) {
  if (!message || message.trim() === '') {
    return '';
  }

  const { renderWelcomeMarkdown } = require('./welcomeMarkdown');
  const html = renderWelcomeMarkdown(message);
  const single = /^<p>((?:(?!<\/?p>).)*)<\/p>$/s.exec(html);
  return single ? single[1] : html;
}

module.exports = {
  escapeHtml,
  nl2br,
  formatWelcomeMessage
};
