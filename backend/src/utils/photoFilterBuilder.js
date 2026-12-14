/**
 * Photo Filter Query Builder
 * Builds Knex queries for filtering photos by feedback metrics
 */

const { COLOR_LABELS, SHARED_COLOR_LABEL_IDENTITY } = require('../constants/colorLabels');
const { livePhotos, wherePhotoLive } = require('./photoVisibility');

/**
 * Narrow a colour-label query to the rows the event's current mode actually
 * uses (#1197).
 *
 * Switching modes is deliberately non-destructive: per-guest labels are kept
 * when an event moves to shared, and the shared row is kept when it moves
 * back. That leaves both sets in the table at once with only one of them live,
 * so every read has to say which it means. Without this the dormant set is
 * still counted, still tallied in the lightbox, still matches the admin colour
 * filter and can still decide the exported dominant colour — the labels would
 * be "hidden" only on the badge, which is not what the settings panel promises.
 *
 * The NULL arm matters: rows written before migration 078 carry no identifier
 * at all, and they are per-guest rows, so they belong to the non-shared set.
 *
 * `column` has no default: a joined query needs the qualified name
 * (`photo_feedback.guest_identifier`), a bare `photo_feedback` query may use
 * either, so every caller says which it means.
 */
function scopeColorLabelsToMode(query, identityMode, column) {
  if (identityMode === 'shared') {
    return query.where(column, SHARED_COLOR_LABEL_IDENTITY);
  }
  return query.where(function () {
    this.whereNot(column, SHARED_COLOR_LABEL_IDENTITY).orWhereNull(column);
  });
}

/**
 * Accept a colour filter as an array or a comma-separated string, drop
 * anything that isn't one of the five known colours, and de-duplicate.
 */
function normalizeColorLabels(value) {
  if (!value) return [];
  const raw = Array.isArray(value) ? value : String(value).split(',');
  const seen = new Set();
  for (const entry of raw) {
    const color = String(entry).trim().toLowerCase();
    if (COLOR_LABELS.includes(color)) seen.add(color);
  }
  return [...seen];
}

/** The decision filter values (issue 744): two verdicts plus "nobody yet". */
const DECISION_FILTERS = ['approved', 'rejected', 'undecided'];

/**
 * Accept a decision filter as an array or a comma-separated string, keeping
 * only the known values, de-duplicated.
 */
function normalizeDecisionFilter(value) {
  if (!value) return [];
  const raw = Array.isArray(value) ? value : String(value).split(',');
  const seen = new Set();
  for (const entry of raw) {
    const decision = String(entry).trim().toLowerCase();
    if (DECISION_FILTERS.includes(decision)) seen.add(decision);
  }
  return [...seen];
}

/**
 * Narrow to photos some guest approved / rejected, or that nobody has decided
 * on yet (issue 744). Reads the denormalized counters — "anyone approved it"
 * is exactly what they count. The values OR among themselves and form ONE
 * condition, so "approved,undecided" under logic=AND still means "not
 * rejected by anyone".
 */
function whereDecision(builder, decisions) {
  return builder.where(function () {
    if (decisions.includes('approved')) this.orWhere('photos.approved_count', '>', 0);
    if (decisions.includes('rejected')) this.orWhere('photos.rejected_count', '>', 0);
    if (decisions.includes('undecided')) {
      this.orWhere(function () {
        this.where(q => q.where('photos.approved_count', 0).orWhereNull('photos.approved_count'))
          .where(q => q.where('photos.rejected_count', 0).orWhereNull('photos.rejected_count'));
      });
    }
  });
}

/**
 * The favourite-list filter (issue 2303), parsed from `favorite_list` ('default'
 * or a list id) and `favorite_guest` (a registered guest's id). Null when
 * neither is a usable value, so a malformed one is ignored like an unknown
 * colour.
 */
function normalizeFavoriteListFilter({ favorite_list: list, favorite_guest: guest } = {}) {
  const guestId = Number(guest);
  const filter = { guestId: Number.isSafeInteger(guestId) && guestId > 0 ? guestId : null, listId: undefined };
  if (list === 'default') filter.listId = null;
  else if (list !== undefined && list !== null && list !== '') {
    const listId = Number(list);
    if (Number.isSafeInteger(listId) && listId > 0) filter.listId = listId;
  }
  if (filter.listId === undefined && filter.guestId === null) return null;
  return filter;
}

/**
 * Narrow to the photos saved in one favourite list, or by one guest in any of
 * their lists (issue 2303). The admin reaches it from the guest detail ("show
 * in photos"). A list of another gallery matches nothing. Always ANDed: it is
 * the set the admin is looking at, not one more feedback criterion.
 */
function whereInFavoriteList(builder, eventId, { listId, guestId }) {
  return builder.whereExists(function () {
    this.select('*')
      .from('photo_feedback')
      .whereRaw('photo_feedback.photo_id = photos.id')
      .where('photo_feedback.event_id', eventId)
      .where('photo_feedback.feedback_type', 'favorite')
      .where('photo_feedback.is_hidden', false);
    if (guestId) this.where('photo_feedback.guest_id', guestId);
    if (listId === null) this.whereNull('photo_feedback.favorite_list_id');
    else if (listId !== undefined) {
      this.whereIn('photo_feedback.favorite_list_id', function () {
        this.select('id').from('favorite_lists').where({ id: listId, event_id: eventId });
      });
    }
  });
}

/**
 * The feedback conditions of a filter object, in order, as functions of a
 * query builder: ratings, likes, favourites, comments, colour labels (scoped
 * to `identityMode`), decisions and the caller's own marks (`admin_id`). Not
 * the event, favourite list or category: those belong to the caller. The
 * export filter and the admin photo list both combine these with
 * combineConditions.
 */
function feedbackConditions(filters, identityMode) {
  const {
    min_rating,
    max_rating,
    has_likes,
    min_likes,
    has_favorites,
    min_favorites,
    has_comments,
    color_labels,
    my_color_labels,
    decisions,
    my_min_rating,
    marked_only,
    mark_source = 'either',
    admin_id,
  } = filters;

  const conditions = [];

  if (min_rating !== undefined && min_rating !== null) {
    conditions.push(builder => builder.where('photos.average_rating', '>=', min_rating));
  }

  if (max_rating !== undefined && max_rating !== null) {
    conditions.push(builder => builder.where('photos.average_rating', '<=', max_rating));
  }

  if (has_likes === true || has_likes === 'true') {
    conditions.push(builder => builder.where('photos.like_count', '>', 0));
  }

  if (min_likes !== undefined && min_likes !== null) {
    conditions.push(builder => builder.where('photos.like_count', '>=', min_likes));
  }

  if (has_favorites === true || has_favorites === 'true') {
    conditions.push(builder => builder.where('photos.favorite_count', '>', 0));
  }

  if (min_favorites !== undefined && min_favorites !== null) {
    conditions.push(builder => builder.where('photos.favorite_count', '>=', min_favorites));
  }

  if (has_comments === true || has_comments === 'true') {
    conditions.push(builder => builder.where('photos.comment_count', '>', 0));
  }

  // Colour labels (#1044): "only the greens". Can't read a denormalized
  // count — "has any label" and "has a GREEN label" are different questions
  // — so this is an EXISTS over photo_feedback, covered by the
  // photo_feedback_color_label_idx index from migration 180.
  const requestedColors = normalizeColorLabels(color_labels);
  if (requestedColors.length > 0) {
    conditions.push(builder => builder.whereExists(function () {
      scopeColorLabelsToMode(
        this.select('*')
          .from('photo_feedback')
          .whereRaw('photo_feedback.photo_id = photos.id')
          .where('photo_feedback.feedback_type', 'color_label')
          .where('photo_feedback.is_hidden', false)
          .whereIn('photo_feedback.color_label', requestedColors),
        identityMode,
        'photo_feedback.guest_identifier',
      );
    }));
  }

  const requestedDecisions = normalizeDecisionFilter(decisions);
  if (requestedDecisions.length > 0) {
    conditions.push(builder => whereDecision(builder, requestedDecisions));
  }

  // The same question against the caller's own marks (#1044 follow-up).
  // Requires admin_id: without one this would filter by every admin's marks
  // at once, so it is skipped rather than silently widened.
  const requestedMyColors = normalizeColorLabels(my_color_labels);
  if (requestedMyColors.length > 0 && admin_id) {
    conditions.push(builder => builder.whereExists(function () {
      this.select('*')
        .from('photo_admin_marks')
        .whereRaw('photo_admin_marks.photo_id = photos.id')
        .where('photo_admin_marks.admin_id', admin_id)
        .whereIn('photo_admin_marks.color_label', requestedMyColors);
    }));
  }

  // The caller's own star rating (#745). Same admin_id requirement as the
  // colour filter above, and skipped rather than widened without one.
  if (my_min_rating !== undefined && my_min_rating !== null && admin_id) {
    conditions.push(builder => builder.whereExists(function () {
      this.select('*')
        .from('photo_admin_marks')
        .whereRaw('photo_admin_marks.photo_id = photos.id')
        .where('photo_admin_marks.admin_id', admin_id)
        .where('photo_admin_marks.rating', '>=', my_min_rating);
    }));
  }

  // "Only the photos somebody actually marked" — the Lightroom round-trip's
  // import scope (#745). This is ONE condition that ORs internally rather
  // than several pushed conditions, so it still behaves as a single clause
  // when the caller asked for `logic: 'AND'` alongside other filters.
  //
  // `mark_source` decides whose marks count: the client's proofing verdict,
  // the photographer's own triage, or either. 'mine' and 'either' need an
  // admin_id for the same reason the filters above do; without one the
  // admin half is dropped instead of matching every admin's marks.
  if (marked_only === true || marked_only === 'true') {
    const wantsClient = mark_source === 'client' || mark_source === 'either';
    const wantsMine = (mark_source === 'mine' || mark_source === 'either') && Boolean(admin_id);

    conditions.push(builder => builder.where(function () {
      if (wantsClient) {
        this.orWhere('photos.color_label_count', '>', 0);
        this.orWhere('photos.average_rating', '>', 0);
      }
      if (wantsMine) {
        this.orWhereExists(function () {
          this.select('*')
            .from('photo_admin_marks')
            .whereRaw('photo_admin_marks.photo_id = photos.id')
            .where('photo_admin_marks.admin_id', admin_id)
            .where(function () {
              this.whereNotNull('photo_admin_marks.color_label')
                .orWhereNotNull('photo_admin_marks.rating');
            });
        });
      }
      // Neither half available (mark_source 'mine' with no admin_id) —
      // match nothing rather than silently returning the whole event.
      if (!wantsClient && !wantsMine) {
        this.whereRaw('1 = 0');
      }
    }));
  }

  return conditions;
}

/**
 * Add conditions to a query: each one ANDed (default), or with logic 'OR'
 * all of them as one grouped OR clause.
 */
function combineConditions(query, conditions, logic) {
  if (conditions.length === 0) return;
  if (logic === 'OR') {
    query.where(builder => {
      conditions.forEach((condition, index) => {
        if (index === 0) {
          condition(builder);
        } else {
          builder.orWhere(subBuilder => condition(subBuilder));
        }
      });
    });
  } else {
    // AND logic (default)
    conditions.forEach(condition => {
      query.where(builder => condition(builder));
    });
  }
}

class PhotoFilterBuilder {
  constructor(queryBuilder, eventId, identityMode = 'simple') {
    this.query = queryBuilder;
    this.eventId = eventId;
    // Which colour-label set is live (#1197). Passed in rather than looked up:
    // applyFilters is synchronous, and every caller already has the event's
    // settings in hand.
    this.identityMode = identityMode;
  }

  /**
   * Apply all filters from a filter object
   */
  applyFilters(filters = {}) {
    const { category_id, logic = 'AND' } = filters;

    // Always filter by event
    this.query.where('photos.event_id', this.eventId);

    const favoriteList = normalizeFavoriteListFilter(filters);
    if (favoriteList) whereInFavoriteList(this.query, this.eventId, favoriteList);

    const conditions = feedbackConditions(filters, this.identityMode);

    if (category_id) {
      // With several categories per photo (issue 2742, the caller passes
      // multi_category) a photo is in a category as its primary or as one
      // of its extras, as in the admin photo list.
      conditions.push(filters.multi_category
        ? (builder) => builder.where(function () {
          this.where('photos.category_id', category_id).orWhereExists(function () {
            this.select(1).from('photo_extra_categories as pxc')
              .whereRaw('pxc.photo_id = photos.id')
              .where('pxc.category_id', category_id);
          });
        })
        : (builder) => builder.where('photos.category_id', category_id));
    }

    // Apply conditions with AND/OR logic
    combineConditions(this.query, conditions, logic);

    return this;
  }

  /**
   * Apply sorting
   */
  applySorting(sort = 'date', order = 'desc') {
    const sortMap = {
      rating: 'photos.average_rating',
      likes: 'photos.like_count',
      favorites: 'photos.favorite_count',
      date: 'photos.created_at',
      filename: 'photos.filename'
    };

    const sortColumn = sortMap[sort] || sortMap.date;
    this.query.orderBy(sortColumn, order === 'asc' ? 'asc' : 'desc');

    return this;
  }

  /**
   * Apply pagination
   */
  applyPagination(page = 1, limit = 50) {
    const offset = (page - 1) * limit;
    this.query.limit(limit).offset(offset);
    return this;
  }

  /**
   * Get the built query
   */
  getQuery() {
    return this.query;
  }

  /**
   * Build a count query for the same filters
   */
  static buildCountQuery(db, eventId, filters = {}, identityMode = 'simple') {
    const builder = new PhotoFilterBuilder(
      livePhotos(db).count('* as count'),
      eventId,
      identityMode
    );
    builder.applyFilters(filters);
    return builder.getQuery();
  }

  /**
   * Build a summary query for feedback counts
   */
  static async getSummary(db, eventId, identityMode = 'simple') {
    const result = await livePhotos(db)
      .where('event_id', eventId)
      .select(
        db.raw('COUNT(*) as total'),
        db.raw('COUNT(CASE WHEN average_rating > 0 THEN 1 END) as with_ratings'),
        db.raw('COUNT(CASE WHEN like_count > 0 THEN 1 END) as with_likes'),
        db.raw('COUNT(CASE WHEN favorite_count > 0 THEN 1 END) as with_favorites'),
        db.raw('COUNT(CASE WHEN comment_count > 0 THEN 1 END) as with_comments'),
        db.raw('COUNT(CASE WHEN color_label_count > 0 THEN 1 END) as with_color_labels'),
        // Approve / reject (issue 744) — the filter chips' counts.
        db.raw('COUNT(CASE WHEN approved_count > 0 THEN 1 END) as with_approved'),
        db.raw('COUNT(CASE WHEN rejected_count > 0 THEN 1 END) as with_rejected'),
        db.raw('COUNT(CASE WHEN approved_count > 0 OR rejected_count > 0 THEN 1 END) as with_decisions')
      )
      .first();

    // Per-colour totals for the filter chips (#1044) — the swatch row shows
    // "Green 42" so the photographer knows which colours are worth filtering.
    const colorRows = await scopeColorLabelsToMode(
      db('photo_feedback')
        .modify(wherePhotoLive, 'photo_feedback.photo_id')
        .where({ event_id: eventId, feedback_type: 'color_label' })
        .where('is_hidden', false),
      identityMode,
      'photo_feedback.guest_identifier',
    )
      .groupBy('color_label')
      .select('color_label')
      .countDistinct('photo_id as count');

    const colorLabelCounts = {};
    for (const color of COLOR_LABELS) colorLabelCounts[color] = 0;
    for (const row of colorRows) {
      if (row.color_label) colorLabelCounts[row.color_label] = parseInt(row.count) || 0;
    }

    return {
      total: parseInt(result.total) || 0,
      withRatings: parseInt(result.with_ratings) || 0,
      withLikes: parseInt(result.with_likes) || 0,
      withFavorites: parseInt(result.with_favorites) || 0,
      withComments: parseInt(result.with_comments) || 0,
      withColorLabels: parseInt(result.with_color_labels) || 0,
      colorLabelCounts,
      withApproved: parseInt(result.with_approved) || 0,
      withRejected: parseInt(result.with_rejected) || 0,
      withDecisions: parseInt(result.with_decisions) || 0
    };
  }
}

module.exports = {
  PhotoFilterBuilder, normalizeColorLabels, normalizeDecisionFilter, whereDecision,
  normalizeFavoriteListFilter, whereInFavoriteList, scopeColorLabelsToMode,
  feedbackConditions, combineConditions,
};
