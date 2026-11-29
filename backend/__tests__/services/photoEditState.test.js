/**
 * A photo edit's revision state (issue 2619): what must hold between its
 * columns, and the context a row carries through the rendition code.
 */
const state = require('../../src/services/photoEditState');

const key = (id, rev) => `edits/edit_p${id}_r${rev}_s0123456789_abcdef012345.jpg`;
const row = (over = {}) => ({
  id: 7, edit_params: null, edit_rev: 0, edit_applied_rev: 0, edit_render_path: null, edit_width: null, edit_height: null,
  edit_applied_params: null, edit_applied_width: null, edit_applied_height: null, edit_applied_render_path: null,
  edit_failed_rev: null, edit_error: null, ...over,
});
const edit = '{"v":1,"exposure":0.5}';

describe('the invariants of a row\'s edit columns', () => {
  it.each([
    ['never edited', row()],
    ['saved, not rendered yet', row({ edit_params: edit, edit_rev: 1, edit_width: 600, edit_height: 400 })],
    ['saved and rendered, not applied', row({ edit_params: edit, edit_rev: 1, edit_width: 600, edit_height: 400, edit_render_path: key(7, 1) })],
    ['applied', row({
      edit_params: edit, edit_rev: 1, edit_width: 600, edit_height: 400, edit_render_path: key(7, 1),
      edit_applied_rev: 1, edit_applied_params: edit, edit_applied_width: 600, edit_applied_height: 400, edit_applied_render_path: key(7, 1),
    })],
    ['a newer save pending over an applied one, its render still the old', row({
      edit_params: edit, edit_rev: 2, edit_width: 300, edit_height: 400, edit_render_path: key(7, 1),
      edit_applied_rev: 1, edit_applied_params: edit, edit_applied_width: 600, edit_applied_height: 400, edit_applied_render_path: key(7, 1),
    })],
    ['a reset saved, the applied edit still shown', row({
      edit_rev: 2, edit_render_path: key(7, 1),
      edit_applied_rev: 1, edit_applied_params: edit, edit_applied_width: 600, edit_applied_height: 400, edit_applied_render_path: key(7, 1),
    })],
    ['a reset applied', row({ edit_rev: 2, edit_applied_rev: 2 })],
    ['a failed apply', row({ edit_params: edit, edit_rev: 3, edit_width: 600, edit_height: 400, edit_applied_rev: 2, edit_failed_rev: 3, edit_error: 'render' })],
    ['an applied edit whose render was lost', row({
      edit_params: edit, edit_rev: 1, edit_width: 600, edit_height: 400,
      edit_applied_rev: 1, edit_applied_params: edit, edit_applied_width: 600, edit_applied_height: 400, edit_failed_rev: 1, edit_error: 'render',
    })],
    ['a row read with a few of the columns', { id: 7, edit_rev: 4, edit_applied_rev: 3 }],
    ['revisions as PostgreSQL may give them', row({ edit_rev: '2', edit_applied_rev: '2' })],
  ])('hold for a row %s', (_name, photo) => {
    expect(state.editStateViolations(photo)).toEqual([]);
    expect(() => state.assertEditState(photo)).not.toThrow();
  });

  it.each([
    ['an applied revision ahead of the saved one', row({ edit_rev: 1, edit_applied_rev: 2 }), /applied revision 2 is ahead of revision 1/],
    ['a negative revision', row({ edit_rev: -1 }), /revision/],
    ['a size without an edit', row({ edit_rev: 1, edit_width: 600, edit_height: 400 }), /size without an edit/],
    ['applied columns on a row never applied', row({ edit_params: edit, edit_rev: 1, edit_applied_params: edit }), /never applied/],
    ['an applied size or render without an applied edit', row({ edit_rev: 2, edit_applied_rev: 2, edit_applied_render_path: key(7, 1) }), /without an applied edit/],
    ['a render path outside the photo\'s render keys', row({ edit_params: edit, edit_rev: 1, edit_render_path: 'events/active/x/card.jpg' }), /not a render of photo 7/],
    ['another photo\'s render', row({ edit_params: edit, edit_rev: 1, edit_render_path: key(8, 1) }), /not a render of photo 7/],
    ['a failure of a revision never saved', row({ edit_params: edit, edit_rev: 1, edit_failed_rev: 2, edit_error: 'render' }), /failed revision 2/],
    ['an error without a failed revision', row({ edit_params: edit, edit_rev: 1, edit_error: 'render' }), /error without a failed revision/],
  ])('name %s', (_name, photo, message) => {
    expect(state.editStateViolations(photo).join('\n')).toMatch(message);
    expect(() => state.assertEditState(photo)).toThrow(message);
  });
});

describe('the context a row carries through the rendition code', () => {
  it('is none for a row as read', () => {
    const photo = row();
    expect(state.contextOf(photo)).toBeNull();
    expect(state.isAppliedView(photo)).toBe(false);
    expect(state.stageOf(photo)).toBeNull();
    expect(state.retriesFailed(photo)).toBe(false);
  });

  it('marks the applied view, a request\'s: it respects a recorded failure, as every request does', () => {
    const view = state.withContext(row(), { view: 'applied' });
    expect(state.isAppliedView(view)).toBe(true);
    // Only the pass's own context tries a failed render again (photoEditRender has the matrix).
    expect(state.retriesFailed(view)).toBe(false);
    expect(state.retriesFailed(state.withContext(row(), { view: 'applied', retryFailed: true }))).toBe(true);
    expect(state.stageOf(view)).toBeNull();
    // Carried by a copy of the row, as the rendition code makes them.
    expect(state.isAppliedView({ ...view, thumbnail_path: 'x' })).toBe(true);
  });

  it('marks the pass\'s view of the revision it applies, with its stage', () => {
    const stage = { values: {}, drops: [] };
    const view = state.withContext(row(), { view: 'current', retryFailed: true, stage });
    expect(state.isAppliedView(view)).toBe(false);
    expect(state.retriesFailed(view)).toBe(true);
    expect(state.stageOf(view)).toBe(stage);
  });

  it('is no column: it never reaches a write', () => {
    const view = state.withContext(row(), { view: 'applied' });
    expect(Object.keys(state.withoutContext(view))).toEqual(Object.keys(row()));
    expect(() => state.withContext(row(), { view: 'other' })).toThrow(/view/);
  });
});
