/**
 * Per-kind WhatsApp templates (migration 394): the processor sends each
 * reminder kind with its own Meta template, language and parameter order,
 * refuses to send a kind whose template was switched off, and keeps the
 * portal-invitation link sealed while waiting and masked once final. The
 * gallery notice keeps its whatsapp_configs template.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'whatsapp-templates-test-secret';

const mockSend = jest.fn();
jest.mock('../../src/services/whatsappService', () => ({
  ...jest.requireActual('../../src/services/whatsappService'),
  sendWhatsAppMessage: (...args) => mockSend(...args),
}));

const { bootCrmDb, seedMinimal } = require('../integration/helpers/crmDb');

jest.setTimeout(120000);

let db; let cleanup; let processor;
const TOKEN = 'a'.repeat(64);
const LINK = `https://photos.example/customer/invite/${TOKEN}`;

const stored = async (id) => {
  const raw = (await db('whatsapp_queue').where('id', id).first()).message_data;
  return typeof raw === 'string' ? raw : JSON.stringify(raw);
};
const lastId = async () => (await db('whatsapp_queue').orderBy('id', 'desc').first()).id;

beforeAll(async () => {
  ({ db, cleanup } = await bootCrmDb());
  await seedMinimal(db);
  await db('whatsapp_configs').insert({
    enabled: true, phone_number_id: '123', access_token: 'token', template_name: 'gallery_ready', template_language: 'de_DE',
  });
  await db('whatsapp_message_templates').insert([
    {
      message_type: 'event_reminder', template_name: 'wedding_soon', template_language: 'en_US',
      template_params: JSON.stringify(['event_date', 'customer_name', 'days_until', 'gallery_link']), enabled: true,
    },
    {
      message_type: 'portal_invitation_reminder', template_name: 'portal_nudge', template_language: '',
      template_params: JSON.stringify(['invitation_link']), enabled: true,
    },
    { message_type: 'custom_1', template_name: 'off_slot', template_language: '', template_params: '', enabled: false },
  ]);
  processor = require('../../src/services/whatsappProcessor');
});

afterAll(async () => { if (cleanup) await cleanup(); });
beforeEach(async () => {
  mockSend.mockReset();
  mockSend.mockResolvedValue({ messageId: 'm1' });
  await db('whatsapp_queue').del();
});

test('a reminder kind goes out with its own template, pinned language and parameter order', async () => {
  await processor.queueWhatsapp(7, '+491700000010', 'event_reminder', {
    customer_name: 'Ada', event_name: 'Harbour Wedding', event_date: '2026-12-24', days_until: 7, language: 'de',
  });
  await processor.processWhatsAppQueue();

  expect(mockSend).toHaveBeenCalledTimes(1);
  const [phone, config, language, components] = mockSend.mock.calls[0];
  expect(phone).toBe('+491700000010');
  expect(config.template_name).toBe('wedding_soon');
  // The template's language wins over the customer's.
  expect(language).toBe('en_US');
  // gallery_link is not an event_reminder parameter and was dropped.
  expect(components).toEqual(['12/24/2026', 'Ada', '7']);
  expect((await db('whatsapp_queue').where('id', await lastId()).first()).status).toBe('sent');
});

test('the gallery notice still uses the whatsapp_configs template', async () => {
  await processor.queueWhatsapp(7, '+491700000011', 'gallery_created', {
    customer_name: 'Ada', event_name: 'Harbour Wedding', gallery_link: 'https://photos.example/g', language: null,
  });
  await processor.processWhatsAppQueue();
  expect(mockSend.mock.calls[0][1].template_name).toBe('gallery_ready');
  expect(mockSend.mock.calls[0][2]).toBe('de_DE');
  expect(mockSend.mock.calls[0][3]).toHaveLength(5);
});

test('a kind whose template is not enabled is failed, not sent', async () => {
  await processor.queueWhatsapp(null, '+491700000012', 'custom_1', { customer_name: 'Ada' });
  await processor.processWhatsAppQueue();
  expect(mockSend).not.toHaveBeenCalled();
  const row = await db('whatsapp_queue').where('id', await lastId()).first();
  expect(row.status).toBe('failed');
  expect(row.error_message).toMatch(/No enabled WhatsApp template for message type custom_1/);
});

test('the invitation link is sealed while waiting and masked once sent', async () => {
  await processor.queueWhatsapp(null, '+491700000013', 'portal_invitation_reminder', {
    customer_name: 'Ada', invitation_link: LINK, expiry_date: '2026-12-30T10:00:00.000Z',
  });
  const id = await lastId();
  expect(await stored(id)).not.toContain(TOKEN);
  expect(await stored(id)).not.toContain('Ada');

  await processor.processWhatsAppQueue();
  expect(mockSend.mock.calls[0][1].template_name).toBe('portal_nudge');
  expect(mockSend.mock.calls[0][3]).toEqual([LINK]);
  const row = await db('whatsapp_queue').where('id', id).first();
  expect(row.status).toBe('sent');
  expect(await stored(id)).not.toContain(TOKEN);
  expect(JSON.parse(await stored(id)).customer_name).toBe('Ada');
});

test('parameter lists are whitelisted per kind', () => {
  const { parseMessageTypeParams } = require('../../src/services/whatsappTemplates');
  expect(parseMessageTypeParams('["invitation_link","gallery_link","invitation_link",3]', 'portal_invitation_reminder'))
    .toEqual(['invitation_link']);
  expect(parseMessageTypeParams('not json', 'event_reminder')).toEqual(['customer_name', 'event_name', 'event_date']);
  expect(parseMessageTypeParams(['password_line'], 'custom_2')).toEqual(['customer_name', 'event_name']);
});

describe('delivery-time guards', () => {
  const customer = async (fields = {}) => {
    const [{ id }] = await db('customer_accounts').insert({
      email: `wa-${Math.random().toString(16).slice(2)}@example.test`, phone: '+49 170 0000020',
      is_active: true, whatsapp_opt_in: true, whatsapp_opt_in_at: new Date().toISOString(), ...fields,
    }).returning('id');
    return Number(id);
  };
  const queueFor = (owner, phone = '+491700000020') => processor.queueWhatsapp(7, phone, 'event_reminder',
    { customer_name: 'Ada', event_date: '2026-12-24', days_until: 7 }, { customerAccountId: owner });

  test('a customer who withdrew consent after queueing gets nothing', async () => {
    const owner = await customer();
    await queueFor(owner);
    await db('customer_accounts').where({ id: owner }).update({ whatsapp_opt_in: false });
    await processor.processWhatsAppQueue();
    expect(mockSend).not.toHaveBeenCalled();
    expect(await db('whatsapp_queue').where('id', await lastId()).first()).toMatchObject({
      status: 'cancelled', error_message: 'Customer withdrew WhatsApp consent',
    });
  });

  test('a changed number is not messaged at the old one', async () => {
    const owner = await customer();
    await queueFor(owner);
    await db('customer_accounts').where({ id: owner }).update({ phone: '+49 170 0000099' });
    await processor.processWhatsAppQueue();
    expect(mockSend).not.toHaveBeenCalled();
    expect((await db('whatsapp_queue').where('id', await lastId()).first()).status).toBe('cancelled');
  });

  test('a row cancelled while the batch is in flight is neither sent nor revived', async () => {
    const owner = await customer();
    await queueFor(owner);
    await queueFor(owner);
    const [first, second] = (await db('whatsapp_queue').orderBy('id')).map((r) => r.id);
    // Erasure lands while the first message is being sent.
    mockSend.mockImplementationOnce(async () => {
      await db('whatsapp_queue').where({ id: second }).update({ status: 'cancelled' });
      return { messageId: 'm1' };
    });
    await processor.processWhatsAppQueue();
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect((await db('whatsapp_queue').where({ id: first }).first()).status).toBe('sent');
    expect((await db('whatsapp_queue').where({ id: second }).first()).status).toBe('cancelled');
  });

  test('a transient failure returns the row to the queue; a stale claim is released', async () => {
    const owner = await customer();
    await queueFor(owner);
    mockSend.mockRejectedValueOnce(new Error('temporary'));
    await processor.processWhatsAppQueue();
    expect(await db('whatsapp_queue').where('id', await lastId()).first()).toMatchObject({ status: 'pending', retry_count: 1 });
    // A processor that died mid-send left this claim behind.
    await db('whatsapp_queue').where('id', await lastId())
      .update({ status: 'sending', claimed_at: new Date(Date.now() - 60 * 60 * 1000).toISOString() });
    await processor.processWhatsAppQueue();
    expect((await db('whatsapp_queue').where('id', await lastId()).first()).status).toBe('sent');
  });
});
