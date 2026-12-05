import { test, expect } from '@playwright/test';

const staging = process.env.COINXCHANGE_DEPLOY_TEST_MODE === 'staging';

test('the actual publish root loads the Founder Edition and the intended account mode', async ({ page, request }) => {
  const errors = [];
  const missing = [];
  const outbound = [];
  const adRequests = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('response', response => { if (response.status() >= 400) missing.push(response.url()); });
  await page.route('**/*', route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin === 'http://127.0.0.1:4174') return route.continue();
    if (staging && url.href === 'https://uyccxknjcugtvgoiukoh.supabase.co/functions/v1/advertising-events') {
      const headers = req.headers();
      adRequests.push({ method: req.method(), body: req.postDataJSON(), cookie: headers.cookie, authorization: headers.authorization });
      return route.fulfill({ json: { ad: null } });
    }
    outbound.push(url.origin + url.pathname);
    return route.abort();
  });

  await page.goto('/');
  await expect(page.locator('#welcomeScreen .phase-eyebrow')).toHaveText('MYCOINXCHANGE — FOUNDER EDITION');
  await expect(page.getByRole('heading', { name: /Every Coin Has a Story/ })).toBeVisible();
  // No replacement of account-config.js: this tests the file which would be published.
  const project = await page.evaluate(() => window.COINXCHANGE_CONFIG?.supabaseUrl);
  expect(project).toBe(staging ? 'https://uyccxknjcugtvgoiukoh.supabase.co' : '');
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  const email = page.locator('#signInPanel').getByLabel('Email address', { exact: true });
  if (staging) await expect(email).toBeEnabled();
  else await expect(email).toBeDisabled();
  const assets = ['accounts.js', 'discovery-collection-market.js', 'vendor/supabase.js', 'assets/phase-two-welcome.svg'];
  for (const asset of assets) expect((await request.get('/' + asset)).ok(), asset).toBe(true);

  if (staging) {
    const metadata = await (await request.get('/build-info.json')).json();
    expect(metadata.environment).toBe('staging');
    expect(metadata.supabaseProject).toBe('uyccxknjcugtvgoiukoh');
    await page.goto('/?account=recovery');
    await expect(page.locator('#otpRecoveryForm')).toBeVisible();
    await expect(page.locator('#otpRecoveryForm input')).toBeEnabled();
  }
  expect(missing).toEqual([]);
  expect(errors).toEqual([]);
  expect(outbound, 'Loading an empty session must not contact Auth or other external endpoints').toEqual([]);
  if (staging) {
    await expect.poll(() => adRequests.length).toBe(2);
    for (const request of adRequests) expect(request).toEqual({
      method: 'POST', body: { action: 'serve' }, cookie: undefined, authorization: undefined
    });
  } else expect(adRequests).toEqual([]);
});
