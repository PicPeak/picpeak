#!/usr/bin/env node
'use strict';

const path = require('path');

// Load .env if present (native / local runs); in containers env vars are already set.
try {
  // eslint-disable-next-line global-require
  require('dotenv').config({ path: path.join(__dirname, '../.env') });
} catch {
  // dotenv optional
}

const HELP_TEXT = `Usage: picpeak doctor [options]
       node scripts/doctor.js [options]

Run PicPeak deployment health diagnostics.

Options:
  --json       Output full JSON report
  --test-smtp  Actively connect and verify SMTP login (5s timeout)
  --no-color   Disable ANSI colors in terminal output
  --help, -h   Show this help message

Exit codes:
  0  All checks passed (warnings and skipped checks are allowed)
  1  One or more checks failed
`;

function parseArgs(argv) {
  const args = {
    json: false,
    testSmtp: false,
    noColor: Boolean(process.env.NO_COLOR) || !process.stdout.isTTY,
    help: false,
    unknown: [],
  };

  for (const arg of argv) {
    if (arg === '--json') args.json = true;
    else if (arg === '--test-smtp') args.testSmtp = true;
    else if (arg === '--no-color') args.noColor = true;
    else if (arg === '--help' || arg === '-h') args.help = true;
    else args.unknown.push(arg);
  }
  return args;
}

function colorize(text, code, enabled) {
  if (!enabled) return text;
  return `\x1b[${code}m${text}\x1b[0m`;
}

function formatBadge(status, useColor) {
  switch (status) {
  case 'pass':
    return colorize('[PASS]', '32;1', useColor);
  case 'warn':
    return colorize('[WARN]', '33;1', useColor);
  case 'fail':
    return colorize('[FAIL]', '31;1', useColor);
  case 'skip':
    return colorize('[SKIP]', '36;1', useColor);
  default:
    return `[${String(status).toUpperCase()}]`;
  }
}

function formatReport(report, { useColor }) {
  const lines = [];
  const header = `PicPeak Doctor (${report.mode} mode · ${report.runtime.platform}/${report.runtime.arch} · Node ${report.runtime.nodeVersion})`;
  lines.push(colorize(header, '1', useColor));
  lines.push('');

  for (const check of report.checks) {
    lines.push(`${formatBadge(check.status, useColor)} ${check.label}: ${check.summary}`);
    if (check.remediation && (check.status === 'warn' || check.status === 'fail' || check.status === 'skip')) {
      lines.push(`       ${colorize('Fix:', '33', useColor)} ${check.remediation}`);
    }
  }

  lines.push('');
  const { pass, warn, fail, skip } = report.summary;
  const overallLabel = report.status === 'fail'
    ? colorize('FAILED', '31;1', useColor)
    : report.status === 'warn'
      ? colorize('PASSED WITH WARNINGS', '33;1', useColor)
      : colorize('HEALTHY', '32;1', useColor);

  lines.push(`Summary: ${overallLabel} — ${pass} passed, ${warn} warning(s), ${fail} failed, ${skip} skipped`);
  return lines.join('\n');
}

async function runCli(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);

  if (args.help) {
    process.stdout.write(HELP_TEXT);
    return 0;
  }

  if (args.unknown.length > 0) {
    process.stderr.write(`Unknown option(s): ${args.unknown.join(', ')}\n\n${HELP_TEXT}`);
    return 1;
  }

  // Lazy-require after --help check so `--help` never initializes Knex or touches the DB.
  // eslint-disable-next-line global-require
  const { runDoctorChecks, redactSecrets } = require('../src/services/doctorService');
  // eslint-disable-next-line global-require
  const { db } = require('../src/database/db');

  try {
    const report = await runDoctorChecks({ testSmtp: args.testSmtp });

    if (args.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      process.stdout.write(`${formatReport(report, { useColor: !args.noColor })}\n`);
    }

    return report.summary.fail > 0 ? 1 : 0;
  } catch (err) {
    const safeMsg = redactSecrets(err?.message || String(err), process.env);
    if (args.json) {
      process.stdout.write(`${JSON.stringify({ status: 'fail', error: safeMsg }, null, 2)}\n`);
    } else {
      process.stderr.write(`PicPeak Doctor encountered an unexpected error: ${safeMsg}\n`);
    }
    return 1;
  } finally {
    try {
      await db.destroy();
    } catch {
      // Ignore cleanup errors on exit
    }
  }
}

if (require.main === module) {
  runCli().then((code) => {
    process.exit(code);
  });
}

module.exports = { parseArgs, formatReport, runCli };
