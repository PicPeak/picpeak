'use strict';

/**
 * Irish VAT registration numbers (Revenue.ie Modulo 23 check-letter rules).
 *
 * Accepted formats (optional leading "IE" prefix, spaces/dots/hyphens ignored):
 *   1. Modern 9-char (post-2013): 7 digits + check letter + A–I (or legacy W)
 *      e.g. IE1234567FA
 *   2. Standard 8-char: 7 digits + check letter, e.g. IE1234567X
 *   3. Old pre-1978 8-char: 1 digit + [A-Z+*] + 5 digits + check letter
 *      e.g. IE8Z49289F
 *
 * Check-letter alphabet: remainder 0 -> 'W', 1..22 -> 'A'..'V'.
 */

const CHECK_LETTERS = 'WABCDEFGHIJKLMNOPQRSTUV';

function compact(value) {
  return String(value || '').replace(/[\s.-]/g, '').toUpperCase().replace(/^IE/, '');
}

function expectedCheckLetter(sevenDigits, extraLetter = '') {
  let sum = 0;
  for (let i = 0; i < 7; i += 1) {
    sum += Number(sevenDigits[i]) * (8 - i);
  }
  if (extraLetter && extraLetter !== 'W') {
    sum += (extraLetter.charCodeAt(0) - 64) * 9;
  }
  return CHECK_LETTERS[sum % 23];
}

/** Is `value` a well-formed Irish VAT registration number? */
function isValidIeVatNumber(value) {
  const v = compact(value);
  // 1. Modern 9-char (7 digits + check letter + A-I or legacy W) or 8-char (7 digits + check letter)
  const modern = /^(\d{7})([A-W])([A-IW])?$/.exec(v);
  if (modern) {
    const [, digits, check, suffix = ''] = modern;
    if (digits === '0000000') return false;
    return check === expectedCheckLetter(digits, suffix);
  }
  // 2. Old pre-1978 format: 1 digit + [A-Z+*] + 5 digits + check letter
  const legacy = /^(\d)[A-Z+*](\d{5})([A-W])$/.exec(v);
  if (legacy) {
    const [, first, rest, check] = legacy;
    const rearranged = `0${rest}${first}`;
    if (rearranged === '0000000') return false;
    return check === expectedCheckLetter(rearranged);
  }
  return false;
}

module.exports = { isValidIeVatNumber };
