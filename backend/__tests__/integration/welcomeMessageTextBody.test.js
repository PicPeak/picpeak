/**
 * A template with its own body_text that prints {{welcome_message}} sent the
 * HTML-rendered welcome message into the text/plain part: a Markdown list
 * arrived as '<ul><li>…</li></ul>' (issue 2701). The text body now gets the
 * message as plain text: list lines, links as 'label (url)', no markers.
 */
process.env.NODE_ENV = 'test';
const { bootCrmDb, seedMinimal } = require('./helpers/crmDb');

let db; let cleanup; let processTemplate;

beforeAll(async () => {
  ({ db, cleanup } = await bootCrmDb());
  await seedMinimal(db);
  ({ __test: { processTemplate } } = require('../../src/services/emailProcessor'));
}, 120000);

afterAll(async () => { if (cleanup) await cleanup(); });

const WELCOME = 'Welcome **all**!\n\nRules:\n- Keep photos *private*\n- See [the venue](https://example.com/venue)\n\n1. Tom & Anna';

test('the text body carries the welcome message as plain text, the HTML body as HTML', async () => {
  const template = {
    id: 999999,
    subject: 'Gallery {{event_name}}',
    body_html: '<p>Hi</p>{{#if welcome_message}}<p><em>{{welcome_message}}</em></p>{{/if}}',
    body_text: 'Hi\n\n{{#if welcome_message}}{{welcome_message}}{{/if}}\n\nBye',
  };
  const { htmlBody, textBody } = await processTemplate(template, { event_name: 'G', welcome_message: WELCOME }, 'en');

  expect(textBody).toBe('Hi\n\nWelcome all!\n\nRules:\n- Keep photos private\n- See the venue (https://example.com/venue)\n\n1. Tom & Anna\n\nBye');
  expect(textBody).not.toMatch(/<|&amp;|\*\*/);
  // The HTML body keeps the HTML (the wrapper may style the list itself).
  expect(htmlBody).toMatch(/<ul[^>]*><li[^>]*>Keep photos <em>private<\/em><\/li>/);
});

test('a plain one-line message stays as typed in the text body', async () => {
  const template = { id: 999998, subject: 's', body_html: '<p>{{welcome_message}}</p>', body_text: '{{welcome_message}}' };
  const { textBody } = await processTemplate(template, { welcome_message: 'Thanks for coming & enjoy!\nSecond line' }, 'en');
  expect(textBody).toBe('Thanks for coming & enjoy!\nSecond line');
});
