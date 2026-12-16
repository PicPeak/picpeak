'use strict';

const { parseBusyEvents, buildBookingIcs } = require('../../src/services/calendarSync/ics');

describe('calendarSync/ics RFC 5545 parser & serializer', () => {
  const rangeStart = new Date('2026-12-20T00:00:00Z');
  const rangeEnd = new Date('2026-12-27T00:00:00Z');

  it('extracts UTC, TZID, all-day, and DURATION events while hiding event metadata', () => {
    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:utc-1',
      'SUMMARY:Secret Medical Appointment',
      'DESCRIPTION:Private details',
      'DTSTART:20261221T100000Z',
      'DTEND:20261221T113000Z',
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      'TRIGGER:-PT15M',
      'DURATION:PT5M',
      'END:VALARM',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:tzid-1',
      'DTSTART;TZID=Europe/Berlin:20261222T140000',
      'DURATION:PT2H',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:allday-1',
      'DTSTART;VALUE=DATE:20261223',
      'DTEND;VALUE=DATE:20261224',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:free-event',
      'DTSTART:20261224T090000Z',
      'DTEND:20261224T100000Z',
      'TRANSP:TRANSPARENT',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:cancelled-event',
      'DTSTART:20261224T110000Z',
      'DTEND:20261224T120000Z',
      'STATUS:CANCELLED',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const busy = parseBusyEvents(ics, { rangeStart, rangeEnd, fallbackTimezone: 'Europe/London' });
    expect(busy).toEqual([
      {
        uid: 'utc-1',
        start: Date.parse('2026-12-21T10:00:00Z'),
        end: Date.parse('2026-12-21T11:30:00Z'),
      },
      {
        uid: 'tzid-1',
        // Europe/Berlin in December is UTC+1
        start: Date.parse('2026-12-22T13:00:00Z'),
        end: Date.parse('2026-12-22T15:00:00Z'),
      },
      {
        uid: 'allday-1',
        start: Date.parse('2026-12-23T00:00:00Z'),
        end: Date.parse('2026-12-24T00:00:00Z'),
      },
    ]);
    // Privacy: never exposes summary or description.
    expect(JSON.stringify(busy)).not.toContain('Secret Medical');
    expect(JSON.stringify(busy)).not.toContain('Private details');
  });

  it('expands WEEKLY RRULE with BYDAY, honors EXDATE, and respects RECURRENCE-ID overrides', () => {
    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:weekly-standup',
      'DTSTART:20261214T090000Z',
      'DTEND:20261214T100000Z',
      'RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR',
      'EXDATE:20261223T090000Z',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:weekly-standup',
      'RECURRENCE-ID:20261225T090000Z',
      'DTSTART:20261225T140000Z',
      'DTEND:20261225T150000Z',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const busy = parseBusyEvents(ics, { rangeStart, rangeEnd, fallbackTimezone: 'UTC' });
    // Dec 21 (Mon 09:00), Dec 23 (Wed excluded by EXDATE), Dec 25 (Fri moved to 14:00 by RECURRENCE-ID).
    expect(busy).toEqual([
      {
        uid: 'weekly-standup',
        start: Date.parse('2026-12-21T09:00:00Z'),
        end: Date.parse('2026-12-21T10:00:00Z'),
      },
      {
        uid: 'weekly-standup',
        start: Date.parse('2026-12-25T14:00:00Z'),
        end: Date.parse('2026-12-25T15:00:00Z'),
      },
    ]);
  });

  it('serializes a booking VEVENT that round-trips cleanly through parseBusyEvents', () => {
    const ics = buildBookingIcs({
      uid: 'picpeak-booking-42-ABCD123456@picpeak',
      summary: 'Wedding Shoot — Claire, Davies; Co.',
      description: 'Line 1\nLine 2',
      startsAt: new Date('2026-12-21T13:00:00Z'),
      endsAt: new Date('2026-12-21T15:00:00Z'),
      status: 'CONFIRMED',
      bookingId: 42,
      reference: 'ABCD123456',
    });

    expect(ics).toContain('BEGIN:VCALENDAR');
    expect(ics).toContain('STATUS:CONFIRMED');
    expect(ics).toContain('TRANSP:OPAQUE');
    expect(ics).toContain('X-PICPEAK-BOOKING-ID:42');
    expect(ics).toContain('SUMMARY:Wedding Shoot — Claire\\, Davies\\; Co.');

    const parsed = parseBusyEvents(ics, { rangeStart, rangeEnd });
    expect(parsed).toEqual([
      {
        uid: 'picpeak-booking-42-ABCD123456@picpeak',
        start: Date.parse('2026-12-21T13:00:00Z'),
        end: Date.parse('2026-12-21T15:00:00Z'),
      },
    ]);
  });
});
