const { db } = require('../database/db');
const { parseBooleanInput, parsePositiveInt32 } = require('./parsers');

// Resolve a numeric category id within the scope of one event: it must belong
// to that event or be a global category (#500 / #525 — the same contract the
// public v1 upload route enforces). Returns undefined for an out-of-scope id,
// which every caller turns into a 400 rather than silently filing the photo
// under another event's category.
const findScopedCategory = (eventId, categoryId) => db('photo_categories')
  .where({ id: categoryId })
  .andWhere(function () {
    this.where({ event_id: eventId }).orWhere('is_global', true);
  })
  .first();

const outOfScopeCategoryError = (categoryId) => ({
  error: `Unknown or out-of-scope category_id ${categoryId}`
});

/**
 * The photo columns a `category_id` from a request resolves to (issue 1786).
 *
 * Since migration 265 a folder lives in `photos.folder_id` and `category_id`
 * holds filter categories only. Clients written before that (the v1 API, the
 * WordPress plugin, a guest upload category pointing at a folder) still send
 * a folder's id as `category_id`; it lands in folder_id, which is exactly
 * where that photo rendered before. Returns null when out of scope.
 */
async function resolveCategoryAssignment(eventId, categoryId) {
  const category = await findScopedCategory(eventId, categoryId);
  if (!category) return null;
  if (parseBooleanInput(category.is_folder, false)) {
    return { category_id: null, folder_id: Number(category.id), category };
  }
  return { category_id: Number(category.id), category };
}

/**
 * Several categories for one photo (issue 2742, multiCategory): every id must
 * be a filter category of the event, not a folder. The first is the primary.
 * Returns { ids, categories } (repeats dropped) or { errorBody }.
 */
/**
 * The most categories one photo takes at once (codex review): one bound for
 * PATCH, uploads and the v1 API, small enough that the list fits the
 * multipart parsers' 1 KiB field (50 ids of up to 10 digits and commas).
 */
const MAX_CATEGORY_IDS = 50;

async function resolveCategoryIds(eventId, rawIds) {
  if (!Array.isArray(rawIds)) return { errorBody: { error: 'category_ids must be an array of category ids' } };
  if (rawIds.length > MAX_CATEGORY_IDS) {
    return { errorBody: { error: `category_ids takes at most ${MAX_CATEGORY_IDS} categories`, code: 'TOO_MANY_CATEGORIES' } };
  }
  const ids = [];
  const categories = [];
  for (const raw of rawIds) {
    // Strictly: true or [1] are no id, and nothing past int4 (codex review).
    const id = parsePositiveInt32(raw);
    if (id === null) return { errorBody: { error: 'category_ids must be an array of category ids' } };
    const assignment = await resolveCategoryAssignment(eventId, id);
    if (!assignment) return { errorBody: outOfScopeCategoryError(id) };
    if (assignment.folder_id) return { errorBody: { error: 'A folder is not a category; move the photo with folder_id', code: 'CATEGORY_IS_FOLDER' } };
    if (!ids.includes(id)) {
      ids.push(id);
      categories.push(assignment.category);
    }
  }
  return { ids, categories };
}

/**
 * `category_ids` as a multipart form carries it: JSON array text ("[3,5]"),
 * repeated fields (an array), or a single field with one id. A JSON body's
 * array passes through. Anything else comes back as is, for
 * resolveCategoryIds to refuse.
 */
function categoryIdsField(value) {
  if (typeof value !== 'string') return value;
  const text = value.trim();
  if (text === '') return [];
  if (!text.startsWith('[')) return [text];
  try {
    return JSON.parse(text);
  } catch (_) {
    return value;
  }
}

const multiCategoryDisabledError = () => ({ error: 'Several categories per photo are turned off', code: 'MULTI_CATEGORY_DISABLED' });

module.exports = {
  MAX_CATEGORY_IDS,
  findScopedCategory,
  outOfScopeCategoryError,
  resolveCategoryAssignment,
  resolveCategoryIds,
  categoryIdsField,
  multiCategoryDisabledError,
};
