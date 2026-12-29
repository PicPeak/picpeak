import { describe, expect, it } from 'vitest';
import type { AdminLayouts } from '../../../../services/adminLayout.service';
import { changedLayout, mergeEntries, moveEntry, parsePin, pinId, resolveLayout, setHidden, togglePin, visibleItems } from '../layout';

const ids = (entries: { id: string }[]) => entries.map((entry) => entry.id);
const known = { main: ['dashboard', 'sharing', 'clients', 'settings'], sections: { clients: ['accounts', 'quotes'] }, dashboard: ['a', 'b', 'c'] };

describe('mergeEntries', () => {
  it('is the built-in order without a saved list', () => {
    expect(mergeEntries(['a', 'b'], undefined)).toEqual([{ id: 'a' }, { id: 'b' }]);
  });
  it('prefers the saved list over the default', () => {
    expect(ids(mergeEntries(['a', 'b'], [{ id: 'b' }, { id: 'a' }], [{ id: 'a' }, { id: 'b' }]))).toEqual(['b', 'a']);
  });
  it('puts an item a later version brings after its built-in predecessor', () => {
    expect(ids(mergeEntries(['a', 'new', 'b'], [{ id: 'b' }, { id: 'a' }]))).toEqual(['b', 'a', 'new']);
    expect(ids(mergeEntries(['new', 'a', 'b'], [{ id: 'b' }, { id: 'a' }]))).toEqual(['new', 'b', 'a']);
  });
  it('hides a new item the default hides', () => {
    expect(mergeEntries(['a', 'new'], [{ id: 'a' }], [{ id: 'new', hidden: true }])).toEqual([{ id: 'a' }, { id: 'new', hidden: true }]);
  });
  it('keeps an item that is out of reach, so it returns to its place', () => {
    const entries = mergeEntries(['a', 'b'], [{ id: 'a' }, { id: 'gone' }, { id: 'b' }]);
    expect(ids(entries)).toEqual(['a', 'gone', 'b']);
    expect(visibleItems(['a', 'b'], (id) => id, entries)).toEqual(['a', 'b']);
  });
  it('never hides Settings', () => {
    expect(mergeEntries(['settings'], [{ id: 'settings', hidden: true }])).toEqual([{ id: 'settings' }]);
  });
});

describe('editing', () => {
  it('moves an entry to the place of another', () => {
    const list = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    expect(ids(moveEntry(list, 'a', 'c'))).toEqual(['b', 'c', 'a']);
    expect(ids(moveEntry(list, 'c', 'a'))).toEqual(['c', 'a', 'b']);
    expect(moveEntry(list, 'a', 'nope')).toBe(list);
  });
  it('pins a page below its section and takes it out again', () => {
    const main = [{ id: 'dashboard' }, { id: 'clients' }, { id: 'settings' }];
    const pinned = togglePin(main, 'clients', 'quotes');
    expect(ids(pinned)).toEqual(['dashboard', 'clients', 'page:clients.quotes', 'settings']);
    expect(togglePin(pinned, 'clients', 'quotes')).toEqual(main);
    expect(parsePin(pinId('clients', 'tax-report'))).toEqual({ section: 'clients', page: 'tax-report' });
    expect(parsePin('clients')).toBeNull();
  });
});

describe('what is saved', () => {
  const layouts: AdminLayouts = { own: null, default: { dashboard: [{ id: 'c' }, { id: 'a', hidden: true }, { id: 'b' }] } };

  it('starts an admin without a layout from the default', () => {
    const lists = resolveLayout(known, layouts);
    expect(lists.dashboard).toEqual(layouts.default!.dashboard);
    expect(ids(lists.main)).toEqual(known.main);
  });
  it('saves only the lists that changed, so the rest keeps following the default', () => {
    const before = resolveLayout(known, layouts);
    const after = { ...before, main: setHidden(before.main, 'sharing', true) };
    expect(changedLayout(before, after)).toEqual({
      main: [{ id: 'dashboard' }, { id: 'sharing', hidden: true }, { id: 'clients' }, { id: 'settings' }],
    });
    expect(changedLayout(before, before)).toBeNull();
  });
  it('sends the one section that changed', () => {
    const own = { main: [{ id: 'settings' }], sections: { accounting: [{ id: 'inbox' }] } };
    const before = resolveLayout(known, { own, default: null });
    const after = { ...before, sections: { ...before.sections, clients: [{ id: 'quotes' }, { id: 'accounts' }] } };
    expect(changedLayout(before, after)).toEqual({
      sections: { clients: [{ id: 'quotes' }, { id: 'accounts' }] },
    });
  });
});
