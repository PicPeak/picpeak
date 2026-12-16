/**
 * Newsletter campaigns — render, recipients, queue, processor hook (#1264).
 *
 * These run against a real (temp SQLite) DB because the interesting parts of
 * this feature are all row-level: which customers are selected, what
 * `scheduled_at` values get written, whether the transaction rolls back, and
 * whether an opt-out that lands AFTER queueing still stops the send.
 */

const { bootCrmDb, seedMinimal } = require('./helpers/crmDb');

describe('newsletter campaigns', () => {
  let db;
  let cleanup;
  let adminId;
  let newsletterService;

  beforeAll(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'newsletter-test-secret';
    ({ db, cleanup } = await bootCrmDb());
    ({ adminId } = await seedMinimal(db));
    newsletterService = require('../../src/services/newsletterService');
  }, 120000);

  afterAll(async () => {
    if (cleanup) await cleanup();
  });

  beforeEach(async () => {
    await db('email_campaign_recipients').del();
    await db('email_queue').del();
    await db('email_campaigns').del();
    await db('customer_accounts').del();
  });

  async function seedCustomer(overrides = {}) {
    const row = {
      email: `c${Math.random().toString(36).slice(2, 10)}@example.com`,
      first_name: 'Alex',
      last_name: 'Sample',
      display_name: 'Alex Sample',
      company_name: 'Sample & Co',
      preferred_language: 'en',
      is_active: 1,
      marketing_opt_out: 0,
      created_at: new Date().toISOString(),
      ...overrides,
    };
    const [id] = await db('customer_accounts').insert(row).returning('id');
    return { id: typeof id === 'object' ? id.id : id, ...row };
  }

  async function seedCampaign(overrides = {}) {
    return await newsletterService.createCampaign({
      name: 'Spring news',
      subject: 'Our spring offers',
      bodyHtml: '<p>Hi {{first_name}}, welcome!</p>',
      ...overrides,
    }, adminId);
  }

  // ---- recipients --------------------------------------------------------

  describe('resolveRecipients', () => {
    it('selects active, opted-in customers with an email', async () => {
      await seedCustomer({ email: 'in@example.com' });
      const campaign = await seedCampaign();

      const { recipients, skippedOptOut } = await newsletterService.resolveRecipients(campaign);

      expect(recipients.map((r) => r.email)).toEqual(['in@example.com']);
      expect(skippedOptOut).toBe(0);
    });

    it('skips opted-out customers and counts them', async () => {
      await seedCustomer({ email: 'in@example.com' });
      await seedCustomer({ email: 'out@example.com', marketing_opt_out: 1 });
      const campaign = await seedCampaign();

      const { recipients, skippedOptOut } = await newsletterService.resolveRecipients(campaign);

      expect(recipients.map((r) => r.email)).toEqual(['in@example.com']);
      expect(skippedOptOut).toBe(1);
    });

    it('skips inactive customers', async () => {
      await seedCustomer({ email: 'in@example.com' });
      await seedCustomer({ email: 'gone@example.com', is_active: 0 });
      const campaign = await seedCampaign();

      const { recipients } = await newsletterService.resolveRecipients(campaign);
      expect(recipients.map((r) => r.email)).toEqual(['in@example.com']);
    });

    it('collapses duplicate addresses so one person is mailed once', async () => {
      await seedCustomer({ email: 'same@example.com' });
      await seedCustomer({ email: 'SAME@example.com' });
      const campaign = await seedCampaign();

      const { recipients } = await newsletterService.resolveRecipients(campaign);
      expect(recipients).toHaveLength(1);
    });

    it('scopes a manual campaign to the named ids only', async () => {
      const a = await seedCustomer({ email: 'a@example.com' });
      await seedCustomer({ email: 'b@example.com' });
      const campaign = await seedCampaign({
        recipientMode: 'manual', customerIds: [a.id],
      });

      const { recipients } = await newsletterService.resolveRecipients(campaign);
      expect(recipients.map((r) => r.email)).toEqual(['a@example.com']);
    });

    it('still honours opt-out inside a manual id list', async () => {
      const a = await seedCustomer({ email: 'a@example.com', marketing_opt_out: 1 });
      const campaign = await seedCampaign({ recipientMode: 'manual', customerIds: [a.id] });

      const { recipients, skippedOptOut } = await newsletterService.resolveRecipients(campaign);
      expect(recipients).toHaveLength(0);
      expect(skippedOptOut).toBe(1);
    });

    it('skips every row sharing an opted-out address', async () => {
      // #1285 review: unsubscribing flips only the row whose token was in the
      // mail. Filtering row-by-row skipped that one and still delivered to
      // the same inbox through the duplicate — so the link appeared to do
      // nothing.
      await seedCustomer({ email: 'shared@example.com', marketing_opt_out: 1 });
      await seedCustomer({ email: 'SHARED@example.com', marketing_opt_out: 0 });
      await seedCustomer({ email: 'other@example.com' });
      const campaign = await seedCampaign();

      const { recipients, skippedOptOut } = await newsletterService.resolveRecipients(campaign);

      expect(recipients.map((r) => r.email)).toEqual(['other@example.com']);
      // Counted once for the address, not once per row.
      expect(skippedOptOut).toBe(1);
    });

    it('honours an opted-out twin that is NOT in the manual selection', async () => {
      // The opted-out set is queried across every active customer, not just
      // the selected ids — otherwise picking the opted-in twin of an
      // unsubscribed account mails the address that opted out.
      await seedCustomer({ email: 'twin@example.com', marketing_opt_out: 1 });
      const selected = await seedCustomer({ email: 'TWIN@example.com', marketing_opt_out: 0 });
      const campaign = await seedCampaign({
        recipientMode: 'manual', customerIds: [selected.id],
      });

      const { recipients } = await newsletterService.resolveRecipients(campaign);
      expect(recipients).toHaveLength(0);
    });

    it('returns nobody for a manual campaign with no ids', async () => {
      await seedCustomer();
      const campaign = await seedCampaign({ recipientMode: 'manual', customerIds: [] });

      const { recipients } = await newsletterService.resolveRecipients(campaign);
      expect(recipients).toHaveLength(0);
    });
  });

  // ---- rendering ---------------------------------------------------------

  describe('renderForRecipient', () => {
    it('substitutes the customer variables', async () => {
      const customer = await seedCustomer({ first_name: 'Jamie', email: 'j@example.com' });
      const campaign = await seedCampaign({ bodyHtml: '<p>Hi {{first_name}} at {{company_name}}</p>' });

      const { html } = await newsletterService.renderForRecipient(campaign, customer);

      expect(html).toContain('Hi Jamie at Sample &amp; Co');
    });

    it('escapes customer data on substitution', async () => {
      // A customer's own company name is untrusted text — it must not be
      // able to inject markup by riding in through a variable.
      const customer = await seedCustomer({ company_name: '<script>alert(1)</script>' });
      const campaign = await seedCampaign({ bodyHtml: '<p>{{company_name}}</p>' });

      const { html } = await newsletterService.renderForRecipient(campaign, customer);

      expect(html).not.toContain('<script>alert(1)</script>');
      expect(html).toContain('&lt;script&gt;');
    });

    it('resolves {{#if}} blocks', async () => {
      const withCompany = await seedCustomer({ company_name: 'Acme' });
      const without = await seedCustomer({ company_name: null });
      const campaign = await seedCampaign({
        bodyHtml: '<p>Hi{{#if company_name}} from {{company_name}}{{/if}}!</p>',
      });

      expect((await newsletterService.renderForRecipient(campaign, withCompany)).html)
        .toContain('Hi from Acme!');
      expect((await newsletterService.renderForRecipient(campaign, without)).html)
        .toContain('Hi!');
    });

    it('includes a working unsubscribe URL for the recipient', async () => {
      const customer = await seedCustomer();
      const campaign = await seedCampaign({ bodyHtml: '<p><a href="{{unsubscribe_url}}">Stop</a></p>' });

      const { html } = await newsletterService.renderForRecipient(campaign, customer);

      const match = html.match(/\/api\/public\/newsletter\/unsubscribe\/([A-Za-z0-9_-]+)/);
      expect(match).not.toBeNull();
      expect(newsletterService.verifyUnsubscribeToken(match[1])).toBe(customer.id);
    });

    it('appends an unsubscribe link when the body omits the placeholder', async () => {
      // The opt-out design rests on every campaign carrying the link; a body
      // that simply leaves out {{unsubscribe_url}} must not break it.
      const customer = await seedCustomer();
      const campaign = await seedCampaign({ bodyHtml: '<p>No link in here</p>' });

      const { html } = await newsletterService.renderForRecipient(campaign, customer);

      const match = html.match(/\/api\/public\/newsletter\/unsubscribe\/([A-Za-z0-9_-]+)/);
      expect(match).not.toBeNull();
      expect(newsletterService.verifyUnsubscribeToken(match[1])).toBe(customer.id);
    });

    it('does not double up when the body places the link itself', async () => {
      const customer = await seedCustomer();
      const campaign = await seedCampaign({
        bodyHtml: '<p><a href="{{unsubscribe_url}}">Stop</a></p>',
      });

      const { html } = await newsletterService.renderForRecipient(campaign, customer);

      const links = html.match(/\/api\/public\/newsletter\/unsubscribe\//g) || [];
      expect(links).toHaveLength(1);
    });

    it('prefers the customer language over the campaign language', async () => {
      const german = await seedCustomer({ preferred_language: 'de' });
      const campaign = await seedCampaign({ language: 'en' });

      expect((await newsletterService.renderForRecipient(campaign, german)).language).toBe('de');
    });

    it('writes the appended unsubscribe link in the recipient language and carries it to the page', async () => {
      const polish = await seedCustomer({ preferred_language: 'pl' });
      const campaign = await seedCampaign({ bodyHtml: '<p>No link in here</p>', language: 'en' });

      const { html } = await newsletterService.renderForRecipient(campaign, polish);

      expect(html).toContain('Wypisz się z tych wiadomości');
      const match = html.match(/\/api\/public\/newsletter\/unsubscribe\/([A-Za-z0-9_-]+)\?lang=pl/);
      expect(match).not.toBeNull();
      expect(newsletterService.verifyUnsubscribeToken(match[1])).toBe(polish.id);
    });

    it('leaves the footer of every other language as it was', async () => {
      const german = await seedCustomer({ preferred_language: 'de' });
      const campaign = await seedCampaign({ bodyHtml: '<p>No link in here</p>', language: 'en' });

      const { html } = await newsletterService.renderForRecipient(campaign, german);

      expect(html).toContain('Unsubscribe from these emails');
      expect(html).not.toContain('?lang=');
    });

    it('falls back to the campaign language when the customer has none', async () => {
      const customer = await seedCustomer({ preferred_language: null });
      const campaign = await seedCampaign({ language: 'de' });

      expect((await newsletterService.renderForRecipient(campaign, customer)).language).toBe('de');
    });

    it('inlines the sanitized CSS into the body', async () => {
      const customer = await seedCustomer();
      const campaign = await seedCampaign({ bodyCss: '.cta { color: #fff; }' });

      const { html } = await newsletterService.renderForRecipient(campaign, customer);
      expect(html).toContain('.cta { color: #fff; }');
    });

    it('re-sanitizes a body that was stored unsanitized', async () => {
      // Simulates a row written by an older/buggier version: the render path
      // must not trust what is in the column.
      const customer = await seedCustomer();
      const campaign = await seedCampaign();
      await db('email_campaigns').where({ id: campaign.id })
        .update({ body_html: '<p>hi</p><script>alert(1)</script>' });
      const tainted = await newsletterService.getCampaign(campaign.id);

      const { html } = await newsletterService.renderForRecipient(tainted, customer);
      expect(html).not.toContain('alert(1)');
    });

    it('wraps the body in the standard email chrome', async () => {
      const customer = await seedCustomer();
      const campaign = await seedCampaign();

      const { html } = await newsletterService.renderForRecipient(campaign, customer);
      expect(html).toContain('<!DOCTYPE html>');
      expect(html).toContain('email-footer');
    });
  });

  // ---- unsubscribe tokens ------------------------------------------------

  describe('unsubscribe tokens', () => {
    it('round-trips a customer id', () => {
      const token = newsletterService.unsubscribeToken(4242);
      expect(newsletterService.verifyUnsubscribeToken(token)).toBe(4242);
    });

    it('rejects a tampered signature', () => {
      const token = newsletterService.unsubscribeToken(1);
      const decoded = Buffer.from(token, 'base64url').toString('utf8');
      const tampered = Buffer.from(decoded.replace(/.$/, 'f'), 'utf8').toString('base64url');
      expect(newsletterService.verifyUnsubscribeToken(tampered)).toBeNull();
    });

    it("rejects another customer's id spliced onto a valid signature", () => {
      const token = newsletterService.unsubscribeToken(1);
      const sig = Buffer.from(token, 'base64url').toString('utf8').split('.')[1];
      const forged = Buffer.from(`2.${sig}`, 'utf8').toString('base64url');
      expect(newsletterService.verifyUnsubscribeToken(forged)).toBeNull();
    });

    it.each([['', 'empty'], ['not-a-token', 'garbage'], ['!!!', 'non-base64']])
      ('rejects %s (%s)', (token) => {
        expect(newsletterService.verifyUnsubscribeToken(token)).toBeNull();
      });

    it('rejects null and non-strings', () => {
      expect(newsletterService.verifyUnsubscribeToken(null)).toBeNull();
      expect(newsletterService.verifyUnsubscribeToken(undefined)).toBeNull();
      expect(newsletterService.verifyUnsubscribeToken(123)).toBeNull();
    });
  });

  // ---- queueing ----------------------------------------------------------

  describe('queueCampaign', () => {
    it('writes one queue row and one recipient row per recipient', async () => {
      await seedCustomer({ email: 'a@example.com' });
      await seedCustomer({ email: 'b@example.com' });
      const campaign = await seedCampaign();

      const result = await newsletterService.queueCampaign(campaign.id, adminId);

      expect(result.queued).toBe(2);
      const queue = await db('email_queue').where({ campaign_id: campaign.id });
      expect(queue).toHaveLength(2);
      expect(queue.every((r) => r.email_type === 'newsletter')).toBe(true);
      expect(queue.every((r) => r.origin === 'campaign')).toBe(true);
      expect(queue.every((r) => r.status === 'pending')).toBe(true);
      expect(await db('email_campaign_recipients').where({ campaign_id: campaign.id }))
        .toHaveLength(2);
    });

    it('staggers scheduled_at by the send rate', async () => {
      for (let i = 0; i < 5; i += 1) await seedCustomer({ email: `r${i}@example.com` });
      const campaign = await seedCampaign({ sendRatePerMinute: 2 });

      await newsletterService.queueCampaign(campaign.id, adminId);

      const rows = await db('email_queue')
        .where({ campaign_id: campaign.id }).orderBy('id', 'asc');
      const minutes = rows.map((r) => Math.round(
        (new Date(r.scheduled_at).getTime() - new Date(rows[0].scheduled_at).getTime()) / 60000
      ));
      // 2 per minute → minute 0, 0, 1, 1, 2.
      expect(minutes).toEqual([0, 0, 1, 1, 2]);
    });

    it('writes queue timestamps in the engine shape the processor compares', async () => {
      // #1285 review: storing ISO TEXT in a column the processor compares
      // against a Date-bound value meant SQLite never matched the row — every
      // INTEGER sorts below every TEXT — so campaigns silently sent nothing
      // on SQLite installs.
      //
      // The due-predicate itself CANNOT be exercised here: under jest a
      // sandbox-created Date binds as a string (the landmine documented in
      // CLAUDE.md), so `INTEGER <= TEXT` is trivially true and every row
      // reads as due whatever the fix does. So assert the stored SHAPE
      // against the production shape utils/queueTimestamps documents for
      // this engine instead.
      await seedCustomer({ email: 'a@example.com' });
      const campaign = await seedCampaign();
      await newsletterService.queueCampaign(campaign.id, adminId);

      const [row] = await db('email_queue').where({ campaign_id: campaign.id });

      // SQLite: epoch ms, exactly what queueEmail's Date becomes through the
      // native binding. Never an ISO string, which is what regressed.
      expect(typeof row.scheduled_at).toBe('number');
      expect(typeof row.created_at).toBe('number');
      expect(Number.isFinite(row.scheduled_at)).toBe(true);
      // Still a sane instant, not a truncated or NaN value.
      expect(Math.abs(row.scheduled_at - Date.now())).toBeLessThan(120000);
    });

    it('clamps an absurd send rate', async () => {
      await seedCustomer();
      const campaign = await seedCampaign({ sendRatePerMinute: 100000 });

      const result = await newsletterService.queueCampaign(campaign.id, adminId);
      expect(result.sendRatePerMinute).toBe(newsletterService.MAX_RATE_PER_MINUTE);
    });

    it('moves the campaign to queued and records the recipient count', async () => {
      await seedCustomer();
      const campaign = await seedCampaign();

      await newsletterService.queueCampaign(campaign.id, adminId);

      const after = await newsletterService.getCampaign(campaign.id);
      expect(after.status).toBe('queued');
      expect(after.recipient_count).toBe(1);
      expect(after.queued_at).toBeTruthy();
    });

    it('refuses to queue a campaign twice', async () => {
      await seedCustomer();
      const campaign = await seedCampaign();
      await newsletterService.queueCampaign(campaign.id, adminId);

      await expect(newsletterService.queueCampaign(campaign.id, adminId))
        .rejects.toMatchObject({ statusCode: 409 });
    });

    it('refuses to queue with no recipients', async () => {
      const campaign = await seedCampaign();
      await expect(newsletterService.queueCampaign(campaign.id, adminId))
        .rejects.toMatchObject({ statusCode: 400 });
    });

    it('refuses to queue an empty body', async () => {
      await seedCustomer();
      const campaign = await seedCampaign({ bodyHtml: '' });
      await expect(newsletterService.queueCampaign(campaign.id, adminId))
        .rejects.toMatchObject({ statusCode: 400 });
    });

    it('leaves nothing behind when the transaction fails', async () => {
      await seedCustomer({ email: 'a@example.com' });
      await seedCustomer({ email: 'b@example.com' });
      const campaign = await seedCampaign();

      // Force the second insert to fail: a unique (campaign_id,
      // customer_account_id) row already exists for one of them.
      const [{ id: firstId }] = await db('customer_accounts').select('id').orderBy('id').limit(1);
      await db('email_campaign_recipients').insert({
        campaign_id: campaign.id, customer_account_id: firstId,
        email: 'a@example.com', status: 'queued', created_at: new Date().toISOString(),
      });

      await expect(newsletterService.queueCampaign(campaign.id, adminId)).rejects.toThrow();

      // A partial queue — half a customer list mailed — is the outcome the
      // transaction exists to prevent.
      expect(await db('email_queue').where({ campaign_id: campaign.id })).toHaveLength(0);
      expect((await newsletterService.getCampaign(campaign.id)).status).toBe('draft');
    });
  });

  // ---- cancel ------------------------------------------------------------

  describe('cancel', () => {
    it('removes pending rows and leaves sent ones alone', async () => {
      await seedCustomer({ email: 'a@example.com' });
      await seedCustomer({ email: 'b@example.com' });
      const campaign = await seedCampaign();
      await newsletterService.queueCampaign(campaign.id, adminId);

      // Pretend the first one already went out.
      const rows = await db('email_queue').where({ campaign_id: campaign.id }).orderBy('id');
      await db('email_queue').where({ id: rows[0].id })
        .update({ status: 'sent', sent_at: new Date().toISOString() });
      await db('email_campaign_recipients')
        .where({ campaign_id: campaign.id, email_queue_id: rows[0].id })
        .update({ status: 'sent' });

      const result = await newsletterService.cancel(campaign.id, adminId);

      expect(result.cancelled).toBe(1);
      const remaining = await db('email_queue').where({ campaign_id: campaign.id });
      expect(remaining).toHaveLength(1);
      expect(remaining[0].status).toBe('sent');
      expect((await newsletterService.getCampaign(campaign.id)).status).toBe('cancelled');
    });

    it('refuses to delete a cancelled campaign that already reached someone', async () => {
      // The recipient rows cascade, and they are the only durable record of
      // who received the mail once queue rows are pruned (#1285 review).
      await seedCustomer({ email: 'a@example.com' });
      await seedCustomer({ email: 'b@example.com' });
      const campaign = await seedCampaign();
      await newsletterService.queueCampaign(campaign.id, adminId);
      const rows = await db('email_queue').where({ campaign_id: campaign.id }).orderBy('id');
      await db('email_queue').where({ id: rows[0].id })
        .update({ status: 'sent', sent_at: new Date().toISOString() });
      await db('email_campaign_recipients')
        .where({ campaign_id: campaign.id, email_queue_id: rows[0].id })
        .update({ status: 'sent' });
      await newsletterService.cancel(campaign.id, adminId);

      await expect(newsletterService.deleteCampaign(campaign.id, adminId))
        .rejects.toMatchObject({ statusCode: 409 });
    });

    it('still deletes a cancelled campaign that reached nobody', async () => {
      await seedCustomer({ email: 'a@example.com' });
      const campaign = await seedCampaign();
      await newsletterService.queueCampaign(campaign.id, adminId);
      await newsletterService.cancel(campaign.id, adminId);

      await expect(newsletterService.deleteCampaign(campaign.id, adminId))
        .resolves.toEqual({ deleted: true });
    });

    it('refuses to cancel a draft', async () => {
      const campaign = await seedCampaign();
      await expect(newsletterService.cancel(campaign.id, adminId))
        .rejects.toMatchObject({ statusCode: 409 });
    });
  });

  // ---- processor bookkeeping --------------------------------------------

  describe('recordRecipientResult / recomputeCounts', () => {
    it('moves the campaign to sending on the first result, then to sent', async () => {
      await seedCustomer({ email: 'a@example.com' });
      await seedCustomer({ email: 'b@example.com' });
      const campaign = await seedCampaign();
      await newsletterService.queueCampaign(campaign.id, adminId);
      const rows = await db('email_queue').where({ campaign_id: campaign.id }).orderBy('id');

      await newsletterService.recordRecipientResult(rows[0], { status: 'sent' });
      expect((await newsletterService.getCampaign(campaign.id)).status).toBe('sending');

      await newsletterService.recordRecipientResult(rows[1], { status: 'sent' });
      const done = await newsletterService.getCampaign(campaign.id);
      expect(done.status).toBe('sent');
      expect(done.sent_count).toBe(2);
      expect(done.completed_at).toBeTruthy();
    });

    it('counts a partial failure as a sent campaign, not a failed one', async () => {
      await seedCustomer({ email: 'a@example.com' });
      await seedCustomer({ email: 'b@example.com' });
      const campaign = await seedCampaign();
      await newsletterService.queueCampaign(campaign.id, adminId);
      const rows = await db('email_queue').where({ campaign_id: campaign.id }).orderBy('id');

      await newsletterService.recordRecipientResult(rows[0], { status: 'sent' });
      await newsletterService.recordRecipientResult(rows[1], {
        status: 'failed', errorMessage: 'mailbox full',
      });

      const done = await newsletterService.getCampaign(campaign.id);
      expect(done.status).toBe('sent');
      expect(done.sent_count).toBe(1);
      expect(done.failed_count).toBe(1);
    });

    it('marks the campaign failed only when nothing got through', async () => {
      await seedCustomer({ email: 'a@example.com' });
      const campaign = await seedCampaign();
      await newsletterService.queueCampaign(campaign.id, adminId);
      const [row] = await db('email_queue').where({ campaign_id: campaign.id });

      await newsletterService.recordRecipientResult(row, { status: 'failed', errorMessage: 'nope' });
      expect((await newsletterService.getCampaign(campaign.id)).status).toBe('failed');
    });

    it('does not double-count a repeated result', async () => {
      await seedCustomer({ email: 'a@example.com' });
      const campaign = await seedCampaign();
      await newsletterService.queueCampaign(campaign.id, adminId);
      const [row] = await db('email_queue').where({ campaign_id: campaign.id });

      await newsletterService.recordRecipientResult(row, { status: 'sent' });
      await newsletterService.recordRecipientResult(row, { status: 'sent' });

      expect((await newsletterService.getCampaign(campaign.id)).sent_count).toBe(1);
    });
  });

  // ---- send-time opt-out re-check ---------------------------------------

  describe('send-time opt-out', () => {
    it('skips a customer who unsubscribed after the campaign was queued', async () => {
      const customer = await seedCustomer({ email: 'a@example.com' });
      const campaign = await seedCampaign();
      await newsletterService.queueCampaign(campaign.id, adminId);
      const [row] = await db('email_queue').where({ campaign_id: campaign.id });

      // The gap this closes: consent withdrawn between queue and send.
      await newsletterService.setMarketingOptOut(customer.id, true, 'link');
      expect(await newsletterService.shouldSkipForOptOut(customer.id)).toBe(true);

      await newsletterService.markSkippedOptOut(row);

      const recipient = await db('email_campaign_recipients')
        .where({ campaign_id: campaign.id }).first();
      expect(recipient.status).toBe('skipped_opt_out');
      expect((await db('email_queue').where({ id: row.id }).first()).status).toBe('cancelled');
    });

    it('skips a customer deactivated after queueing', async () => {
      const customer = await seedCustomer();
      await db('customer_accounts').where({ id: customer.id }).update({ is_active: 0 });
      expect(await newsletterService.shouldSkipForOptOut(customer.id)).toBe(true);
    });

    it('skips when another account on the same address opted out', async () => {
      // Consent belongs to the address: a click by the twin has to stop this
      // mail too, or the person who unsubscribed still receives it.
      const queued = await seedCustomer({ email: 'shared@example.com', marketing_opt_out: 0 });
      await seedCustomer({ email: 'SHARED@example.com', marketing_opt_out: 1 });

      expect(await newsletterService.shouldSkipForOptOut(queued.id, 'shared@example.com'))
        .toBe(true);
    });

    it('does not skip an ordinary opted-in customer', async () => {
      const customer = await seedCustomer();
      expect(await newsletterService.shouldSkipForOptOut(customer.id)).toBe(false);
    });
  });

  // ---- opt-out column ----------------------------------------------------

  describe('setMarketingOptOut', () => {
    it('stamps a timestamp when opting out and clears it when opting back in', async () => {
      const customer = await seedCustomer();

      await newsletterService.setMarketingOptOut(customer.id, true, 'link');
      let row = await db('customer_accounts').where({ id: customer.id }).first();
      expect(row.marketing_opt_out).toBeTruthy();
      expect(row.marketing_opt_out_at).toBeTruthy();

      await newsletterService.setMarketingOptOut(customer.id, false, 'admin');
      row = await db('customer_accounts').where({ id: customer.id }).first();
      expect(row.marketing_opt_out).toBeFalsy();
      expect(row.marketing_opt_out_at).toBeNull();
    });

    it('ignores a repeated opt-out and preserves the original timestamp', async () => {
      // #1285 review: link scanners, prefetchers and refreshes all re-hit an
      // unsubscribe URL. Rewriting the timestamp each time buries the moment
      // consent was actually withdrawn, and files a duplicate activity row.
      const customer = await seedCustomer();
      await newsletterService.setMarketingOptOut(customer.id, true, 'link');
      const first = await db('customer_accounts').where({ id: customer.id }).first();

      const second = await newsletterService.setMarketingOptOut(customer.id, true, 'link');

      expect(second).toBe(false);
      const after = await db('customer_accounts').where({ id: customer.id }).first();
      expect(after.marketing_opt_out_at).toBe(first.marketing_opt_out_at);

      const logs = (await db('activity_logs')
        .where({ activity_type: 'customer_marketing_opt_out' }))
        .filter((row) => JSON.parse(row.metadata).customerId === customer.id);
      expect(logs).toHaveLength(1);
    });

    it('reports no-op for an unknown customer', async () => {
      expect(await newsletterService.setMarketingOptOut(999999, true, 'link')).toBe(false);
    });

    it('writes an activity log entry naming the source', async () => {
      const customer = await seedCustomer();
      await newsletterService.setMarketingOptOut(customer.id, true, 'portal');

      const log = await db('activity_logs')
        .where({ activity_type: 'customer_marketing_opt_out' }).orderBy('id', 'desc').first();
      expect(JSON.parse(log.metadata).source).toBe('portal');
    });
  });

  // ---- customer groups as a segment (#1443) ---------------------------------

  describe('groups', () => {
    let groupSeq = 0;
    async function seedGroup(overrides = {}) {
      groupSeq += 1;
      const name = `Segment ${groupSeq}`;
      const [id] = await db('customer_groups').insert({
        name, name_key: name.toLowerCase(), color: '#2563EB', sort_order: groupSeq, is_archived: false,
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(), ...overrides,
      }).returning('id');
      return typeof id === 'object' ? id.id : id;
    }
    const join = (groupId, customerId) => db('customer_group_members')
      .insert({ group_id: groupId, customer_account_id: customerId });
    const emails = async (campaign) => (await newsletterService.resolveRecipients(campaign))
      .recipients.map((r) => r.email).sort();

    beforeEach(async () => {
      await db('customer_group_members').del();
      await db('customer_groups').del();
    });

    it('sends to the members of any selected group, or only to those in all of them', async () => {
      const a = await seedGroup();
      const b = await seedGroup();
      const both = await seedCustomer({ email: 'both@example.com' });
      const onlyA = await seedCustomer({ email: 'only-a@example.com' });
      await seedCustomer({ email: 'none@example.com' });
      await join(a, both.id); await join(b, both.id); await join(a, onlyA.id);

      const any = await seedCampaign({ recipientMode: 'groups', groupIds: [a, b] });
      expect(any.recipient_mode).toBe('groups');
      expect(await emails(any)).toEqual(['both@example.com', 'only-a@example.com']);
      const all = await seedCampaign({ recipientMode: 'groups', groupIds: [a, b], groupMatch: 'all' });
      expect(await emails(all)).toEqual(['both@example.com']);
    });

    it('leaves out deactivated and opted-out members exactly as all_active does', async () => {
      const g = await seedGroup();
      const inGroup = await seedCustomer({ email: 'in@example.com' });
      const gone = await seedCustomer({ email: 'gone@example.com', is_active: 0 });
      const out = await seedCustomer({ email: 'out@example.com', marketing_opt_out: 1 });
      for (const c of [inGroup, gone, out]) await join(g, c.id);

      const campaign = await seedCampaign({ recipientMode: 'groups', groupIds: [g] });
      const { recipients, skippedOptOut } = await newsletterService.resolveRecipients(campaign);
      expect(recipients.map((r) => r.email)).toEqual(['in@example.com']);
      expect(skippedOptOut).toBe(1);
    });

    it('refuses to save a groups rule with no group, an unknown group or an archived one', async () => {
      const archived = await seedGroup({ is_archived: true });
      await expect(seedCampaign({ recipientMode: 'groups', groupIds: [] }))
        .rejects.toMatchObject({ statusCode: 400 });
      await expect(seedCampaign({ recipientMode: 'groups', groupIds: [999999] }))
        .rejects.toMatchObject({ statusCode: 404, code: 'GROUP_NOT_FOUND' });
      await expect(seedCampaign({ recipientMode: 'groups', groupIds: [archived] }))
        .rejects.toMatchObject({ statusCode: 400, code: 'GROUP_ARCHIVED' });

      const live = await seedGroup();
      const campaign = await seedCampaign({ recipientMode: 'groups', groupIds: [live] });
      await expect(newsletterService.updateCampaign(campaign.id, { groupIds: [live, archived] }, adminId))
        .rejects.toMatchObject({ statusCode: 400 });
      await expect(newsletterService.updateCampaign(campaign.id, { groupMatch: 'some' }, adminId))
        .rejects.toMatchObject({ statusCode: 400 });
    });

    it('keeps the manual selection and the groups rule side by side when the mode changes', async () => {
      const g = await seedGroup();
      const c = await seedCustomer({ email: 'kept@example.com' });
      const campaign = await seedCampaign({ recipientMode: 'manual', customerIds: [c.id] });
      const grouped = await newsletterService.updateCampaign(campaign.id, { recipientMode: 'groups', groupIds: [g], groupMatch: 'all' }, adminId);
      expect(JSON.parse(grouped.recipient_filter)).toEqual({ customerIds: [c.id], groupIds: [g], match: 'all' });
      const manual = await newsletterService.updateCampaign(campaign.id, { recipientMode: 'manual' }, adminId);
      expect(await emails(manual)).toEqual(['kept@example.com']);
    });

    it('reads membership when the campaign is queued, and a group deleted since contributes nobody', async () => {
      const kept = await seedGroup();
      const dropped = await seedGroup();
      const a = await seedCustomer({ email: 'a@example.com' });
      const b = await seedCustomer({ email: 'b@example.com' });
      await join(kept, a.id);
      const campaign = await seedCampaign({ recipientMode: 'groups', groupIds: [kept, dropped] });

      // After the draft was saved: b joins the kept group, the other group is deleted.
      await join(kept, b.id);
      await db('customer_groups').where({ id: dropped }).del();

      await newsletterService.queueCampaign(campaign.id, adminId);
      const sent = (await db('email_campaign_recipients').where({ campaign_id: campaign.id }).pluck('email')).sort();
      expect(sent).toEqual(['a@example.com', 'b@example.com']);
    });

    it('lets a group archived after the draft was saved contribute nobody, with any and with all', async () => {
      const kept = await seedGroup();
      const retired = await seedGroup();
      const both = await seedCustomer({ email: 'both@example.com' });
      const onlyRetired = await seedCustomer({ email: 'only-retired@example.com' });
      await join(kept, both.id); await join(retired, both.id); await join(retired, onlyRetired.id);
      const any = await seedCampaign({ recipientMode: 'groups', groupIds: [kept, retired] });
      const all = await seedCampaign({ recipientMode: 'groups', groupIds: [kept, retired], groupMatch: 'all' });
      expect(await emails(all)).toEqual(['both@example.com']);

      await db('customer_groups').where({ id: retired }).update({ is_archived: true });

      // any: only the live group's members are left.
      expect(await emails(any)).toEqual(['both@example.com']);
      // all: nobody can be in a retired group any more, so nobody matches and
      // the campaign refuses to queue rather than going out to a narrower set.
      expect(await emails(all)).toEqual([]);
      await expect(newsletterService.queueCampaign(all.id, adminId))
        .rejects.toMatchObject({ statusCode: 400, message: 'Campaign has no recipients' });
    });

    it('refuses to queue when the groups have nobody left in them', async () => {
      const g = await seedGroup();
      const campaign = await seedCampaign({ recipientMode: 'groups', groupIds: [g] });
      await expect(newsletterService.queueCampaign(campaign.id, adminId))
        .rejects.toMatchObject({ statusCode: 400, message: 'Campaign has no recipients' });
    });

    it('does not change who a queued campaign went to when the group changes afterwards', async () => {
      const g = await seedGroup();
      const a = await seedCustomer({ email: 'a@example.com' });
      const b = await seedCustomer({ email: 'b@example.com' });
      await join(g, a.id);
      const campaign = await seedCampaign({ recipientMode: 'groups', groupIds: [g] });
      await newsletterService.queueCampaign(campaign.id, adminId);
      const before = Array.from(await db('email_campaign_recipients').where({ campaign_id: campaign.id }).pluck('email'));

      await db('customer_group_members').where({ group_id: g }).del();
      await join(g, b.id);
      await db('customer_groups').where({ id: g }).update({ name: 'Renamed', name_key: 'renamed' });

      const after = Array.from(await db('email_campaign_recipients').where({ campaign_id: campaign.id }).pluck('email'));
      expect(after).toEqual(before);
      expect(after).toEqual(['a@example.com']);
    });
  });
});
