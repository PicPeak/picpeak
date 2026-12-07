import { test, expect, type Page } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import { adminApiToken, publishEvent, waitForPhotosProcessed } from './_helpers/admin';
import { passGalleryPasswordPrompt } from './_helpers/gallery';

const ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'admin@example.com';
const GALLERY_PASSWORD = process.env.GALLERY_PASSWORD || 'PlaywrightGallery123!';

// A gallery with two photos: both in "Ceremony", the second also in
// "Reception" (several categories per photo, issue 2742, on by default).
async function galleryWithTwoCategories(page: Page) {
  const token = await adminApiToken(page.request);
  const auth = { Authorization: `Bearer ${token}` };
  const eventDate = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);

  const eventResponse = await page.request.post('/api/admin/events', {
    headers: { ...auth, 'Content-Type': 'application/json' },
    data: {
      event_type: 'wedding',
      event_name: `E2E category links ${Date.now()}`,
      event_date: eventDate,
      customer_name: 'E2E Host',
      customer_email: 'host@example.com',
      admin_email: ADMIN_EMAIL,
      password: GALLERY_PASSWORD,
      expiration_days: 30,
      allow_user_uploads: false,
      allow_downloads: true,
    },
  });
  expect(eventResponse.ok()).toBeTruthy();
  const event = await eventResponse.json();
  await publishEvent(page.request, token, event.id);

  for (const file of ['img1.png', 'img2.png']) {
    const buffer = fs.readFileSync(path.join(process.cwd(), 'test-assets', file));
    const upload = await page.request.post(`/api/admin/events/${event.id}/upload`, {
      headers: auth,
      multipart: { photos: { name: file, mimeType: 'image/png', buffer }, category_id: 'individual' },
    });
    expect(upload.ok()).toBeTruthy();
  }
  await waitForPhotosProcessed(page.request, token, event.id);

  const photosResponse = await page.request.get(`/api/admin/events/${event.id}/photos`, { headers: auth });
  expect(photosResponse.ok()).toBeTruthy();
  const photosBody = await photosResponse.json();
  const photos = photosBody.photos || photosBody;

  // Category slugs are checked against the global ones too, so each run
  // gets its own names.
  const stamp = Date.now();
  const categories: Record<string, { id: number; slug: string; name: string }> = {};
  for (const name of ['Ceremony', 'Reception']) {
    const created = await page.request.post('/api/admin/categories', {
      headers: { ...auth, 'Content-Type': 'application/json' },
      data: { name: `${name} ${stamp}`, event_id: event.id },
    });
    expect(created.ok(), `category failed: ${created.status()} ${await created.text()}`).toBeTruthy();
    categories[name] = await created.json();
  }
  const memberships = [[categories.Ceremony.id], [categories.Ceremony.id, categories.Reception.id]];
  for (const [index, categoryIds] of memberships.entries()) {
    const assign = await page.request.patch(`/api/admin/events/${event.id}/photos/${photos[index].id}`, {
      headers: { ...auth, 'Content-Type': 'application/json' },
      data: { category_ids: categoryIds },
    });
    expect(assign.ok(), `assign failed: ${assign.status()} ${await assign.text()}`).toBeTruthy();
  }

  return { shareLink: event.share_link as string, categories };
}

const chip = (page: Page, category: { name: string }, count: number) =>
  page.getByRole('button', { name: `${category.name} (${count})`, exact: true });
const tiles = (page: Page) => page.locator('.relative.group');
const setParams = (page: Page) => new URL(page.url()).searchParams.getAll('set');
const withSets = (page: Page, keys: string[]) =>
  `${page.url().split('?')[0]}?${keys.map((key) => `set=${key}`).join('&')}`;

test.describe('Links to a category tab (?set=)', () => {
  test('the pick is a link to it, and Back walks between picks', async ({ page }) => {
    const { shareLink, categories } = await galleryWithTwoCategories(page);
    const ceremonyKey = `${categories.Ceremony.slug}-${categories.Ceremony.id}`;
    const receptionKey = `${categories.Reception.slug}-${categories.Reception.id}`;

    await page.context().clearCookies();
    await page.goto(shareLink);
    await passGalleryPasswordPrompt(page, GALLERY_PASSWORD);
    await expect(tiles(page)).toHaveCount(2, { timeout: 20000 });

    await chip(page, categories.Ceremony, 2).click();
    await expect(chip(page, categories.Ceremony, 2)).toHaveAttribute('aria-pressed', 'true');
    expect(setParams(page)).toEqual([ceremonyKey]);

    // A second chip adds to the pick: only the photo in both is left.
    await chip(page, categories.Reception, 1).click();
    await expect(tiles(page)).toHaveCount(1);
    expect(setParams(page)).toEqual([ceremonyKey, receptionKey]);

    await page.goBack();
    expect(setParams(page)).toEqual([ceremonyKey]);
    await expect(tiles(page)).toHaveCount(2);
    await expect(chip(page, categories.Reception, 1)).toHaveAttribute('aria-pressed', 'false');

    await page.goBack();
    expect(setParams(page)).toEqual([]);
    await expect(chip(page, categories.Ceremony, 2)).toHaveAttribute('aria-pressed', 'false');

    // The address is the link: opening it fresh lands on the same pick.
    await page.goto(withSets(page, [ceremonyKey, receptionKey]));
    await expect(chip(page, categories.Reception, 1)).toHaveAttribute('aria-pressed', 'true', { timeout: 20000 });
    await expect(chip(page, categories.Ceremony, 2)).toHaveAttribute('aria-pressed', 'true');
    await expect(tiles(page)).toHaveCount(1);

    // A key that names nothing is dropped; the rest of the link still works.
    await page.goto(withSets(page, ['nope-999999', receptionKey]));
    await expect(chip(page, categories.Reception, 1)).toHaveAttribute('aria-pressed', 'true', { timeout: 20000 });
    await expect(tiles(page)).toHaveCount(1);
    await expect.poll(() => setParams(page)).toEqual([receptionKey]);
  });
});
