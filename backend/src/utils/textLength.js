/**
 * Length in characters as a person sees them: Unicode code points, so an
 * emoji counts once, not as its two UTF-16 units. The welcome message's
 * limit is counted this way on every write path (issue 2701), matching
 * express-validator's isLength and the admin editor.
 */
function codePointLength(text) {
  let length = 0;
  // eslint-disable-next-line no-unused-vars
  for (const _ of String(text)) length += 1;
  return length;
}

module.exports = { codePointLength };
