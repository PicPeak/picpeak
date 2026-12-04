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

export function dirtyFields(state: LandingState): LandingField[] {
  const { server } = state;
  return server ? FIELDS.filter((field) => state.draft[field] !== server[field]) : [];
}

export function discardDraft(state: LandingState): LandingState {
  return state.server ? { ...state, draft: { ...state.server } } : state;
}
