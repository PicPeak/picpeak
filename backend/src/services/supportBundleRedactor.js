'use strict';

const crypto = require('crypto');

const REDACTION_RULES = [
  { id: 'pem_private_key', description: 'PEM-encoded private keys' },
  { id: 'credentialed_uri', description: 'Connection strings and URLs containing embedded credentials' },
  { id: 'jwt', description: 'JSON Web Tokens (JWTs)' },
  { id: 'auth_header', description: 'Authorization, Cookie, Set-Cookie, and API-key headers/tokens' },
  { id: 'api_key_prefix', description: 'Known provider and PicPeak API keys, webhook secrets, and cloud access keys' },
  { id: 'hex_token', description: 'Long hexadecimal tokens (share links, reset codes, session tokens)' },
  { id: 'secret_assignment', description: 'Key/value assignments and query parameters for passwords, tokens, codes, secrets, and DSNs' },
  { id: 'email', description: 'Email addresses (pseudonymized per bundle)' },
  { id: 'ip_address', description: 'IPv4 and IPv6 addresses (pseudonymized per bundle)' },
  { id: 'url_or_domain', description: 'Hostnames and domains (pseudonymized per bundle, preserving technical tokens)' },
  { id: 'filesystem_path', description: 'Absolute and relative gallery filesystem paths (preserving <APP_ROOT>/src/... stack-trace suffixes)' },
  { id: 'media_filename', description: 'Photo, RAW, sidecar, and video filenames (pseudonymized per bundle)' },
  { id: 'extra_sensitive_term', description: 'Instance-specific identifiers (hostnames, studio/gallery/customer names)' },
  { id: 'sensitive_object_key', description: 'Structured object fields whose key name indicates sensitive material' },
];

const SAFE_TECHNICAL_DOMAINS = new Set([
  'node.js',
  'package.json',
  'error.log',
  'combined.log',
  'security.log',
  'knex_migrations',
  'picpeak.app',
  'github.com',
  'localhost',
]);

// Explicitly allowlisted non-secret config keys whose names happen to contain
// a sensitive substring (e.g. `session` in `security_session_timeout_minutes`).
const SAFE_NON_SECRET_KEYS = new Set([
  'security_session_timeout_minutes',
]);

const SENSITIVE_KEY_TOKENS = [
  'password',
  'passwd',
  'secret',
  'token',
  'apikey',
  'api_key',
  'authorization',
  'cookie',
  'private_key',
  'signing_key',
  'encryption_key',
  'smtp_pass',
  'client_secret',
  'access_key',
  'refresh_token',
  'session',
  'database_url',
  'connection_string',
  'dsn',
  'webhook_secret',
  'csrf',
  'bearer',
  'salt',
  'hash',
];

const PEM_BLOCK_RE = /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/g;
const PEM_HEADER_RE = /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----[^\r\n]*/g;
const CREDENTIALED_URI_RE = /(?:postgres(?:ql)?|mysql|mariadb|redis(?:s)?|amqp(?:s)?|mongodb(?:\+srv)?|smtp(?:s)?|https?):\/\/[^/\s:@]*:[^/\s@]+@[^\s"'<>]+/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const SET_COOKIE_HEADER_RE = /(?:\\?["'])?\bset-cookie(?:\\?["'])?\s*[:=]\s*[^\r\n]+/gi;
const AUTH_HEADER_RE = /(?:\\?["'])?\b(?:authorization|proxy-authorization|cookie|x-api-key|x-csrf-token|x-auth-token)(?:\\?["'])?\s*[:=]\s*(?:\\?"(?:[^"\\]|\\.)*\\?"|'(?:[^'\\]|\\.)*'|[^\r\n,;}\]]+)/gi;
const BEARER_BASIC_RE = /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;

const API_KEY_PREFIX_PATTERNS = [
  /\bpp_live_[A-Za-z0-9_-]{10,}\b/g,
  /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{10,}\b/g,
  /\bwhsec_[A-Za-z0-9]{10,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
];

const HEX_TOKEN_RE = /\b[a-f0-9]{32,}\b/gi;
const SECRET_ASSIGNMENT_RE = /((?:\\?["'])?\b[a-z0-9_.-]{0,64}(?:password|passwd|db[_-]?pass|smtp[_-]?pass|pass|pwd|secret|token|api[_-]?key|private[_-]?key|signing[_-]?key|encryption[_-]?key|database[_-]?url|connection[_-]?string|dsn|access[_-]?key|session[_-]?secret|session|csrf)(?:\\?["'])?)\s*([:=])\s*(\\"(?:[^"\\]|\\.)*\\"|"[^"]*"|'[^']*'|[^\s&,;}\]"]+)/gi;
const QUERY_SECRET_RE = /([?&](?:key|api_key|apikey|token|secret|password|auth|access_token|code)=)([^&\s"'<>]+)/gi;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const IPV4_RE = /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g;
// Matches full IPv6, compressed IPv6 (with ::), and IPv4-mapped IPv6 without matching HH:MM:SS timestamps.
const IPV6_RE = /(?:(?<![A-Za-z0-9:])::(?:ffff(?::0{1,4})?:)?(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?![A-Za-z0-9:])|(?<![A-Za-z0-9:])(?:[0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}(?![A-Za-z0-9:])|(?<![A-Za-z0-9:])(?:[0-9a-fA-F]{1,4}:){1,7}:(?![A-Za-z0-9:])|(?<![A-Za-z0-9:])::(?:[0-9a-fA-F]{1,4}:){0,5}[0-9a-fA-F]{1,4}(?![A-Za-z0-9:])|(?<![A-Za-z0-9:])(?:[0-9a-fA-F]{1,4}:){1,6}:[0-9a-fA-F]{1,4}(?![A-Za-z0-9:])|(?<![A-Za-z0-9:])(?:[0-9a-fA-F]{1,4}:){1,5}(?::[0-9a-fA-F]{1,4}){1,2}(?![A-Za-z0-9:])|(?<![A-Za-z0-9:])(?:[0-9a-fA-F]{1,4}:){1,4}(?::[0-9a-fA-F]{1,4}){1,3}(?![A-Za-z0-9:])|(?<![A-Za-z0-9:])(?:[0-9a-fA-F]{1,4}:){1,3}(?::[0-9a-fA-F]{1,4}){1,4}(?![A-Za-z0-9:])|(?<![A-Za-z0-9:])(?:[0-9a-fA-F]{1,4}:){1,2}(?::[0-9a-fA-F]{1,4}){1,5}(?![A-Za-z0-9:])|(?<![A-Za-z0-9:])[0-9a-fA-F]{1,4}:(?::[0-9a-fA-F]{1,4}){1,6}(?![A-Za-z0-9:]))/gi;

const URL_HOST_RE = /\b((?:https?|wss?|postgres(?:ql)?|mysql|mariadb|redis(?:s)?|amqp(?:s)?|mongodb(?:\+srv)?|smtp(?:s)?|s3|ftp):\/\/)([A-Za-z0-9.-]+)(:\d+)?/gi;
const DOMAIN_RE = /\b(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+(?:com|org|net|io|co|app|dev|cloud|de|uk|fr|nl|es|it|eu|ch|at|ca|au|us|ie|se|no|dk|pl|jp|nz|ai|be|pt|br|fi|cz|sk|si|ru|info|biz|me|studio|photo|photography|gallery|media|agency|pro|xyz|site|online|wedding|events|pictures|digital|design|tech|example|test|local|internal|lan|home|corp|localdomain)\b/gi;

const UNIX_PATH_RE = /(^|[\s"'`([:=])(\/(?:home|var|data|opt|app|etc|mnt|srv|Users|tmp|storage|uploads|backups|volume\d*|root|usr|run|Volumes)\/[^\s"'`)\],;]+)/g;
const RELATIVE_GALLERY_PATH_RE = /(^|[\s"'`([:=])(events\/(?:active|archived|trash|drafts)\/[^\s"'`)\],;]+)/gi;
const WIN_PATH_RE = /\b([A-Za-z]:\\[^\s"'`)\],;]+)/g;
const MEDIA_FILENAME_RE = /\b[A-Za-z0-9][A-Za-z0-9._-]{1,}\.(?:jpe?g|png|webp|heic|heif|avif|gif|tiff?|raw|cr2|cr3|nef|arw|dng|orf|rw2|raf|xmp|mp4|mov|m4v|pdf)\b/gi;

const TERM_CHUNK_SIZE = 500;

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isSensitiveKey(keyName) {
  if (!keyName || typeof keyName !== 'string') return false;
  const lower = keyName.toLowerCase();
  if (SAFE_NON_SECRET_KEYS.has(lower)) return false;
  return SENSITIVE_KEY_TOKENS.some((tok) => lower.includes(tok));
}

function isSafeDomain(host) {
  const lower = String(host || '').toLowerCase();
  if (SAFE_TECHNICAL_DOMAINS.has(lower)) return true;
  if (lower.endsWith('.picpeak.app') || lower.endsWith('.github.com')) return true;
  return false;
}

/**
 * Scans serialized text for residual raw secrets that should never leave the host.
 * Returns an array of violated rule IDs (empty array = clean).
 */
function scanForResidualSecrets(text, { allowManifestSha256 = false } = {}) {
  if (typeof text !== 'string' || text.length === 0) return [];
  const violations = [];
  if (/-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/.test(text)) {
    violations.push('pem_private_key');
  }
  if (/(?:postgres(?:ql)?|mysql|mariadb|redis(?:s)?|amqp(?:s)?|mongodb(?:\+srv)?|smtp(?:s)?|https?):\/\/[^/\s:@]*:[^/\s@]+@[^\s"'<>]+/i.test(text)) {
    violations.push('credentialed_uri');
  }
  if (/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/.test(text)) {
    violations.push('jwt');
  }
  if (/\b(?:Bearer|Basic)\s+(?!\[REDACTED_)[A-Za-z0-9._~+/=-]{8,}/i.test(text)) {
    violations.push('auth_header');
  }
  if (/(?:^|[\s{,"'])(?:authorization|proxy-authorization|set-cookie|cookie|x-api-key)(?:\\?["'])?\s*:\s*(?!\\?"?\[REDACTED_)/i.test(text)) {
    violations.push('auth_header');
  }
  for (const pattern of API_KEY_PREFIX_PATTERNS) {
    pattern.lastIndex = 0;
    if (pattern.test(text)) {
      violations.push('api_key_prefix');
      break;
    }
  }
  if (/[?&](?:key|api_key|apikey|token|secret|password|auth|access_token|code)=(?!\[REDACTED_)[^&\s"'<>]+/i.test(text)) {
    violations.push('secret_assignment');
  }
  const hexScanText = allowManifestSha256
    ? text.replace(/"sha256"\s*:\s*"[a-f0-9]{64}"/gi, '"sha256": "<manifest-digest>"')
    : text;
  if (/\b[a-f0-9]{32,}\b/i.test(hexScanText)) {
    violations.push('hex_token');
  }
  return [...new Set(violations)];
}

function compileAlternationChunks(items, flags, { wordBoundary = false } = {}) {
  const regexes = [];
  const effectiveFlags = wordBoundary && !flags.includes('u') ? `${flags}u` : flags;
  for (let i = 0; i < items.length; i += TERM_CHUNK_SIZE) {
    const chunk = items.slice(i, i + TERM_CHUNK_SIZE).map(escapeRegExp);
    if (chunk.length > 0) {
      const alternation = chunk.join('|');
      const pattern = wordBoundary
        ? `(?<![\\p{L}\\p{N}])(?:${alternation})(?![\\p{L}\\p{N}])`
        : alternation;
      regexes.push(new RegExp(pattern, effectiveFlags));
    }
  }
  return regexes;
}

function createRedactor({ extraSensitiveTerms = [], extraSecretValues = [], salt = null } = {}) {
  const ephemeralSalt = salt
    ? (Buffer.isBuffer(salt) ? salt : Buffer.from(String(salt), 'utf8'))
    : crypto.randomBytes(32);

  let totalRedactions = 0;
  const byRule = {};

  function record(ruleId, count = 1) {
    if (count <= 0) return;
    totalRedactions += count;
    byRule[ruleId] = (byRule[ruleId] || 0) + count;
  }

  function pseudonym(kind, rawValue) {
    const digest = crypto
      .createHmac('sha256', ephemeralSalt)
      .update(`${kind}:${String(rawValue).trim().toLowerCase()}`)
      .digest('hex')
      .slice(0, 6);
    return `[REDACTED_${kind}:${digest}]`;
  }

  // Deduplicate and sort literal secret values longest-first (length >= 8).
  const seenSecrets = new Set();
  const secretMatchers = [];
  for (const raw of extraSecretValues || []) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (trimmed.length < 8) continue;
    if (seenSecrets.has(trimmed)) continue;
    if (trimmed.includes('REDACTED_')) continue;
    seenSecrets.add(trimmed);
    secretMatchers.push(trimmed);
  }
  secretMatchers.sort((a, b) => b.length - a.length);
  const compiledSecretMatchers = compileAlternationChunks(secretMatchers, 'g');

  // Deduplicate and sort instance-specific terms longest-first (length >= 3).
  const seenTerms = new Set();
  const compiledTerms = [];
  for (const raw of extraSensitiveTerms || []) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (trimmed.length < 3) continue;
    const lower = trimmed.toLowerCase();
    if (seenTerms.has(lower)) continue;
    if (SAFE_TECHNICAL_DOMAINS.has(lower)) continue;
    if (lower.includes('redacted')) continue;
    seenTerms.add(lower);
    compiledTerms.push(trimmed);
  }
  compiledTerms.sort((a, b) => b.length - a.length);
  const termChunkRegexes = compileAlternationChunks(compiledTerms, 'gi', { wordBoundary: true });

  function redactString(input) {
    if (typeof input !== 'string' || input.length === 0) return input;
    let out = input;

    // 0. Literal environment secret values (if seeded)
    for (const regex of compiledSecretMatchers) {
      out = out.replace(regex, () => {
        record('secret_assignment');
        return '[REDACTED_SECRET]';
      });
    }

    // 1. PEM / PGP private keys (full blocks and any truncated headers)
    out = out.replace(PEM_BLOCK_RE, () => {
      record('pem_private_key');
      return '[REDACTED_SECRET]';
    });
    out = out.replace(PEM_HEADER_RE, () => {
      record('pem_private_key');
      return '[REDACTED_SECRET]';
    });

    // 2. Connection strings with embedded credentials
    out = out.replace(CREDENTIALED_URI_RE, () => {
      record('credentialed_uri');
      return '[REDACTED_SECRET]';
    });

    // 3. JWTs
    out = out.replace(JWT_RE, () => {
      record('jwt');
      return '[REDACTED_SECRET]';
    });

    // 4. Auth / Cookie headers and Bearer / Basic tokens
    out = out.replace(SET_COOKIE_HEADER_RE, () => {
      record('auth_header');
      return '[REDACTED_SECRET]';
    });
    out = out.replace(AUTH_HEADER_RE, (full) => {
      if (full.includes('[REDACTED_SECRET]')) return full;
      record('auth_header');
      return '[REDACTED_SECRET]';
    });
    out = out.replace(BEARER_BASIC_RE, () => {
      record('auth_header');
      return '[REDACTED_SECRET]';
    });

    // 5. Common provider and PicPeak API key prefixes + long hex tokens
    for (const pattern of API_KEY_PREFIX_PATTERNS) {
      out = out.replace(pattern, () => {
        record('api_key_prefix');
        return '[REDACTED_SECRET]';
      });
    }
    out = out.replace(HEX_TOKEN_RE, () => {
      record('hex_token');
      return '[REDACTED_SECRET]';
    });

    // 6. Query-param and key=value / quoted JSON secret assignments
    out = out.replace(QUERY_SECRET_RE, (full, prefix, val) => {
      if (val.startsWith('[REDACTED_')) return full;
      record('secret_assignment');
      return `${prefix}[REDACTED_SECRET]`;
    });
    out = out.replace(SECRET_ASSIGNMENT_RE, (full, key, sep, val) => {
      if (
        val === '[REDACTED_SECRET]'
        || val === '"[REDACTED_SECRET]"'
        || val === '\'[REDACTED_SECRET]\''
        || val === '\\"[REDACTED_SECRET]\\"'
      ) {
        return full;
      }
      record('secret_assignment');
      const isEscapedQuoted = val.startsWith('\\"') && val.endsWith('\\"');
      const isDoubleQuoted = !isEscapedQuoted && val.startsWith('"') && val.endsWith('"');
      const isSingleQuoted = val.startsWith('\'') && val.endsWith('\'');
      const replacement = isEscapedQuoted
        ? '\\"[REDACTED_SECRET]\\"'
        : isDoubleQuoted
          ? '"[REDACTED_SECRET]"'
          : isSingleQuoted
            ? '\'[REDACTED_SECRET]\''
            : '[REDACTED_SECRET]';
      return `${key}${sep}${replacement}`;
    });

    // 7. Email addresses
    out = out.replace(EMAIL_RE, (match) => {
      record('email');
      return pseudonym('EMAIL', match);
    });

    // 8. IPv6 first (including ::ffff:x.x.x.x), then IPv4
    out = out.replace(IPV6_RE, (match) => {
      record('ip_address');
      return pseudonym('IP', match);
    });
    out = out.replace(IPV4_RE, (match) => {
      record('ip_address');
      return pseudonym('IP', match);
    });

    // 9. URLs and hostnames/domains
    out = out.replace(URL_HOST_RE, (full, scheme, host, port) => {
      if (isSafeDomain(host)) return full;
      if (host.startsWith('[REDACTED_')) return full;
      record('url_or_domain');
      return `${scheme}${pseudonym('DOMAIN', host)}${port || ''}`;
    });
    out = out.replace(DOMAIN_RE, (match) => {
      if (isSafeDomain(match)) return match;
      record('url_or_domain');
      return pseudonym('DOMAIN', match);
    });

    // 10. Absolute and relative gallery filesystem paths
    out = out.replace(UNIX_PATH_RE, (full, prefix, rawPath) => {
      record('filesystem_path');
      const srcIdx = rawPath.indexOf('/backend/src/');
      if (srcIdx !== -1) {
        return `${prefix}<APP_ROOT>${rawPath.slice(srcIdx + '/backend'.length)}`;
      }
      const shortSrcIdx = rawPath.indexOf('/src/');
      if (shortSrcIdx !== -1 && (rawPath.startsWith('/app/') || rawPath.includes('/picpeak/'))) {
        return `${prefix}<APP_ROOT>${rawPath.slice(shortSrcIdx)}`;
      }
      return `${prefix}${pseudonym('PATH', rawPath)}`;
    });
    out = out.replace(RELATIVE_GALLERY_PATH_RE, (full, prefix, rawPath) => {
      record('filesystem_path');
      return `${prefix}${pseudonym('PATH', rawPath)}`;
    });
    out = out.replace(WIN_PATH_RE, (rawPath) => {
      record('filesystem_path');
      return pseudonym('PATH', rawPath);
    });

    // 11. Upload/photo/RAW/sidecar/document filenames
    out = out.replace(MEDIA_FILENAME_RE, (match) => {
      record('media_filename');
      return pseudonym('FILE', match);
    });

    // 12. Dynamic instance-specific terms (compiled alternation chunks)
    for (const regex of termChunkRegexes) {
      out = out.replace(regex, (match) => {
        record('extra_sensitive_term');
        return pseudonym('ENTITY', match);
      });
    }

    return out;
  }

  function redactValue(value, keyName = null, seen = new WeakSet()) {
    if (keyName && isSensitiveKey(keyName)) {
      record('sensitive_object_key');
      return '[REDACTED_SECRET]';
    }
    if (value === null || value === undefined) return value;
    if (typeof value === 'string') return redactString(value);
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    if (value instanceof Date) return value.toISOString();
    if (Array.isArray(value)) {
      if (seen.has(value)) return '[CIRCULAR]';
      seen.add(value);
      const result = value.map((item) => redactValue(item, null, seen));
      seen.delete(value);
      return result;
    }
    if (typeof value === 'object') {
      if (seen.has(value)) return '[CIRCULAR]';
      seen.add(value);
      const out = {};
      for (const [k, v] of Object.entries(value)) {
        const safeKey = redactString(k);
        out[safeKey] = redactValue(v, k, seen);
      }
      seen.delete(value);
      return out;
    }
    return String(value);
  }

  function getStats() {
    return {
      totalRedactions,
      byRule: { ...byRule },
    };
  }

  return {
    redactString,
    redactValue,
    scanForResidualSecrets,
    getStats,
  };
}

module.exports = {
  REDACTION_RULES,
  isSensitiveKey,
  createRedactor,
  scanForResidualSecrets,
};
