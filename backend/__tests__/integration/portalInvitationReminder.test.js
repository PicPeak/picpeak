/**
 * Reminder for portal invitations nobody accepted (migration 394,
 * portalInvitationReminderService). One reminder per invitation, after the
 * configured days, never for accepted / expired / contact invitations; the
 * invitation's token is rotated so the reminder carries a working link; email
 * and WhatsApp each follow their own setting.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'portal-invitation-reminder-test-secret';

const { bootCrmDb, seedMinimal } = require('./helpers/crmDb');
const { capabilityTokenColumns, digestCapabilityToken } = require('../../src/utils/capabilityToken');
const { decryptEmailData, whatsappSealType } = require('../../src/utils/emailQueueEncryption');

jest.setTimeout(120000);

const DAY = 86400000;
let db; let cleanup; let adminId; let service;
let seq = 0;

async function setSetting(key, value) {
  await db('app_settings')
    .insert({ setting_key: key, setting_value: JSON.stringify(value), setting_type: 'crm' })
    .onConflict('setting_key').merge();
}
async function setFlag(key, value) {
  await db('feature_flags').where({ key }).del();
  await db('feature_flags').insert({ key, value });
  require('../../src/middleware/requireFeatureFlag').invalidateFeatureFlagCache();
}

async function invite({ ageDays = 3, expiresInDays = 4, extra = {} } = {}) {
  seq += 1;
  const email = `invitee${seq}@example.com`;
  const token = `${'0'.repeat(62)}${String(seq).padStart(2, '0')}`;
  const [row] = await db('customer_invitations').insert({
    email,
    ...capabilityTokenColumns(token),
    invited_by: adminId,
    created_at: new Date(Date.now() - ageDays * DAY).toISOString(),
    expires_at: new Date(Date.now() + expiresInDays * DAY).toISOString(),
    ...extra,
  }).returning('id');
  return { id: row.id ?? row, email, token };
}

const mailsTo = (email) => db('email_queue').where({ recipient_email: email, email_type: 'customer_invitation_reminder' });

function linkToken(link) {
  const match = /\/customer\/invite\/([a-f0-9]{64})$/.exec(link || '');
  return match ? match[1] : null;
}

beforeAll(async () => {
  ({ db, cleanup } = await bootCrmDb());
  ({ adminId } = await seedMinimal(db));
  await setFlag('customerPortal', true);
  await setSetting('crm_portal_invitation_reminder_days', 2);
  service = require('../../src/services/portalInvitationReminderService');
});
afterAll(async () => { if (cleanup) await cleanup(); });

test('reminds an old open invitation once by email, with a new working link', async () => {
  const inv = await invite();
  const fresh = await invite({ ageDays: 1 });

  await service.runPortalInvitationReminderPass();

  const mails = await mailsTo(inv.email);
  expect(mails).toHaveLength(1);
  // The link is sealed in the queue like the invitation mail itself.
  expect(mails[0].status).toBe('protected_pending');
  expect(String(mails[0].email_data)).not.toContain('/customer/invite/');
  const data = decryptEmailData('customer_invitation_reminder', JSON.parse(mails[0].email_data), inv.email);
  const newToken = linkToken(data.invite_link);
  expect(newToken).toBeTruthy();
  expect(newToken).not.toBe(inv.token);

  const row = await db('customer_invitations').where({ id: inv.id }).first();
  expect(row.token_digest).toBe(digestCapabilityToken(newToken));
  expect(row.reminder_sent_at).toBeTruthy();
  expect(await mailsTo(fresh.email)).toHaveLength(0);

  // The accept page looks the link up by its digest (validateInvitationToken;
  // not called here: its `expires_at > new Date()` hits the Jest+SQLite Date
  // landmine); the old link's digest is gone.
  expect(await db('customer_invitations').where({ token_digest: digestCapabilityToken(newToken) }).first())
    .toMatchObject({ id: inv.id, email: inv.email });
  expect(await db('customer_invitations').where({ token_digest: digestCapabilityToken(inv.token) }).first()).toBeUndefined();

  await service.runPortalInvitationReminderPass();
  expect(await mailsTo(inv.email)).toHaveLength(1);
});

test('skips accepted, expired and contact invitations', async () => {
  const accepted = await invite({ extra: { accepted_at: new Date().toISOString() } });
  const expired = await invite({ ageDays: 8, expiresInDays: -1 });
  const [contactCustomer] = await db('customer_accounts').insert({ email: `holder${seq}@example.com`, is_active: 1 }).returning('id');
  const [contact] = await db('customer_contacts').insert({
    customer_account_id: contactCustomer.id ?? contactCustomer, email: `contact${seq}@example.com`, is_active: 1,
  }).returning('id');
  const ofContact = await invite({ extra: { contact_id: contact.id ?? contact } });

  await service.runPortalInvitationReminderPass();
  for (const inv of [accepted, expired, ofContact]) {
    expect(await mailsTo(inv.email)).toHaveLength(0);
    expect((await db('customer_invitations').where({ id: inv.id }).first()).token_digest).toBe(digestCapabilityToken(inv.token));
  }
});

test('does nothing while the days setting is 0 or the portal is off', async () => {
  const inv = await invite();
  await setSetting('crm_portal_invitation_reminder_days', 0);
  await service.runPortalInvitationReminderPass();
  await setSetting('crm_portal_invitation_reminder_days', 2);
  await setFlag('customerPortal', false);
  await service.runPortalInvitationReminderPass();
  await setFlag('customerPortal', true);
  expect(await mailsTo(inv.email)).toHaveLength(0);
  expect((await db('customer_invitations').where({ id: inv.id }).first()).reminder_sent_at).toBeNull();
});

describe('WhatsApp', () => {
  beforeAll(async () => {
    await setFlag('whatsapp', true);
    await setSetting('crm_portal_invitation_reminder_whatsapp', true);
    await db('whatsapp_configs').insert({ enabled: true, phone_number_id: '123', access_token: 'token', template_name: 'gallery_ready' });
    await db('whatsapp_message_templates').insert({
      message_type: 'portal_invitation_reminder', template_name: 'portal_nudge', template_language: '',
      template_params: JSON.stringify(['customer_name', 'invitation_link']), enabled: true,
    });
  });

  async function passiveCustomer(email, extra = {}) {
    await db('customer_accounts').insert({
      email, display_name: 'Passive', is_active: 1, phone: '+41 79 123 45 67', whatsapp_opt_in: 1, ...extra,
    });
  }

  test('sends email and WhatsApp to an opted-in passive customer, both with the same new link', async () => {
    const inv = await invite();
    await passiveCustomer(inv.email);
    await service.runPortalInvitationReminderPass();

    const [mail] = await mailsTo(inv.email);
    const mailToken = linkToken(decryptEmailData('customer_invitation_reminder', JSON.parse(mail.email_data), inv.email).invite_link);
    const [wa] = await db('whatsapp_queue').where({ message_type: 'portal_invitation_reminder', recipient_phone: '+41791234567' });
    expect(wa).toBeTruthy();
    expect(String(wa.message_data)).not.toContain('/customer/invite/');
    const waData = decryptEmailData(whatsappSealType('portal_invitation_reminder'), JSON.parse(wa.message_data), wa.recipient_phone);
    expect(linkToken(waData.invitation_link)).toBe(mailToken);
  });

  test('WhatsApp only, template without the link: a nudge goes out and the original link keeps working', async () => {
    await setSetting('crm_portal_invitation_reminder_email', false);
    await db('whatsapp_message_templates').where({ message_type: 'portal_invitation_reminder' })
      .update({ template_params: JSON.stringify(['customer_name']) });
    try {
      const inv = await invite();
      await passiveCustomer(inv.email, { phone: '+41 79 555 44 33' });
      await service.runPortalInvitationReminderPass();
      expect(await db('whatsapp_queue').where({ recipient_phone: '+41795554433' })).toHaveLength(1);
      const row = await db('customer_invitations').where({ id: inv.id }).first();
      expect(row.reminder_sent_at).not.toBeNull();
      // Nothing carried a new link, so the old one was not replaced.
      expect(row.token_digest).toBe(digestCapabilityToken(inv.token));
    } finally {
      await db('whatsapp_message_templates').where({ message_type: 'portal_invitation_reminder' })
        .update({ template_params: JSON.stringify(['customer_name', 'invitation_link']) });
      await setSetting('crm_portal_invitation_reminder_email', true);
    }
  });

  test('WhatsApp only: no opt-in means nothing is sent and the link is left alone', async () => {
    await setSetting('crm_portal_invitation_reminder_email', false);
    try {
      const inv = await invite();
      await passiveCustomer(inv.email, { whatsapp_opt_in: 0, phone: '+41 79 765 43 21' });
      await service.runPortalInvitationReminderPass();
      expect(await mailsTo(inv.email)).toHaveLength(0);
      expect(await db('whatsapp_queue').where({ recipient_phone: '+41797654321' })).toHaveLength(0);
      const row = await db('customer_invitations').where({ id: inv.id }).first();
      expect(row.reminder_sent_at).toBeNull();
      expect(row.token_digest).toBe(digestCapabilityToken(inv.token));

      await db('customer_accounts').where({ email: inv.email }).update({ whatsapp_opt_in: 1 });
      await service.runPortalInvitationReminderPass();
      expect(await mailsTo(inv.email)).toHaveLength(0);
      expect(await db('whatsapp_queue').where({ recipient_phone: '+41797654321' })).toHaveLength(1);
    } finally {
      await setSetting('crm_portal_invitation_reminder_email', true);
    }
  });
});

test('a failed queue insert leaves the invitation and its original link untouched', async () => {
  const { id, token } = await invite();
  const emailProcessor = require('../../src/services/emailProcessor');
  const spy = jest.spyOn(emailProcessor, 'queueEmail').mockRejectedValueOnce(new Error('connection lost'));
  try {
    await service.runPortalInvitationReminderPass();
  } finally {
    spy.mockRestore();
  }
  const row = await db('customer_invitations').where({ id }).first();
  expect(row.reminder_sent_at).toBeNull();
  expect(row.token_digest).toBe(digestCapabilityToken(token));
  // The next pass reminds it normally.
  await service.runPortalInvitationReminderPass();
  expect((await db('customer_invitations').where({ id }).first()).reminder_sent_at).not.toBeNull();
});
