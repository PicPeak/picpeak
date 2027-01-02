/**
 * Photo Export Service
 * Handles exporting filtered photos in various formats
 */

const archiver = require('archiver');
const { PassThrough } = require('stream');
const { XmpGenerator } = require('./xmpGenerator');
const { dominantColorLabel } = require('../constants/colorLabels');
const photoAdminMarksService = require('./photoAdminMarksService');
const feedbackService = require('./feedbackService');
const { neutralizeSpreadsheetFormula } = require('../utils/spreadsheetSafe');
const { db } = require('../database/db');
const { toDateOnly } = require('../utils/dateOnly');
const { livePhotos } = require('../utils/photoVisibility');
const path = require('path');

/**
 * The name the camera gave the file, or null when nothing was recorded (#1229).
 *
 * `source_filename` first. `original_filename` is overwritten the first time an
 * edited render is uploaded over a proof (#745), so after a Lightroom
 * round-trip it holds the render's name — and every export here is for finding
 * the master on disk, which that name no longer does. `source_filename` is
 * written once at ingest and survives a replace by design (migration 193).
 *
 * Null rather than the stored name: this feeds the two dedicated
 * "original_filename" fields, where blank honestly reports "not recorded"
 * instead of echoing a sanitized name that matches nothing.
 */
function cameraName(photo) {
  return photo.source_filename || photo.original_filename || null;
}

/**
 * A filename to actually write: the camera name when known, else the stored
 * one. Used where the output needs *some* name — the text list, the CSV's
 * filename cell, the XMP sidecar — and an empty string would be useless.
 */
function cameraFilenameOrStored(photo) {
  return cameraName(photo) || photo.filename;
}

class PhotoExportService {
  constructor() {
    this.xmpGenerator = new XmpGenerator();
  }

  /**
   * Get photos with full feedback data
   * @param {number} eventId - Event ID
   * @param {number[]} photoIds - Photo IDs to export (optional, exports all if not provided)
   * @returns {Promise<Object[]>} Photos with feedback
   */
  async getPhotosWithFeedback(eventId, photoIds = null, adminId = null) {
    let query = livePhotos(db)
      .leftJoin('photo_categories', 'photos.category_id', 'photo_categories.id')
      // The folder a photo lives in (issue 1786, migration 265): since then
      // category_id holds filter categories only.
      .leftJoin('photo_categories as photo_folders', 'photos.folder_id', 'photo_folders.id')
      .where('photos.event_id', eventId)
      .select(
        'photos.id',
        'photos.filename',
        'photos.original_filename',
        // Camera-original name, preserved across replaces (migration 193) so
        // the Lightroom round-trip can still match after a re-upload (#745).
        'photos.source_filename',
        'photos.path',
        'photos.average_rating',
        'photos.feedback_count',
        'photos.like_count',
        'photos.favorite_count',
        'photos.comment_count',
        'photos.color_label_count',
        // Approve / reject tallies (issue 744).
        'photos.approved_count',
        'photos.rejected_count',
        'photos.width',
        'photos.height',
        'photos.size_bytes',
        'photos.uploaded_at',
        // Photo credit (#1561) — the CSV/JSON column and the XMP dc:creator.
        'photos.credit_name',
        'photo_categories.name as category_name',
        'photo_folders.name as folder_name'
      )
      .orderBy('photos.filename', 'asc');

    if (photoIds && photoIds.length > 0) {
      query = query.whereIn('photos.id', photoIds);
    }

    const photos = await query;

    // Colour labels (#1044). One grouped query for the whole export, then
    // each row carries both the per-colour tallies and the single colour the
    // XMP sidecar should claim.
    const colorCounts = await feedbackService.getEventColorLabelCounts(
      eventId,
      photos.map(p => p.id),
    );
    for (const photo of photos) {
      photo.color_labels = colorCounts[photo.id] || {};
      photo.dominant_color_label = dominantColorLabel(photo.color_labels);
    }

    // The exporting photographer's own marks (#1044 follow-up), so a triage
    // pass can leave the app as XMP the same way a client selection can.
    if (adminId) {
      const marks = await photoAdminMarksService.getEventMarks(
        eventId, adminId, photos.map(p => p.id),
      );
      for (const photo of photos) {
        photo.my_rating = marks[photo.id]?.rating ?? null;
        photo.my_color_label = marks[photo.id]?.color_label ?? null;
      }
    }

    // Every filter category by name, primary first (issue 2742). With one
    // category per photo it is just the primary.
    const extraCategories = require('./photoExtraCategories');
    // In batches, as extrasByPhoto reads them (codex review): a whole-gallery
    // export would otherwise put every photo id into one statement.
    const extras = [];
    if (await extraCategories.isMultiCategoryEnabled()) {
      const ids = photos.map((p) => p.id);
      for (let i = 0; i < ids.length; i += 500) {
        extras.push(...await db(extraCategories.TABLE + ' as x')
          .join('photo_categories as c', 'c.id', 'x.category_id')
          .whereIn('x.photo_id', ids.slice(i, i + 500))
          .orderBy('x.id', 'asc')
          .select('x.photo_id', 'c.name'));
      }
    }
    const extraNames = new Map();
    for (const row of extras) {
      const key = Number(row.photo_id);
      if (!extraNames.has(key)) extraNames.set(key, []);
      extraNames.get(key).push(row.name);
    }
    for (const photo of photos) {
      photo.category_names = [...new Set([photo.category_name, ...(extraNames.get(Number(photo.id)) || [])].filter(Boolean))];
    }

    return photos;
  }

  /**
   * Export photos in the specified format
   * @param {number} eventId - Event ID
   * @param {number[]} photoIds - Photo IDs to export
   * @param {string} format - Export format (txt, csv, xmp, photos, json)
   * @param {Object} options - Export options
   * @returns {Promise<Object>} Export result with stream/content
   */
  async exportPhotos(eventId, photoIds, format, options = {}) {
    // admin_id is set by the route from the session, never taken from the
    // request body — it decides whose marks the export carries.
    const photos = await this.getPhotosWithFeedback(eventId, photoIds, options.admin_id || null);

    if (photos.length === 0) {
      throw new Error('No photos to export');
    }

    switch (format) {
    case 'txt':
      return this.exportAsTxt(photos, options);
    case 'csv':
      return this.exportAsCsv(photos, options);
    case 'xmp':
      return this.exportAsXmpZip(photos, options);
    case 'json':
      return this.exportAsJson(photos, eventId, options);
    default:
      throw new Error(`Unknown export format: ${format}`);
    }
  }

  /**
   * Export as plain text filename list
   *
   * include_extension defaults to true for backward compatibility with any
   * direct API consumer. The admin UI sets it to false for the Lightroom
   * search use case — the gallery JPEGs may correspond to RAW files in the
   * photographer's catalog, so the search has to match on the stem only.
   *
   * The comma separator joins without a space, the form Lightroom's filename
   * search expects (per issue #623).
   */
  exportAsTxt(photos, options = {}) {
    const {
      filename_format = 'original',
      separator = 'newline',
      include_extension = true,
    } = options;

    const filenames = photos.map(photo => {
      const name = filename_format === 'original'
        ? cameraFilenameOrStored(photo)
        : photo.filename;
      return include_extension ? name : path.parse(name).name;
    });

    let content;
    switch (separator) {
    case 'comma':
      content = filenames.join(',');
      break;
    case 'semicolon':
      content = filenames.join(';');
      break;
    default:
      content = filenames.join('\n');
    }

    return {
      type: 'text',
      content,
      filename: `photo_list_${Date.now()}.txt`,
      contentType: 'text/plain'
    };
  }

  /**
   * Export as CSV with metadata
   */
  exportAsCsv(photos, options = {}) {
    const { filename_format = 'original' } = options;

    const headers = [
      'filename',
      'original_filename',
      'rating',
      'rating_count',
      'likes',
      'favorites',
      'comments',
      'color_label',
      'my_rating',
      'my_color_label',
      'category',
      'width',
      'height',
      'size_bytes',
      'uploaded_at',
      'credit',
      // Appended rather than placed beside color_label (issue 744): a
      // spreadsheet or script reading the columns by position keeps working.
      'approved',
      'rejected'
    ];

    const rows = photos.map(photo => [
      filename_format === 'original' ? cameraFilenameOrStored(photo) : photo.filename,
      cameraName(photo) || '',
      photo.average_rating ? parseFloat(photo.average_rating).toFixed(2) : '0.00',
      photo.feedback_count || 0,
      photo.like_count || 0,
      photo.favorite_count || 0,
      photo.comment_count || 0,
      photo.dominant_color_label || '',
      photo.my_rating ?? '',
      photo.my_color_label || '',
      // One column; several categories (issue 2742) joined.
      (photo.category_names || [photo.category_name].filter(Boolean)).join('; '),
      photo.width || '',
      photo.height || '',
      photo.size_bytes || '',
      photo.uploaded_at ? new Date(photo.uploaded_at).toISOString() : '',
      photo.credit_name || '',
      photo.approved_count || 0,
      photo.rejected_count || 0
    ]);

    const csvContent = [
      headers.join(','),
      // Formula-neutralize each cell before quoting — filenames/categories
      // are user-controlled, and quoting alone doesn't stop `=cmd()`
      // execution (GHSA-5364).
      ...rows.map(row => row.map(cell => `"${neutralizeSpreadsheetFormula(cell).replace(/"/g, '""')}"`).join(','))
    ].join('\n');

    return {
      type: 'text',
      content: csvContent,
      filename: `photo_export_${Date.now()}.csv`,
      contentType: 'text/csv'
    };
  }

  /**
   * Export as XMP sidecar files in a ZIP archive
   */
  async exportAsXmpZip(photos, options = {}) {
    const { filename_format = 'original', mark_source = 'client' } = options;

    // Whose verdict the sidecar carries (#1044 follow-up). Default 'client'
    // keeps existing exports identical; 'mine' writes the photographer's own
    // triage instead, which is the point of being able to mark at all.
    const project = (photo) => (mark_source !== 'mine' ? photo : {
      ...photo,
      average_rating: photo.my_rating || 0,
      dominant_color_label: photo.my_color_label || null,
      color_labels: {},
    });

    const archive = archiver('zip', { zlib: { level: 9 } });
    const passthrough = new PassThrough();
    archive.pipe(passthrough);

    for (const photo of photos) {
      // The sidecar is written next to a RAW master. Naming it after the
      // edited render means Lightroom never associates the two.
      const baseFilename = filename_format === 'original'
        ? cameraFilenameOrStored(photo)
        : photo.filename;
      const xmpFilename = this.xmpGenerator.getXmpFilename(baseFilename);
      const xmpContent = this.xmpGenerator.generateXmp(project(photo), options);

      archive.append(xmpContent, { name: xmpFilename });
    }

    archive.finalize();

    return {
      type: 'stream',
      stream: passthrough,
      filename: `xmp_export_${Date.now()}.zip`,
      contentType: 'application/zip'
    };
  }

  /**
   * Export as JSON metadata
   */
  async exportAsJson(photos, eventId, _options = {}) {
    // Get event info
    const event = await db('events')
      .where('id', eventId)
      .select('event_name', 'event_date', 'slug')
      .first();

    const exportData = {
      export_info: {
        event_name: event?.event_name || 'Unknown Event',
        event_date: event ? toDateOnly(event.event_date) : undefined,
        event_slug: event?.slug,
        exported_at: new Date().toISOString(),
        total_photos: photos.length
      },
      photos: photos.map(photo => ({
        id: photo.id,
        filename: photo.filename,
        original_filename: cameraName(photo),
        category: photo.category_name || null,
        // Every filter category, primary first (issue 2742).
        categories: photo.category_names || [],
        rating: {
          average: photo.average_rating ? parseFloat(parseFloat(photo.average_rating).toFixed(2)) : 0,
          count: photo.feedback_count || 0
        },
        likes: photo.like_count || 0,
        favorites: photo.favorite_count || 0,
        comments: photo.comment_count || 0,
        color_label: photo.dominant_color_label || null,
        color_labels: photo.color_labels || {},
        my_rating: photo.my_rating ?? null,
        my_color_label: photo.my_color_label || null,
        decisions: {
          approved: photo.approved_count || 0,
          rejected: photo.rejected_count || 0
        },
        dimensions: {
          width: photo.width || null,
          height: photo.height || null
        },
        size_bytes: Number(photo.size_bytes) || null,
        uploaded_at: photo.uploaded_at || null,
        credit: photo.credit_name || null
      }))
    };

    return {
      type: 'text',
      content: JSON.stringify(exportData, null, 2),
      filename: `photo_metadata_${Date.now()}.json`,
      contentType: 'application/json'
    };
  }
}

module.exports = { PhotoExportService, cameraName, cameraFilenameOrStored };
