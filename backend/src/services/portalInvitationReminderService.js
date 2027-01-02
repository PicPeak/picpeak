'use strict';

/**
 * Reminder for customer-portal invitations nobody accepted (migration 394).
 *
 * `crm_portal_invitation_reminder_days` (0 / empty = off): once an
 * invitation is that many days old and still open (not accepted, not
 * expired), ONE reminder goes out — by email
 * (`crm_portal_invitation_reminder_email`, default on) and/or by WhatsApp
 * (`crm_portal_invitation_reminder_whatsapp`; only to a customer account with
 * that address that opted in and has a phone, see whatsappMessaging).
 * `customer_invitations.reminder_sent_at` is the send-once stamp.
 *
 * The link: invitation tokens are stored only as a digest
 * (utils/capabilityToken), so the original link cannot be sent again. The
 * reminder rotates the invitation's token in place — the same row, the same
 * expiry — and sends the new link. The earlier link stops working, the same
 * "one live token per invitation" rule createInvitation keeps. Nothing is
 * rotated unless at least one channel can deliver the new link; if queueing
 * fails after the rotation, the previous digest and stamp are put back.
 *
 * Only the account holder's invitations (contact_id IS NULL) are reminded;
 * invitations of further contacts are left alone.
 *
 * Runs from the hourly CRM scheduler tick (invoiceSchedulerService), and only
 * while the `customerPortal` feature flag is on.
 */

const crypto = require('crypto');
const { db, logActivity } = require('../database/db');
const logger = require('../utils/logger');
const { getAppSetting } = require('../utils/appSettings');
const { toMillis } = require('../utils/queueTimestamps');
const { capabilityTokenColumns } = require('../utils/capabilityToken');
const { isFeatureEnabled } = require('../middleware/requireFeatureFlag');
const emailProcessor = require('./emailProcessor');
const whatsappMessaging = require('./whatsappMessaging');

const DAY_MS = 24 * 60 * 60 * 1000;

const isOn = (v) => v === true || v === 'true' || v === 1 || v === '1';

async function reminderSettings() {
  const days = Number(await getAppSetting('crm_portal_invitation_reminder_days', 0));
  const emailSetting = await getAppSetting('crm_portal_invitation_reminder_email', true);
  return {
    days: Number.isFinite(days) && days > 0 ? days : 0,
    // Missing row = on (the migration seeds it on).
    email: emailSetting === null || emailSetting === undefined ? true : isOn(emailSetting),
    whatsapp: isOn(await getAppSetting('crm_portal_invitation_reminder_whatsapp', false)),
  };
}

async function runPortalInvitationReminderPass(now = Date.now()) {
  const result = { scanned: 0, reminded: 0 };
  if (!(await isFeatureEnabled('customerPortal'))) return { ...result, disabled: true };
  const settings = await reminderSettings();
  if (!settings.days || (!settings.email && !settings.whatsapp)) return { ...result, disabled: true };

  const whatsappReady = settings.whatsapp
    && (await whatsappMessaging.channelStatus('portal_invitation_reminder')).ready;

  // Open invitations are few; the time checks run in JS (toMillis) because
  // the engines hand timestamps back in different shapes.
  const open = await db('customer_invitations')
    .whereNull('accepted_at')
    .whereNull('reminder_sent_at')
    .whereNull('contact_id')
    .select('id', 'email', 'token', 'token_digest', 'expires_at', 'created_at');
  result.scanned = open.length;

  for (const invitation of open) {
    try {
      const created = toMillis(invitation.created_at);
      const expires = toMillis(invitation.expires_at);
      if (created === null || expires === null) continue;
      if (expires <= now) continue;
      if (now - created < settings.days * DAY_MS) continue;
      if (await remindInvitation(invitation, settings, whatsappReady, now)) result.reminded += 1;
    } catch (err) {
      logger.error('Portal invitation reminder failed', { invitationId: invitation.id, err: err.message });
    }
  }
  if (result.reminded) logger.info(`Portal invitations: queued ${result.reminded} reminder(s)`);
  return result;
}

/**
 * Remind one invitation; true when something was queued. The token rotation
 * and the queue rows commit in one transaction: a crash or lost connection in
 * between leaves the invitation untouched (old link valid, no stamp), never a
 * rotated token that no queued message carries.
 */
async function remindInvitation(invitation, settings, whatsappReady, now) {
  // Everything read from the global connection happens before the
  // transaction (SQLite has one writer connection).
  const customer = whatsappReady
    ? await db('customer_accounts').whereRaw('LOWER(email) = ?', [String(invitation.email).toLowerCase()]).first()
    : null;
  const sendWhatsapp = Boolean(customer && whatsappMessaging.customerPhone(customer).phone);
  if (!settings.email && !sendWhatsapp) return false; // nothing to send
  // The token is rotated only when a message carries the new link: the email
  // always does, the WhatsApp template only if invitation_link is one of its
  // parameters. A WhatsApp-only nudge without the link leaves the original
  // link working.
  const whatsappCarriesLink = sendWhatsapp && (await whatsappLinkParameter());
  const rotate = settings.email || whatsappCarriesLink;

  const token = crypto.randomBytes(32).toString('hex');
  const stamp = new Date(now).toISOString();
  const link = `${await whatsappMessaging.frontendBase()}/customer/invite/${token}`;
  const expiresAt = new Date(toMillis(invitation.expires_at)).toISOString();
  const businessName = await whatsappMessaging.businessName();

  const channels = await db.transaction(async (trx) => {
    const claimed = await trx('customer_invitations')
      .where({ id: invitation.id })
      .whereNull('accepted_at')
      .whereNull('reminder_sent_at')
      .where('token_digest', invitation.token_digest)
      .update({ ...(rotate ? capabilityTokenColumns(token) : {}), reminder_sent_at: stamp });
    if (claimed !== 1) return [];
    const queued = [];
    if (settings.email) {
      const ok = await emailProcessor.queueEmail(null, invitation.email, 'customer_invitation_reminder', {
        invite_link: link,
        expires_at: expiresAt,
        business_name: businessName,
      }, { trx });
      if (ok === true) queued.push('email'); // false: no recipient; 'suppressed': opted out
    }
    if (sendWhatsapp) {
      const res = await whatsappMessaging.queueForCustomer({
        customer,
        messageType: 'portal_invitation_reminder',
        data: { ...(rotate ? { invitation_link: link } : {}), expiry_date: expiresAt, business_name: businessName },
        channelChecked: true,
        trx,
      });
      if (res.queued) queued.push('whatsapp');
    }
    // Nothing carries the new link: roll the rotation back.
    if (queued.length === 0) throw new NothingQueued();
    return queued;
  }).catch((err) => {
    if (err instanceof NothingQueued) return [];
    throw err;
  });
  if (channels.length === 0) return false;
  await logActivity('customer_invitation_reminded',
    { invitationId: invitation.id, channels }, null, { type: 'system', name: null });
  if (channels.includes('email')) {
    // A passive account the invitation would promote, if there is one. The
    // invitation link is a credential: it never goes out.
    const account = customer || await db('customer_accounts')
      .whereRaw('LOWER(email) = ?', [String(invitation.email).toLowerCase()]).first()
      .catch(() => null);
    await require('./webhookService').fireReminderSent({
      reminderType: 'portal_invitation',
      templateKey: 'customer_invitation_reminder',
      customer: account || null,
      recipient: { email: invitation.email },
      subject: { type: 'customer_invitation', id: invitation.id },
      details: { invitation: { id: invitation.id, expires_at: expiresAt } },
    });
  }
  return true;
}

class NothingQueued extends Error {}

/** Whether the portal_invitation_reminder template sends the invitation link. */
async function whatsappLinkParameter() {
  const { getMessageTemplate } = require('./whatsappProcessor');
  const { parseMessageTypeParams } = require('./whatsappTemplates');
  const template = await getMessageTemplate('portal_invitation_reminder');
  return Boolean(template)
    && parseMessageTypeParams(template.template_params, 'portal_invitation_reminder').includes('invitation_link');
}

module.exports = { runPortalInvitationReminderPass, _internal: { reminderSettings } };
