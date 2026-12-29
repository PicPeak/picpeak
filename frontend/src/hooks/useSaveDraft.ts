import { useCallback, useMemo, useState } from 'react';

/**
 * '' , null and undefined all mean "empty", and inputs write strings where
 * the record has numbers; none of that is an edit. Objects compare by
 * content, whatever the order of their keys.
 */
const canonical = (v: unknown): unknown => {
  if (v === null || v === undefined || v === '') return '';
  if (Array.isArray(v)) return v.map(canonical);
  if (typeof v === 'object') {
    return Object.entries(v)
      .map(([k, x]) => [k, canonical(x)] as const)
      .filter(([, x]) => x !== '')
      .sort(([a], [b]) => (a < b ? -1 : 1));
  }
  return String(v);
};
export const sameDraftValue = (a: unknown, b: unknown): boolean =>
  Object.is(a, b) || JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));

type Id = string | number | null;
interface State<T> { id: Id; seen: T | null; base: T | null; draft: T | null }

const keysOf = <T extends object>(o: T) => Object.keys(o) as (keyof T)[];

/** `next`, with the fields of `draft` that no longer match `from` kept (also
 *  one `next` does not have: a map may lack the entry the admin just set). */
function rebase<T extends object>(next: T, draft: T, from: T): T {
  const merged = { ...next };
  for (const k of keysOf({ ...next, ...draft })) if (!sameDraftValue(draft[k], from[k])) merged[k] = draft[k];
  return merged;
}

/**
 * The draft behind a SettingsSaveBar (UX.md › Settings vs actions).
 *
 * The draft follows the server per field: a refetch brings in what changed
 * elsewhere, and a field the admin has edited keeps the edit. Without that a
 * change made elsewhere would read as an unsaved edit here, and the next save
 * would undo it. Another `id` starts over.
 *
 * `edited` holds only the changed fields, which is what a save should send
 * where the endpoint takes a partial update. After the save, call
 * `markSaved(sent, server?)`: the draft takes the server's values (it may
 * normalise them), except where the admin typed on while the save ran.
 */
export function useSaveDraft<T extends object>(server: T | null | undefined, id: Id = null) {
  const [stored, setState] = useState<State<T>>(() => (
    { id, seen: server ?? null, base: server ?? null, draft: server ?? null }));

  // Adjusted while rendering, so no render shows a draft of the old record.
  let state = stored;
  // Object.is: the id of a broken link is NaN, which never equals itself.
  if (!Object.is(state.id, id)) {
    state = { id, seen: server ?? null, base: server ?? null, draft: server ?? null };
    setState(state);
  } else if (server && server !== state.seen && !(state.seen && sameDraftValue(server, state.seen))) {
    state = {
      id,
      seen: server,
      base: server,
      draft: state.draft && state.base ? rebase(server, state.draft, state.base) : server,
    };
    setState(state);
  }

  const { base, draft } = state;
  const edited = useMemo(() => {
    const changed: Partial<T> = {};
    if (base && draft) {
      for (const k of keysOf(draft)) if (!sameDraftValue(draft[k], base[k])) changed[k] = draft[k];
    }
    return changed;
  }, [base, draft]);

  const setDraft = useCallback((change: Partial<T> | ((current: T) => Partial<T>)) => {
    setState((s) => (s.draft
      ? { ...s, draft: { ...s.draft, ...(typeof change === 'function' ? change(s.draft) : change) } }
      : s));
  }, []);

  const discard = useCallback(() => setState((s) => ({ ...s, draft: s.base })), []);

  const markSaved = useCallback((sent: Partial<T>, saved?: T) => {
    setState((s) => {
      if (!s.base || !s.draft) return s;
      const next = saved ?? { ...s.base, ...sent };
      return { ...s, base: next, draft: rebase(next, s.draft, { ...s.base, ...sent }) };
    });
  }, []);

  return { draft, setDraft, edited, isDirty: Object.keys(edited).length > 0, discard, markSaved };
}
