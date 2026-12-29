import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { sameDraftValue, useSaveDraft } from '../useSaveDraft';

type Rec = Record<string, unknown>;
const setup = (server: Rec | null, id: string | number = 1) => renderHook(
  (p: { server: Rec | null; id: string | number }) => useSaveDraft<Rec>(p.server, p.id),
  { initialProps: { server, id } },
);

describe('sameDraftValue', () => {
  it('treats empty values, number strings and key order as no change', () => {
    expect(sameDraftValue('', null)).toBe(true);
    expect(sameDraftValue(undefined, '')).toBe(true);
    expect(sameDraftValue('30', 30)).toBe(true);
    expect(sameDraftValue({ a: 1, b: 2 }, { b: 2, a: 1 })).toBe(true);
  });
  it('still sees real changes', () => {
    expect(sameDraftValue(false, null)).toBe(false);
    expect(sameDraftValue(0, '')).toBe(false);
    expect(sameDraftValue([1, 2], [2, 1])).toBe(false);
    expect(sameDraftValue({ a: { b: 1 } }, { a: { b: 2 } })).toBe(false);
  });
});

describe('useSaveDraft', () => {
  it('lists only the changed fields, and discard empties the list', () => {
    const { result } = setup({ a: 1, b: 2 });
    expect(result.current.isDirty).toBe(false);
    act(() => result.current.setDraft({ b: 3 }));
    expect(result.current.edited).toEqual({ b: 3 });
    act(() => result.current.discard());
    expect(result.current.isDirty).toBe(false);
    expect(result.current.draft).toEqual({ a: 1, b: 2 });
  });

  it('takes a refetched value for an untouched field and keeps the edit', () => {
    const { result, rerender } = setup({ a: 1, b: 2 });
    act(() => result.current.setDraft({ b: 3 }));
    rerender({ server: { a: 9, b: 8 }, id: 1 });
    expect(result.current.draft).toEqual({ a: 9, b: 3 });
    expect(result.current.edited).toEqual({ b: 3 });
  });

  it('keeps an added entry the server does not have, and drops one it removed', () => {
    const { result, rerender } = setup({ gone: 'x' });
    act(() => result.current.setDraft({ added: 'y' }));
    rerender({ server: { other: 'z' }, id: 1 });
    expect(result.current.draft).toEqual({ other: 'z', added: 'y' });
  });

  it('is clean after a save, also while the query still holds the old record', () => {
    const old = { a: 1 };
    const { result, rerender } = setup(old);
    act(() => result.current.setDraft({ a: 2 }));
    act(() => result.current.markSaved({ a: 2 }));
    rerender({ server: { ...old }, id: 1 });
    expect(result.current.isDirty).toBe(false);
    expect(result.current.draft).toEqual({ a: 2 });
  });

  it('takes the normalised value, except where the admin typed on', () => {
    const { result } = setup({ email: 'a', city: 'b' });
    act(() => result.current.setDraft({ email: 'X' }));
    act(() => result.current.setDraft({ city: 'typed on' }));
    act(() => result.current.markSaved({ email: 'X' }, { email: 'x', city: 'b' }));
    expect(result.current.draft).toEqual({ email: 'x', city: 'typed on' });
    expect(result.current.edited).toEqual({ city: 'typed on' });
  });

  it('settles for the NaN id of a broken link', () => {
    const { result } = setup(null, NaN);
    expect(result.current.draft).toBeNull();
  });

  it('starts over for another record, also while that one loads', () => {
    const { result, rerender } = setup({ a: 1 });
    act(() => result.current.setDraft({ a: 2 }));
    rerender({ server: null, id: 2 });
    expect(result.current.draft).toBeNull();
    expect(result.current.isDirty).toBe(false);
    rerender({ server: { a: 5 }, id: 2 });
    expect(result.current.draft).toEqual({ a: 5 });
  });
});
