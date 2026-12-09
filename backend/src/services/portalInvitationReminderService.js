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

/** Remind one invitation; true when something was queued. */
async function remindInvitation(invitation, settings, whatsappReady, now) {
  // A passive customer with this address may be reachable by WhatsApp.
  const customer = whatsappReady
    ? await db('customer_accounts').whereRaw('LOWER(email) = ?', [String(invitation.email).toLowerCase()]).first()
    : null;
  const sendWhatsapp = Boolean(customer && whatsappMessaging.customerPhone(customer).phone);
  if (!settings.email && !sendWhatsapp) return false; // nothing could carry the new link

  // Claim + rotate in one conditional write: a second replica, an acceptance
  // or a cancellation in between leaves zero rows and this run stands down.
  const token = crypto.randomBytes(32).toString('hex');
  const stamp = new Date(now).toISOString();
  const claimed = await db('customer_invitations')
    .where({ id: invitation.id })
    .whereNull('accepted_at')
    .whereNull('reminder_sent_at')
    .where('token_digest', invitation.token_digest)
    .update({ ...capabilityTokenColumns(token), reminder_sent_at: stamp });
  if (claimed !== 1) return false;

  const rotated = capabilityTokenColumns(token);
  try {
    const link = `${await whatsappMessaging.frontendBase()}/customer/invite/${token}`;
    const expiresAt = new Date(toMillis(invitation.expires_at)).toISOString();
    const businessName = await whatsappMessaging.businessName();
    const channels = [];
    if (settings.email) {
      await emailProcessor.queueEmail(null, invitation.email, 'customer_invitation_reminder', {
        invite_link: link,
        expires_at: expiresAt,
        business_name: businessName,
      });
      channels.push('email');
    }
    if (sendWhatsapp) {
      try {
        const res = await whatsappMessaging.queueForCustomer({
          customer,
          messageType: 'portal_invitation_reminder',
          data: { invitation_link: link, expiry_date: expiresAt, business_name: businessName },
          channelChecked: true,
        });
        if (res.queued) channels.push('whatsapp');
      } catch (err) {
        // The email (if any) already carries the new link, so the rotation
        // stands; only with nothing queued is it handed back below.
        logger.error('Portal invitation reminder WhatsApp failed', { invitationId: invitation.id, err: err.message });
      }
    }
    if (channels.length === 0) throw new Error('no channel queued the reminder');
    await logActivity('customer_invitation_reminded',
      { invitationId: invitation.id, channels }, null, { type: 'system', name: null });
    return true;
  } catch (err) {
    // Hand the invitation back as it was: the earlier link works again and
    // a later run may retry.
    await db('customer_invitations')
      .where({ id: invitation.id, token_digest: rotated.token_digest })
      .update({ token: invitation.token, token_digest: invitation.token_digest, reminder_sent_at: null });
    throw err;
  }
}

module.exports = { runPortalInvitationReminderPass, _internal: { reminderSettings } };
