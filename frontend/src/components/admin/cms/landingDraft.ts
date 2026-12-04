/**
 * The landing editor's form state: the last values known to be stored
 * (`server`) and the admin's `draft`. A field is changed while the draft
 * differs from the server value. Changed fields are never overwritten from
 * outside; untouched fields follow the server.
 */
export interface LandingValues { enabled: boolean; html: string; css: string }
export interface LandingState { server: LandingValues | null; draft: LandingValues }

const FIELDS = ['enabled', 'html', 'css'] as const;
export type LandingField = typeof FIELDS[number];

export const INITIAL_LANDING: LandingState = { server: null, draft: { enabled: false, html: '', css: '' } };

/** The settings arrived (first load or any refetch). */
export function hydrateDraft(state: LandingState, server: LandingValues): LandingState {
  const draft = { ...state.draft };
  for (const field of FIELDS) {
    if (!state.server || state.draft[field] === state.server[field]) (draft as Record<LandingField, unknown>)[field] = server[field];
  }
  return { server, draft };
}

export function editDraft<F extends LandingField>(state: LandingState, field: F, value: LandingValues[F]): LandingState {
  return { ...state, draft: { ...state.draft, [field]: value } };
}

/**
 * A save went through: `stored` is what the server keeps of `sent`. Fields
 * still holding what was sent take the stored value; a field typed into
 * while the save was on its way keeps the newer edit.
 */
export function savedDraft(state: LandingState, sent: LandingValues, stored: LandingValues): LandingState {
  const draft = { ...state.draft };
  for (const field of FIELDS) {
    if (state.draft[field] === sent[field]) (draft as Record<LandingField, unknown>)[field] = stored[field];
  }
  return { server: stored, draft };
}

/**
 * A reset to the default template went through (it stores HTML and CSS).
 * Like a save: fields still holding their value from when the reset started
 * take the template; a field typed into meanwhile keeps the newer edit.
 */
export function resetDraft(state: LandingState, atStart: LandingValues, template: { html: string; css: string }): LandingState {
  const base = state.server ?? atStart;
  return savedDraft(state, { ...base, html: atStart.html, css: atStart.css }, { ...base, ...template });
}

export function dirtyFields(state: LandingState): LandingField[] {
  const { server } = state;
  return server ? FIELDS.filter((field) => state.draft[field] !== server[field]) : [];
}

/** The changed fields, as a save sends them (only what changed, UX.md § 6). */
export function changedValues(state: LandingState): Partial<LandingValues> {
  const out: Partial<LandingValues> = {};
  for (const field of dirtyFields(state)) (out as Record<LandingField, unknown>)[field] = state.draft[field];
  return out;
}

export function discardDraft(state: LandingState): LandingState {
  return state.server ? { ...state, draft: { ...state.server } } : state;
}
