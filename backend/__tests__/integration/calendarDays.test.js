'use strict';

/**
 * A calendar day is the same day on SQLite and on PostgreSQL, whatever time
 * zone the server runs in.
 *
 * node-pg reads a `date` as a Date at LOCAL midnight. Cutting the day from
 * its UTC form gives the day before east of Greenwich: the admin calendar,
 * the dashboard chart, the date in a billed-hours invoice line, a supplier
 * invoice's dates and the instalment dates counted from an event were all
 * one day early, and a scheduled invoice's due date was mistaken for one an
 * admin had set by hand. Other endpoints sent the Date as a UTC timestamp.
 *
 * Each zone runs helpers/calendarDaysProbe.js in a child process: the same
 * rows, read through the real routes and services. SQLite always runs; the
 * PostgreSQL half needs PICPEAK_PG_TEST_URL, e.g.
 *   PICPEAK_PG_TEST_URL="postgres://picpeak:pw@127.0.0.1:5432/picpeak_test" \
 *     npx jest __tests__/integration/calendarDays.test.js
 * (the helper creates and drops its own database, migrations included).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { promisify } = require('util');
const execFile = promisify(require('child_process').execFile);

// The helper runs the core migrations, so jest.config.js puts this suite in the
// `db` project, whose migration template the SQLite run copies.
const PROBE = path.join(__dirname, 'helpers', 'calendarDaysProbe.js');
const PG_URL = process.env.PICPEAK_PG_TEST_URL;

const EXPECTED = {
  calendar: { event: '2026-06-13', quote: '2026-06-14', contract: '2026-06-15', hours: '2026-06-16' },
  chart: [0], // days between the bar and the UTC day of the view
  eventList: ['2026-06-13', '2026-06-13'],
  event: '2026-06-13',
  boundDate: '2026-06-12', // written as a Date, which SQLite stores as a number
  v1List: ['2026-06-13', '2026-06-13'],
  v1: '2026-06-13',
  archiveList: ['2026-06-13'],
  archive: '2026-06-13',
  customerEvents: ['2026-06-13'],
  hourEntries: ['2026-06-16'],
  overview: { events: ['2026-06-13'], hours: ['2026-06-16'] },
  inbound: ['2026-06-17', '2026-07-17'],
  rebills: ['2026-06-17'],
  taxReport: [['incoming', '2026-06-17'], ['expense', '2026-06-18'], ['outgoing', '2026-06-19']],
  contractView: ['2026-05-02', '2026-05-30'],
  hoursLine: '2026-06-16 09:00–11:00 (2.00h)',
  // Net days from the send date, or `kept` for a due date set by hand.
  sent: { auto: 30, autoNoSchedule: 30, manual: 'kept', manualNextDay: 'kept' },
  // [issue date, due date, event date]: 10 days before and 5 after the event.
  plan: [['2036-06-03', '2036-07-03', '2036-06-13'], ['2036-06-18', '2036-07-18', '2036-06-13']],
  monthlyPlan: ['2036-09-01', '2036-10-01'],
  planOffsets: [-10, 5],
};

// West of UTC too: a day SQLite holds as epoch milliseconds shifts there.
const cases = [['sqlite3', 'Europe/Berlin'], ['sqlite3', 'America/New_York']];
if (PG_URL) cases.push(['pg', 'Europe/Berlin'], ['pg', 'America/New_York'], ['pg', 'Pacific/Auckland']);

describe.each(cases)('calendar days on %s with TZ=%s', (engine, zone) => {
  let out;
  beforeAll(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-calendar-days-'));
    try {
      const file = path.join(dir, 'out.json');
      await execFile(process.execPath, [PROBE, file], {
        env: { ...process.env, TZ: zone, PROBE_PG_URL: engine === 'pg' ? PG_URL : '' },
        maxBuffer: 16 * 1024 * 1024,
      }).catch((err) => {
        // execFile's message has the stderr but not how the child ended.
        throw new Error(`${err.message}\nexit code ${err.code}, signal ${err.signal}`);
      });
      out = JSON.parse(fs.readFileSync(file, 'utf8'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 120000);

  it('ran on that engine in that zone', () => {
    expect(out).toMatchObject({ engine, zone });
  });

  it.each(Object.keys(EXPECTED))('%s', (key) => {
    expect(out[key]).toEqual(EXPECTED[key]);
  });
});
