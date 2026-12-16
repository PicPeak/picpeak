'use strict';

jest.mock('../../src/database/db', () => ({ db: jest.fn() }));
jest.mock('../../src/services/emailProcessor', () => ({
  sendRawEmail: jest.fn(async () => ({ messageId: 'm1', transport: 'smtp' })),
  wrapEmailHtml: jest.fn(async (html) => html),
  buildSignatureTextFor: jest.fn(async () => '\nStudio'),
}));
const mailer = require('../../src/services/emailProcessor');
const { sendCodeEmail } = require('../../src/modules/photoSales/promoIdentity');

describe('promo verification email transport', () => {
  beforeEach(() => { jest.clearAllMocks(); });
  test.each(['en', 'de'])('sends %s verification via sendRawEmail without putting the code in the subject', async (language) => {
    await sendCodeEmail({ to: 'buyer@example.test', code: '012345', language });
    expect(mailer.sendRawEmail).toHaveBeenCalledTimes(1);
    const [mail] = mailer.sendRawEmail.mock.calls[0];
    expect(mail.subject).not.toContain('012345');
    expect(mail.text).toContain('012345'); expect(mail.html).toContain('012345');
    expect(mail.to).toBe('buyer@example.test'); expect(mail.text).toContain('Studio');
  });
  test('propagates transport errors rather than claiming the code was sent', async () => {
    mailer.sendRawEmail.mockRejectedValueOnce(new Error('Email service not configured'));
    await expect(sendCodeEmail({ to: 'buyer@example.test', code: '012345', language: 'en' })).rejects.toThrow('Email service not configured');
  });
});
