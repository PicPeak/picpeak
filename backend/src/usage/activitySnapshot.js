'use strict';
const { MAX_INVENTORY_COUNT } = require('./schema.cjs');
const { whereTimestamp } = require('../utils/dbCompat');

// usage.v7: 30-day totals computed at report time from logs the installation
// already keeps. Nothing new is recorded for this, and only five numbers
// leave this function: no galleries, photos, guests, customers, IPs or times.
const WINDOW_DAYS = 30;
const ZIP_ACTIONS = ['download_all', 'download_selected', 'download_all_presigned'];

async function has(db, table, columns) {
  if (!(await db.schema.hasTable(table))) return false;
  for (const column of columns) if (!(await db.schema.hasColumn(table, column))) return false;
  return true;
}

async function activitySnapshot(db, { now }) {
  const since = new Date(Number(now) - WINDOW_DAYS * 24 * 60 * 60 * 1000);
  const within = (query, column) => query.modify(whereTimestamp, column, '>=', since);
  const total = async (query, alias = 'count') => Number((await query)[0][alias]);
  const accessLogs = await has(db, 'access_logs', ['action', 'photo_id', 'timestamp']);
  const activityLogs = await has(db, 'activity_logs', ['activity_type', 'actor_id', 'created_at']);
  const projects = await has(db, 'projects', ['created_at']);

  const activity = {
    // A single photo or video: the only download logged with its photo.
    guest_downloads: accessLogs ? await total(within(db('access_logs'), 'timestamp')
      .where('action', 'download').whereNotNull('photo_id').count('* as count')) : 0,
    // Archives: whole gallery, a selection, or a delivered download job
    // (logged as `download` without a photo).
    guest_zip_downloads: accessLogs ? await total(within(db('access_logs'), 'timestamp')
      .where((q) => q.whereIn('action', ZIP_ACTIONS)
        .orWhere((job) => job.where('action', 'download').whereNull('photo_id')))
      .count('* as count')) : 0,
    portal_logins: 0,
    portal_customers: 0,
    projects_created: projects ? await total(within(db('projects'), 'created_at').count('* as count')) : 0,
  };
  if (activityLogs) {
    const logins = () => within(db('activity_logs'), 'created_at').where('activity_type', 'customer_login');
    activity.portal_logins = await total(logins().count('* as count'));
    activity.portal_customers = await total(logins().whereNotNull('actor_id').countDistinct('actor_id as count'));
  }
  for (const value of Object.values(activity)) {
    if (!Number.isSafeInteger(value) || value < 0 || value > MAX_INVENTORY_COUNT)
      throw new Error('Usage activity total is outside the supported range');
  }
  return activity;
}

module.exports = { activitySnapshot, WINDOW_DAYS };
