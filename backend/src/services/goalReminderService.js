/**
 * Goal reminder (migration 418): one email a week before the end of a month
 * when the month is still short of its revenue or profit target.
 *
 * Off until switched on. Sent once per month (`financial_goals.reminder_month`,
 * claimed in the transaction that queues the mails). It goes only to admins
 * who can open the statistics themselves, checked again each month when the
 * mails are queued: an admin whose role changed since must not keep receiving
 * the studio's figures.
 */

const { db, logActivity } = require('../database/db');
const { assertCompleteCrmView } = require('../database/crmAccess');
const { isFeatureEnabled } = require('../middleware/requireFeatureFlag');
const { getAppSettings, upsertAppSetting } = require('../utils/appSettings');
const { formatBoolean } = require('../utils/dbCompat');
const { issuerIntlLocale, languageIntlLocale } = require('../utils/issuerIntlLocale');
const { AppError } = require('../utils/errors');
const logger = require('../utils/logger');
const statistics = require('./financialStatisticsService');

const ENABLED = 'accounting_goal_reminder_enabled';
const ADMIN_IDS = 'accounting_goal_reminder_admin_ids';
const LEAD_DAYS = 7;

/** Active admins with the complete view the statistics need. */
async function eligibleAdmins() {
  return db('admin_users').join('roles', 'roles.id', 'admin_users.role_id')
    .where('roles.name', 'super_admin').where('admin_users.is_active', formatBoolean(true))
    .orderBy('admin_users.id').select('admin_users.id', 'admin_users.username', 'admin_users.email');
}

async function getReminderSettings() {
  assertCompleteCrmView();
  const stored = await getAppSettings([ENABLED, ADMIN_IDS]);
  const admins = await eligibleAdmins();
  const ids = Array.isArray(stored[ADMIN_IDS]) ? stored[ADMIN_IDS].map(Number) : [];
  return {
    enabled: stored[ENABLED] === true,
    adminIds: ids.filter((id) => admins.some((a) => Number(a.id) === id)),
    admins,
  };
}

async function saveReminderSettings({ enabled, adminIds }, admin) {
  assertCompleteCrmView();
  const allowed = new Set((await eligibleAdmins()).map((a) => Number(a.id)));
  const ids = [...new Set(adminIds.map(Number))];
  if (ids.some((id) => !allowed.has(id))) {
    throw new AppError('Only admins who can open the statistics can get the reminder', 400, 'RECIPIENT_NOT_ALLOWED');
  }
  if (enabled && !ids.length) throw new AppError('Choose who gets the reminder', 400, 'RECIPIENT_REQUIRED');
  await db.transaction(async (trx) => {
    await upsertAppSetting(ENABLED, JSON.stringify(enabled), 'accounting', trx);
    await upsertAppSetting(ADMIN_IDS, JSON.stringify(ids), 'accounting', trx);
  });
  await logActivity('goal_reminder_updated', { enabled, recipients: ids.length }, null,
    { type: 'admin', id: admin.id, name: admin.username });
  return getReminderSettings();
}

async function runGoalReminderPass({ now = new Date() } = {}) {
  if (!(await isFeatureEnabled('accounting')) || !(await isFeatureEnabled('financialStatistics'))) return { sent: 0 };
  const day = await statistics.today(now);
  const [year, month, date] = day.split('-').map(Number);
  // From seven days before the last day on, so a server that was down on the
  // day itself still sends.
  if (date < new Date(Date.UTC(year, month, 0)).getUTCDate() - LEAD_DAYS) return { sent: 0 };

  const settings = await getReminderSettings();
  const recipients = settings.admins.filter((a) => settings.adminIds.includes(Number(a.id)) && a.email);
  if (!settings.enabled || !recipients.length) return { sent: 0 };

  const stamp = day.slice(0, 7);
  const row = await db('financial_goals').where({ year }).first('currency', 'reminder_month');
  if (!row || row.reminder_month === stamp) return { sent: 0 };

  const stats = await statistics.getYear({ year, currency: row.currency, now });
  // The business currency changed since: the goal has to be set again first.
  if (row.currency !== stats.defaultCurrency) return { sent: 0 };
  const missing = (p) => (p ? p.thisMonth.missingMinor : 0);
  const revenue = missing(stats.revenueProgress);
  const profit = missing(stats.profitProgress);
  // On plan: no stamp, so an invoice cancelled later this week still counts.
  if (!revenue && !profit) return { sent: 0 };

  // Everything read from the global connection comes before the transaction
  // (SQLite has one writer connection).
  const { queueEmail, getRecipientLanguage } = require('./emailProcessor');
  const { getAbsoluteFrontendUrl } = require('../utils/frontendUrl');
  const base = await getAbsoluteFrontendUrl(null, { override: process.env.ADMIN_URL });
  const profile = await db('business_profile').where({ id: 1 }).first('country_code');
  const mails = [];
  for (const admin of recipients) {
    const language = await getRecipientLanguage(admin.email);
    const locale = issuerIntlLocale(profile?.country_code) || languageIntlLocale(language);
    const money = (minor) => (minor > 0
      ? new Intl.NumberFormat(locale, { style: 'currency', currency: row.currency }).format(minor / 100) : '');
    mails.push([admin.email, {
      month_name: new Intl.DateTimeFormat(language || 'en', { month: 'long', timeZone: 'UTC' })
        .format(new Date(Date.UTC(year, month - 1, 1))),
      year: String(year),
      missing_revenue: money(revenue),
      missing_profit: money(profit),
      statistics_link: `${base}/admin/accounting/statistics`,
    }]);
  }

  const sent = await db.transaction(async (trx) => {
    const claimed = await trx('financial_goals').where({ year })
      .where((q) => q.whereNull('reminder_month').orWhereNot('reminder_month', stamp))
      .update({ reminder_month: stamp });
    if (!claimed) return 0;
    for (const [email, data] of mails) await queueEmail(null, email, 'goal_reminder', data, { trx });
    return mails.length;
  });
  if (sent) {
    logger.info(`Goal reminder: queued ${sent} mail(s) for ${stamp}`);
    await logActivity('goal_reminder_sent', { month: stamp, recipients: sent }, null, { type: 'system', name: null });
  }
  return { sent };
}

module.exports = { getReminderSettings, saveReminderSettings, runGoalReminderPass };
