/**
 * A source file's code without its comments, for the few tests that pin
 * where something is called: an assertion on it cannot pass on a comment
 * that merely mentions the name.
 */
const fs = require('fs');
const path = require('path');

function sourceCode(file) {
  return fs.readFileSync(path.join(__dirname, '../../src', file), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    // A line comment, not the // of a URL in a string.
    .replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
}

module.exports = { sourceCode };
