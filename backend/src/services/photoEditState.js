/**
 * A photo edit's revisions, in one place (issue 2619): what the columns of
 * migration 380 mean, what holds between them, and the context a row
 * carries while renditions are cut for one of its revisions.
 *
 * The columns
 *   edit_params, edit_rev
 *       The edit saved last (canonical JSON; null: no edit) and its
 *       revision. Every save adds one to edit_rev, a reset too, and so does
 *       a replaced or rewritten original; it never moves back.
 *   edit_render_path, edit_width, edit_height
 *       The full-size render of the saved edit and its size. The size is
 *       set with the save (the expected shape) and corrected by the
 *       render. The path may still name an older revision's render after a
 *       save: a key is trusted only when it names the revision asked for
 *       (photoEdits.isRenderKeyOf with a revision).
 *   edit_applied_rev, edit_applied_params, edit_applied_width,
 *   edit_applied_height, edit_applied_render_path
 *       The revision whose renditions (thumbnail, preview, hero, tiers) are
 *       in place, with its edit, size and render: what guests see and what
 *       image URLs name (e=). The background pass moves them to the saved
 *       revision in one write, together with the renditions it staged.
 *   edit_failed_rev, edit_error
 *       The revision whose apply (or lost render) failed last and a short
 *       code for why (render, renditions, retouch: a spot over its memory
 *       budget, develop: LibRaw missing for a RAW develop); cleared when a revision is applied or a retry is asked
 *       for. It counts as failed only while it is the saved revision.
 *
 * The states of a row
 *   never edited     edit_rev = edit_applied_rev = 0, everything else null.
 *   pending          edit_rev > edit_applied_rev: guests are served the
 *                    applied revision until the pass applies the saved one.
 *   applied          edit_rev = edit_applied_rev: both sets of columns
 *                    describe the same edit (or both none, after a reset).
 *   failed           pending, with edit_failed_rev = edit_rev. A failed
 *                    change of geometry keeps the picture from guests
 *                    (photoEdits.withheldFromGuests).
 *   render lost      applied, its render file gone: the path columns are
 *                    cleared and the pass renders it again; when it cannot,
 *                    edit_failed_rev = edit_rev says so (failed too, with
 *                    the same retry), cleared once it is made again.
 *
 * What holds between the columns is editStateViolations below. The tests
 * assert it on every row they leave behind; the writes that move a
 * revision (a save, an apply, a recorded failure) check what they wrote.
 */
const logger = require('../utils/logger');
const { RENDER_KEY } = require('./photoResolver');

const isSet = (value) => value !== null && value !== undefined;

/**
 * What is wrong between a row's edit columns, as sentences; none when all
 * is well. A row read with only some of the columns is checked on those.
 */
function editStateViolations(photo) {
  const wrong = [];
  const has = (column) => photo[column] !== undefined;
  const number = (column) => Number(photo[column]) || 0;
  const rev = number('edit_rev');
  const applied = number('edit_applied_rev');
  for (const column of ['edit_rev', 'edit_applied_rev']) {
    if (has(column) && !(Number.isInteger(Number(photo[column])) && Number(photo[column]) >= 0)) wrong.push(`${column} ${photo[column]} is no revision`);
  }
  if (has('edit_rev') && has('edit_applied_rev') && applied > rev) wrong.push(`the applied revision ${applied} is ahead of revision ${rev}`);
  if (has('edit_params') && !isSet(photo.edit_params) && (isSet(photo.edit_width) || isSet(photo.edit_height))) wrong.push('a size without an edit');
  const appliedColumns = ['edit_applied_params', 'edit_applied_width', 'edit_applied_height', 'edit_applied_render_path'];
  if (has('edit_applied_rev') && applied === 0 && appliedColumns.some((column) => isSet(photo[column]))) {
    wrong.push('applied columns on a row never applied');
  }
  if (has('edit_applied_params') && !isSet(photo.edit_applied_params)
      && appliedColumns.slice(1).some((column) => isSet(photo[column]))) {
    wrong.push('an applied size or render without an applied edit');
  }
  for (const column of ['edit_render_path', 'edit_applied_render_path']) {
    const match = isSet(photo[column]) && RENDER_KEY.exec(String(photo[column]));
    if (isSet(photo[column]) && !(match && Number(match[1]) === Number(photo.id))) wrong.push(`${column} ${photo[column]} is not a render of photo ${photo.id}`);
  }
  if (isSet(photo.edit_failed_rev) && has('edit_rev') && !(Number(photo.edit_failed_rev) >= 1 && Number(photo.edit_failed_rev) <= rev)) {
    wrong.push(`the failed revision ${photo.edit_failed_rev} is none of this row's (revision ${rev})`);
  }
  if (has('edit_failed_rev') && !isSet(photo.edit_failed_rev) && isSet(photo.edit_error)) wrong.push('an error without a failed revision');
  return wrong;
}

/** Throws when the row's edit columns contradict each other. For tests. */
function assertEditState(photo) {
  const wrong = editStateViolations(photo);
  if (wrong.length) throw new Error(`Photo ${photo.id}: ${wrong.join('; ')}`);
}

/**
 * After a write that moved a revision: the state as written must hold. A
 * test fails on it; a running server logs it and carries on, since the
 * write has happened.
 */
function checkWritten(photo, where) {
  const wrong = editStateViolations(photo);
  if (!wrong.length) return;
  const message = `Photo edit state after ${where}, photo ${photo.id}: ${wrong.join('; ')}`;
  if (process.env.NODE_ENV === 'test') throw new Error(message);
  logger.error(message);
}

// ---- the context of a row in the rendition code
//
// The rendition code is handed rows, and cuts for the revision the row
// describes. Which revision that is, and what may be done for it, rides on
// the row under one key that is no column:
//   view         'applied': the row was turned into its applied revision
//                (photoEdits.renditionView), what guests' requests get; its
//                source guard and its render are the applied columns'.
//                'current': the pass, building the saved revision.
//   retryFailed  the edit pass's own attempt (photoEditPass): a render that
//                failed for this revision is tried again, and a failure is
//                recorded by the pass, not registered as a lost render. No
//                request has it, the applied view of one included: requests
//                respect a recorded failure and register a loss they find
//                (photoEditRender.ensureEditedSource has the whole matrix).
//   stage        the pass's staging area { values, drops }: renditions are
//                built beside the live ones and recorded with the revision.
//   headOnly     a HEAD request's (a rendition route's): a rendition may be
//                cut from a render that is there, the edit is never rendered
//                (a lost render is registered instead). Its rendition flights
//                are its own (imageProcessor.flightKey).
const CONTEXT = 'edit_context';
const VIEWS = ['applied', 'current'];

/** A copy of the row with its context. */
function withContext(photo, { view, retryFailed = false, stage = null, headOnly = false }) {
  if (!VIEWS.includes(view)) throw new Error(`A photo edit context needs a view, one of ${VIEWS.join(', ')}`);
  return { ...photo, [CONTEXT]: { view, retryFailed, stage, headOnly } };
}

/** The row without its context (what a write may take). */
function withoutContext(photo) {
  const { [CONTEXT]: _context, ...row } = photo;
  return row;
}

const contextOf = (photo) => (photo && photo[CONTEXT]) || null;
const isAppliedView = (photo) => contextOf(photo)?.view === 'applied';
const retriesFailed = (photo) => contextOf(photo)?.retryFailed === true;
const stageOf = (photo) => contextOf(photo)?.stage || null;
const isHeadOnly = (photo) => contextOf(photo)?.headOnly === true;

module.exports = {
  editStateViolations,
  assertEditState,
  checkWritten,
  withContext,
  withoutContext,
  contextOf,
  isAppliedView,
  retriesFailed,
  isHeadOnly,
  stageOf,
};
