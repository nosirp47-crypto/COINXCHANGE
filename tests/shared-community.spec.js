import { expect, test } from '@playwright/test';

test('shared discussions use the member API and clear on sign-out', async ({ page }) => {
  await page.goto('/coinxchange/');
  await page.evaluate(async () => {
    const { createSharedCommunity } = await import('/coinxchange/shared-community.js');
    const posts = [{ id: 'existing-post', author_id: 'other-member', body: '<b>Shared discovery</b>' }];
    const replies = [];
    const likes = [];
    const tables = { community_posts: posts, community_replies: replies, community_likes: likes };
    const client = {
      from(table) {
        const rows = tables[table];
        const filters = {};
        let head = false;
        let single = false;
        let input;
        return {
          select(_, options) { head = Boolean(options?.head); return this; },
          eq(key, value) { filters[key] = value; return this; },
          order() { return this; },
          limit() { return this; },
          maybeSingle() { single = true; return this; },
          insert(value) { input = value; return this; },
          then(resolve, reject) {
            const matches = rows.filter(row => Object.entries(filters).every(([key, value]) => row[key] === value));
            if (input) rows.unshift({ id: String(rows.length + 1), author_id: 'test-member', ...input });
            return Promise.resolve({ data: single ? matches[0] ?? null : matches, count: head ? matches.length : null })
              .then(resolve, reject);
          }
        };
      }
    };
    document.getElementById('welcomeScreen').hidden = true;
    document.querySelector('.app').hidden = false;
    window.go('social');
    window.sharedCommunity = createSharedCommunity(client);
    window.sharedCommunity.load('test-member');
  });
  await expect(page.getByText('<b>Shared discovery</b>', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'View replies' }).click();
  await page.getByRole('textbox', { name: 'Reply text' }).fill('A member reply');
  await page.getByRole('button', { name: 'Post reply' }).click();
  await expect(page.getByText('A member reply', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Like', exact: true }).click();
  await expect(page.getByText('1 likes')).toBeVisible();
  await page.getByRole('textbox', { name: 'Post text', exact: true }).filter({ visible: true }).fill('A shared post');
  await page.getByRole('button', { name: 'Publish Post', exact: true }).click();
  await expect(page.getByText('A shared post', { exact: true })).toBeVisible();
  await page.evaluate(() => window.sharedCommunity.clear());
  await expect(page.getByText('A shared post', { exact: true })).toHaveCount(0);
  await expect(page.locator('#socialFeed')).toBeVisible();
});
