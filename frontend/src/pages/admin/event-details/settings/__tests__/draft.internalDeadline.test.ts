/**
 * The internal deadline (migration 423) in the settings draft: read as the
 * stored day, sent as a bare day, cleared as null, in the General section.
 */
import { describe, expect, it } from 'vitest';
import type { Event } from '../../../../../types';
import { dirtySections, eventFieldsFromEvent, eventUpdatePayload } from '../draft';

const t = (_key: string, fallback: string) => fallback;
const branding = { headerStyle: 'standard' as const, primaryColor: '#222222' };
const event = (fields: Partial<Event>) => ({
  id: 1, slug: 'g', event_type: 'wedding', event_name: 'G', event_date: '2026-06-14', source_mode: 'managed', ...fields,
}) as unknown as Event;

describe('internal_deadline in the settings draft', () => {
  it('reads the stored day, or empty', () => {
    expect(eventFieldsFromEvent(event({ internal_deadline: '2027-03-14' }), branding).internal_deadline).toBe('2027-03-14');
    expect(eventFieldsFromEvent(event({ internal_deadline: null }), branding).internal_deadline).toBe('');
    expect(eventFieldsFromEvent(event({}), branding).internal_deadline).toBe('');
  });

  it('sends a bare day when set, null when cleared, and nothing when untouched', () => {
    const none = eventFieldsFromEvent(event({}), branding);
    expect(eventUpdatePayload({ ...none, internal_deadline: '2027-03-14' }, none, t)).toEqual({ internal_deadline: '2027-03-14' });
    const set = eventFieldsFromEvent(event({ internal_deadline: '2027-03-14' }), branding);
    expect(eventUpdatePayload({ ...set, internal_deadline: '' }, set, t)).toEqual({ internal_deadline: null });
    expect(eventUpdatePayload({ ...set, welcome_message: 'Hi' }, set, t)).toEqual({ welcome_message: 'Hi' });
  });

  it('marks the General section as changed', () => {
    const base = eventFieldsFromEvent(event({}), branding);
    const wrap = (f: typeof base) => ({ event: f }) as unknown as Parameters<typeof dirtySections>[0];
    expect([...dirtySections(wrap({ ...base, internal_deadline: '2027-03-14' }), wrap(base))]).toEqual(['general']);
  });
});
