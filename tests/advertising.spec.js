import { test, expect } from '@playwright/test';

// These prices and statistics are test fixtures, never product defaults.
const supabaseUrl = 'https://coinxchange-tests.supabase.co';
const publicKey = 'sb_publishable_coinxchange_browser_contract_test_key';
const campaignId = '11111111-1111-4111-8111-111111111111';
const campaign = {
  id: campaignId, business_name: 'Collector Supply', headline: 'Protect your collection',
  body: 'Storage supplies for coin collectors.', destination_url: 'https://collector.example/',
  review_status: 'approved', review_note: null, is_paused: false, creative_revision: 1
};
const plan = { enabled: true, amount: 2500, currency: 'usd', currencyExponent: 2, interval: 'month', name: 'Monthly Sponsor' };
const billing = { status: 'not_started', current_period_end: null, cancel_at_period_end: false, paid_through: null };
const dashboard = { campaign: null, billing, metrics: { impressions: 0, clicks: 0, daily: [] } };
const serve = {
  // This is the public handler response: destination URLs stay behind signed clicks.
  ad: { id: campaign.id, business_name: campaign.business_name, headline: campaign.headline, body: campaign.body },
  impressionToken: 'signed-fixture-impression-token',
  clickUrl: supabaseUrl + '/functions/v1/advertising-events?action=click&token=signed-fixture-click-token'
};

async function harness(page, overrides = {}, configuration = { supabaseUrl, publicKey }) {
  await page.route('**/advertising-harness', route => route.fulfill({
    contentType: 'text/html', body: `<!doctype html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Advertising contract test</title>
    <style>:root{--bg:#090b0c;--panel2:#171a20;--text:#f4f0e5;--muted:#b8b8bd;--line:#50535b;--gold2:#efd58b}body{background:var(--bg);color:var(--text);font:16px system-ui;margin:20px}.card{padding:20px;max-width:1000px}.btn{background:#252931;color:var(--text);padding:12px;border:1px solid var(--line);border-radius:9px}.gold{background:#efd58b;color:#191818}.tiny{color:var(--muted)}[hidden]{display:none!important}</style></head>
    <body><aside id="coinxchangeAdSlot" aria-label="Advertisement placement"><div data-ad-creative><span>ADVERTISEMENT SPACE</span><p>A place for collector-friendly businesses.</p></div><button data-advertise>Advertise here</button></aside><main id="member"></main></body></html>`
  }));
  await page.goto('/advertising-harness');
  await page.evaluate(async ({ defaults, overrides, configuration }) => {
    window.adState = { ...defaults, ...overrides, calls: [], events: [], holdDashboard: false, holdBilling: false };
    const copy = value => JSON.parse(JSON.stringify(value));
    window.adState.storageBefore = JSON.stringify({ ...localStorage });
    window.adVisibility = 'visible';
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => window.adVisibility });
    window.adSetVisibility = value => { window.adVisibility = value; document.dispatchEvent(new Event('visibilitychange')); };
    window.IntersectionObserver = class {
      constructor(callback) { this.callback = callback; window.adObserver = this; }
      observe(target) { this.target = target; }
      disconnect() { this.disconnected = true; }
    };
    window.adIntersect = ratio => window.adObserver?.callback([{
      target: window.adObserver.target, isIntersecting: ratio > 0, intersectionRatio: ratio
    }]);
    window.fetch = async (url, options) => {
      const event = JSON.parse(options.body);
      window.adState.events.push({ url, options: { credentials: options.credentials, referrerPolicy: options.referrerPolicy }, event });
      return new Response(JSON.stringify(event.action === 'serve' ? window.adState.serve : { accepted: true }), {
        status: 200, headers: { 'Content-Type': 'application/json' }
      });
    };
    const client = {
      // A forged founder metadata value must never grant browser privileges.
      auth: { getUser: async () => ({ data: { user: { user_metadata: { role: 'founder' } } } }) },
      rpc: async (name, parameters) => {
        window.adState.calls.push({ name, parameters });
        if (name === 'advertiser_dashboard') {
          const result = copy(window.adState.dashboard);
          if (window.adState.holdDashboard) await new Promise(resolve => { window.adResolveDashboard = resolve; });
          return { data: result, error: null };
        }
        if (name === 'ad_review_queue') return window.adState.queue === null
          ? { data: null, error: { code: '42501', message: 'Founder authorization required' } }
          : { data: copy(window.adState.queue), error: null };
        if (name === 'save_ad_campaign') {
          window.adState.dashboard.campaign = {
            ...copy(defaults.campaign), ...Object.fromEntries(Object.entries(parameters).map(([name, value]) => [name.slice(2), value])),
            review_status: 'pending', creative_revision: (window.adState.dashboard.campaign?.creative_revision || 0) + 1
          };
          return { data: null, error: null };
        }
        if (name === 'set_ad_paused') {
          window.adState.dashboard.campaign.is_paused = parameters.p_paused;
          return { data: null, error: null };
        }
        if (name === 'review_ad_campaign') {
          if (window.adState.staleReview) {
            window.adState.staleReview = false;
            window.adState.queue[0].headline = 'Updated creative needing a new review';
            window.adState.queue[0].creative_revision += 1;
            return { data: null, error: { code: '40001', message: 'Reload and review the latest campaign' } };
          }
          window.adState.queue = [];
          return { data: null, error: null };
        }
        throw new Error('Unexpected RPC ' + name);
      },
      functions: { invoke: async (name, { body }) => {
        window.adState.calls.push({ name, action: body.action, ...(body.tier ? { tier: body.tier } : {}) });
        if (body.action === 'plan') return { data: copy(window.adState.plan), error: null };
        const result = copy(window.adState.billingResponse);
        if (window.adState.holdBilling) await new Promise(resolve => { window.adResolveBilling = resolve; });
        return { data: result, error: null };
      } }
    };
    const { createAdvertising } = await import('/coinxchange/advertising.js');
    window.adView = createAdvertising(client, configuration);
    await window.adView.load();
  }, { defaults: { dashboard, plan, campaign, queue: null, serve: { ad: null }, billingResponse: { url: 'https://untrusted.example/checkout' } }, overrides, configuration });
}

async function calls(page, name) {
  return page.evaluate(name => window.adState.calls.filter(call => call.name === name), name);
}

// Use the actual app and Supabase browser SDK for navigation/auth integration.
// Database authorization is exercised separately by the SQL contract tests.
async function fullApp(page, signedIn = true, advertisingEnabled = true, reviewer = false) {
  const now = Math.floor(Date.now() / 1000);
  const email = 'collector@example.test';
  const timestamp = '2026-11-22T14:00:00.000Z';
  const user = {
    id: campaignId, aud: 'authenticated', role: 'authenticated', email,
    email_confirmed_at: timestamp, created_at: timestamp, updated_at: timestamp,
    app_metadata: { provider: 'email', providers: ['email'] },
    user_metadata: { display_name: 'Test Collector' },
    identities: [{ id: campaignId, identity_id: campaignId, user_id: campaignId, provider: 'email' }]
  };
  const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const accessToken = [
    part({ alg: 'HS256', typ: 'JWT' }),
    part({ iss: `${supabaseUrl}/auth/v1`, sub: campaignId, aud: 'authenticated', role: 'authenticated', email, iat: now, exp: now + 3600 }),
    Buffer.from('test-signature-only').toString('base64url')
  ].join('.');
  const session = { access_token: accessToken, token_type: 'bearer', expires_in: 3600, expires_at: now + 3600, refresh_token: 'test-refresh-token', user };
  if (signedIn) await page.addInitScript(session => localStorage.setItem('sb-coinxchange-tests-auth-token', JSON.stringify(session)), session);
  const requests = [];
  let removed = false;
  const postId = '22222222-2222-4222-8222-222222222222';
  const replyId = '33333333-3333-4333-8333-333333333333';
  await page.route('**/account-config.js', route => route.fulfill({
    contentType: 'text/javascript',
    body: `window.COINXCHANGE_CONFIG = Object.freeze(${JSON.stringify({ supabaseUrl, supabasePublishableKey: publicKey, enableAdvertisingUI:advertisingEnabled })});`
  }));
  await page.route(`${supabaseUrl}/**`, async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    let body = null;
    try { body = request.postDataJSON(); } catch { /* Reads do not have JSON bodies. */ }
    const respond = (data, status = 200) => route.fulfill({
      status,
      headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'access-control-allow-methods': '*', 'access-control-allow-headers': '*' },
      body: status === 204 ? '' : JSON.stringify(data)
    });
    if (request.method() === 'OPTIONS') return respond(null, 204);
    requests.push({ path, method: request.method(), body });
    if (path === '/auth/v1/user') return respond(user);
    if (path === '/auth/v1/token') return respond(session);
    if (path === '/auth/v1/logout') return respond(null, 204);
    if (path === '/rest/v1/profiles') return respond({ id: campaignId, display_name: 'Test Collector', created_at: timestamp, updated_at: timestamp });
    if (['/rest/v1/collection_items', '/rest/v1/watchlist_items'].includes(path)) return respond([]);
    if (path === '/rest/v1/rpc/advertiser_dashboard') return respond({ ...dashboard, campaign });
    if (['/rest/v1/rpc/ad_review_queue', '/rest/v1/rpc/founder_signup_counts'].includes(path)) return respond({ code: '42501', message: 'Founder authorization required' }, 403);
    if (path === '/functions/v1/advertising-billing' && body?.action === 'plan') return respond(plan);
    if (path === '/functions/v1/advertising-events' && body?.action === 'serve') return respond({ ad: null });
    if(path==='/rest/v1/community_posts') return respond([{id:postId,author_id:postId,body:'Synthetic pocket change discussion',created_at:timestamp}]);
    if(path==='/rest/v1/community_replies') return respond(removed?[]:[{id:replyId,author_id:postId,body:'Synthetic exact reply',created_at:timestamp}]);
    if(path==='/rest/v1/community_likes') return respond([]);
    if(path==='/rest/v1/rpc/community_report_queue') return reviewer?respond(removed?[]:[{id:replyId,target_kind:'reply',reason:'spam',post_body:'Synthetic pocket change discussion',target_body:'Synthetic exact reply'}]):respond({code:'42501'},403);
    if(path==='/rest/v1/rpc/community_submit_report') return respond(body.p_target===replyId && body.p_kind==='reply');
    if(path==='/rest/v1/rpc/community_resolve_report' && reviewer) { removed=body.p_report===replyId&&body.p_action==='remove';return respond(removed?'removed':'kept'); }
    return respond({ message: 'Unexpected fixture request' },503);
  });
  return requests;
}


test('missing and invalid configuration leave advertising dormant', async ({ page }) => {
  for (const configuration of [{}, { supabaseUrl, publicKey: 'invalid-browser-key' }, { supabaseUrl: 'http://provider.example', publicKey }]) {
    await harness(page, {}, configuration);
    await expect(page.locator('#advertiserDashboard')).toHaveCount(0);
    await expect(page.locator('[data-ad-creative]')).toContainText('ADVERTISEMENT SPACE');
    expect(await page.evaluate(() => window.adState.calls)).toEqual([]);
    expect(await page.evaluate(() => window.adState.events)).toEqual([]);
  }
});

test('campaign submission trims text, requires HTTPS, and waits for approval before payment', async ({ page }) => {
  await harness(page);
  await page.getByLabel('Business name', { exact: true }).fill('  Collector Supply  ');
  await page.getByLabel('Ad headline', { exact: true }).fill('  Protect your collection  ');
  await page.getByLabel('Ad description').fill('  Storage supplies for collectors.  ');
  await page.getByLabel('Website address').fill('http://collector.example/');
  await page.getByRole('button', { name: 'Submit for review', exact: true }).click();
  await expect(page.locator('[data-ad-status]')).toContainText('HTTPS');
  expect(await calls(page, 'save_ad_campaign')).toEqual([]);
  await page.getByLabel('Website address').fill('https://collector.example/');
  await page.getByRole('button', { name: 'Submit for review', exact: true }).click();
  await expect(page.locator('[data-ad-review]')).toHaveText('Pending');
  await expect(page.locator('[data-ad-checkout]')).toBeDisabled();
  expect((await calls(page, 'save_ad_campaign'))[0].parameters).toEqual({
    p_business_name: 'Collector Supply', p_headline: 'Protect your collection',
    p_body: 'Storage supplies for collectors.', p_destination_url: 'https://collector.example/'
  });
  expect((await calls(page, 'advertising-billing')).every(call => call.action === 'plan')).toBe(true);
});

test('checkout requires approved unchanged creative and a complete monthly plan from the server', async ({ page }) => {
  await harness(page, { dashboard: { ...dashboard, campaign } });
  await expect(page.locator('[data-ad-plan]')).toContainText('$25.00 / month');
  await expect(page.locator('[data-ad-checkout]')).toBeEnabled();
  await page.getByLabel('Ad headline').fill('New text requiring review');
  await expect(page.locator('[data-ad-checkout]')).toBeDisabled();
  await page.locator('[data-ad-save]').click();
  await expect(page.locator('[data-ad-review]')).toHaveText('Pending');
  await expect(page.locator('[data-ad-checkout]')).toBeDisabled();
  await page.evaluate(() => {
    window.adState.dashboard.campaign.review_status = 'approved';
    delete window.adState.plan.currencyExponent;
    return window.adView.load();
  });
  await expect(page.locator('[data-ad-plan]')).toHaveText('Monthly subscriptions are not available yet.');
  await expect(page.locator('[data-ad-checkout]')).toBeDisabled();
});

test('minor unit precision comes from the server for zero and three decimal currencies', async ({ page }) => {
  await harness(page, { dashboard: { ...dashboard, campaign }, plan: { ...plan, amount: 1000, currency: 'jpy', currencyExponent: 0 } });
  await expect(page.locator('[data-ad-plan]')).toContainText('1,000 / month');
  await page.evaluate(() => { Object.assign(window.adState.plan, { amount: 1234, currency: 'kwd', currencyExponent: 3 }); return window.adView.load(); });
  await expect(page.locator('[data-ad-plan]')).toContainText('1.234 / month');
});

test('actual daily metrics and billing status are separate from pausing display', async ({ page }) => {
  await harness(page, { dashboard: {
    campaign, billing: { status: 'active', paid_through: '2999-01-01T00:00:00Z', current_period_end: '2999-01-01T00:00:00Z', cancel_at_period_end: true },
    metrics: { impressions: 400, clicks: 12, daily: [{ day: '2026-11-28', impressions: 300, clicks: 10 }, { day: '2026-11-29', impressions: 100, clicks: 2 }] }
  } });
  await expect(page.locator('[data-ad-display]')).toHaveText('Eligible to appear');
  await expect(page.locator('[data-ad-impressions]')).toHaveText('400');
  await expect(page.locator('[data-ad-clicks]')).toHaveText('12');
  await expect(page.locator('[data-ad-ctr]')).toHaveText('3.00%');
  await expect(page.locator('[data-ad-daily] tr').first()).toContainText('2026-11-29');
  await expect(page.locator('[data-ad-renewal]')).toContainText('Renewal is canceled');
  await page.getByRole('button', { name: 'Pause ad', exact: true }).click();
  await expect(page.locator('[data-ad-display]')).toHaveText('Paused by you');
  await expect(page.locator('[data-ad-billing]')).toHaveText('Active');
  expect((await calls(page, 'set_ad_paused'))[0].parameters).toEqual({ p_paused: true });
  expect((await calls(page, 'advertising-billing')).every(call => call.action === 'plan')).toBe(true);
  await page.evaluate(() => { window.adState.dashboard.campaign.is_paused = false; window.adState.dashboard.billing.status = 'past_due'; return window.adView.load(); });
  await expect(page.locator('[data-ad-display]')).toHaveText('Awaiting paid subscription');
});

test('sign-out clears private data and late reads cannot restore it', async ({ page }) => {
  await harness(page, { dashboard: { ...dashboard, campaign }, queue: [{ ...campaign, review_status: 'pending' }] });
  await expect(page.locator('#advertisingReview')).toBeVisible();
  await page.evaluate(() => { window.adState.holdDashboard = true; window.adPendingLoad = window.adView.load(); });
  await expect.poll(() => page.evaluate(() => typeof window.adResolveDashboard)).toBe('function');
  await page.evaluate(() => window.adView.clear());
  await page.evaluate(async () => { window.adResolveDashboard(); await window.adPendingLoad; });
  await expect(page.locator('#advertiserDashboard')).toBeHidden();
  await expect(page.locator('#advertisingReview')).toBeHidden();
  await expect(page.getByLabel('Business name', { exact: true })).toHaveValue('');
  await expect(page.locator('[data-ad-impressions]')).toHaveText('—');
  await expect(page.locator('[data-ad-review-queue]')).toBeEmpty();
});

test('sign-out ignores a delayed checkout redirect', async ({ page }) => {
  await harness(page, { dashboard: { ...dashboard, campaign }, billingResponse: { url: 'https://checkout.stripe.com/c/pay/fixture' } });
  await page.evaluate(() => { window.adState.holdBilling = true; });
  await page.locator('[data-ad-checkout]').click();
  await expect.poll(() => page.evaluate(() => typeof window.adResolveBilling)).toBe('function');
  await page.evaluate(() => { window.adView.clear(); window.adResolveBilling(); });
  await expect(page.locator('#advertiserDashboard')).toBeHidden();
  await expect(page).toHaveURL(/\/advertising-harness$/);
});

test('Stripe Checkout navigation preserves the session fragment', async ({ page }) => {
  const url = 'https://checkout.stripe.com/c/pay/cs_test_fixture#session-fragment';
  await page.route('https://checkout.stripe.com/**', route => route.fulfill({ body: 'Test Checkout' }));
  await harness(page, { dashboard: { ...dashboard, campaign }, billingResponse: { url } });
  await page.locator('[data-ad-checkout]').click();
  await expect(page).toHaveURL(url);
});

test('billing redirects must use the expected Stripe host', async ({ page }) => {
  await harness(page, { dashboard: { ...dashboard, campaign } });
  await page.locator('[data-ad-checkout]').click();
  await expect(page.locator('[data-ad-status]')).toContainText('Billing could not be opened');
  await expect(page).toHaveURL(/\/advertising-harness$/);
  expect((await calls(page, 'advertising-billing')).filter(call => call.action === 'checkout')).toHaveLength(1);
});

test('sponsored creative is literal text and click URLs stay on the event endpoint', async ({ page }) => {
  const literal = '<img src=x onerror="window.adInjection=true">';
  await harness(page, { serve: { ...serve, ad: { ...serve.ad, business_name: literal, headline: literal, body: literal } } });
  await expect(page.locator('[data-ad-creative]')).toContainText('Sponsored');
  await expect(page.locator('[data-ad-creative] a')).toHaveText(literal);
  await expect(page.locator('[data-ad-creative] img, [data-ad-creative] script')).toHaveCount(0);
  expect(await page.evaluate(() => window.adInjection)).toBeUndefined();
  await expect(page.locator('[data-ad-creative] a')).toHaveAttribute('rel', 'sponsored noopener noreferrer');
  await expect(page.locator('[data-ad-creative] a')).toHaveAttribute('href', serve.clickUrl);
  for (const badServe of [
    { ...serve, clickUrl: 'https://untrusted.example/track?token=1' },
    { ...serve, clickUrl: supabaseUrl + '/unrelated?token=1' },
    { ...serve, clickUrl: 'javascript:alert(1)' },
    { ...serve, clickUrl: serve.clickUrl + '#untrusted' },
    { ...serve, ad: { ...serve.ad, headline: '' } }
  ]) {
    await harness(page, { serve: badServe });
    await expect(page.locator('[data-ad-creative]')).toContainText('ADVERTISEMENT SPACE');
    await expect(page.locator('[data-ad-creative] a')).toHaveCount(0);
  }
});

test('views require continuous visible time, deduplicate, and omit cookies', async ({ page }) => {
  await harness(page, { serve });
  await expect(page.locator('[data-ad-creative] a')).toBeVisible();
  await page.clock.install();
  await page.evaluate(() => window.adIntersect(0.5));
  await page.clock.runFor(700);
  await page.evaluate(() => window.adIntersect(0.49));
  await page.clock.runFor(1200);
  expect(await page.evaluate(() => window.adState.events.filter(item => item.event.action === 'impression'))).toHaveLength(0);
  await page.evaluate(() => window.adIntersect(1));
  await page.clock.runFor(700);
  await page.evaluate(() => window.adSetVisibility('hidden'));
  await page.clock.runFor(1200);
  expect(await page.evaluate(() => window.adState.events.filter(item => item.event.action === 'impression'))).toHaveLength(0);
  await page.evaluate(() => window.adSetVisibility('visible'));
  await page.clock.runFor(1000);
  await expect.poll(() => page.evaluate(() => window.adState.events.filter(item => item.event.action === 'impression').length)).toBe(1);
  await page.evaluate(() => { window.adIntersect(0); window.adIntersect(1); window.adSetVisibility('visible'); });
  await page.clock.runFor(2000);
  const events = await page.evaluate(() => window.adState.events);
  expect(events.filter(item => item.event.action === 'impression')).toHaveLength(1);
  expect(events.every(item => item.options.credentials === 'omit' && item.options.referrerPolicy === 'no-referrer')).toBe(true);
  expect(events.find(item => item.event.action === 'impression').event).toEqual({ action: 'impression', token: serve.impressionToken });
  expect(await page.evaluate(() => JSON.stringify({ ...localStorage }) === window.adState.storageBefore)).toBe(true);
});

test('founder review requires a successful protected RPC and rejects stale creative revisions', async ({ page }) => {
  await harness(page, { dashboard: { ...dashboard, campaign } });
  await expect(page.locator('#advertisingReview')).toBeHidden();
  await page.evaluate(() => {
    window.adState.queue = [{ ...window.adState.campaign, review_status: 'pending' }];
    window.adState.staleReview = true;
    return window.adView.load();
  });
  await expect(page.locator('#advertisingReview')).toBeVisible();
  await page.getByRole('button', { name: 'Approve campaign', exact: true }).click();
  await expect(page.locator('[data-ad-review-status]')).toContainText('changed while you were reviewing');
  await expect(page.locator('[data-ad-review-queue]')).toContainText('Updated creative needing a new review');
  const first = await calls(page, 'review_ad_campaign');
  expect(first).toHaveLength(1);
  expect(first[0].parameters).toEqual({ p_campaign_id: campaignId, p_decision: 'approved', p_review_note: '', p_expected_creative_revision: 1 });
  await page.getByRole('button', { name: 'Approve campaign', exact: true }).click();
  await expect(page.locator('[data-ad-review-status]')).toHaveText('No campaigns are awaiting review.');
  expect((await calls(page, 'review_ad_campaign'))[1].parameters.p_expected_creative_revision).toBe(2);
});

test('invalid refreshed data clears previous metrics and disables billing', async ({ page }) => {
  await harness(page, { dashboard: { ...dashboard, campaign, metrics: { impressions: 40, clicks: 2, daily: [] } } });
  await expect(page.locator('[data-ad-impressions]')).toHaveText('40');
  await page.evaluate(() => { window.adState.dashboard.metrics.impressions = -1; return window.adView.load(); });
  await expect(page.locator('[data-ad-status]')).toContainText('unavailable');
  await expect(page.locator('[data-ad-content]')).toBeHidden();
  await expect(page.locator('[data-ad-impressions]')).toHaveText('—');
  await expect(page.locator('[data-ad-checkout]')).toBeDisabled();
});

for (const result of ['success', 'canceled', 'manage']) {
  test(`billing return ${result} opens the member dashboard without claiming payment`, async ({ page }) => {
    const requests = await fullApp(page);
    await page.goto(`/coinxchange/?advertising=${result}#member`);
    await expect(page.locator('#member')).toBeVisible();
    await expect(page.locator('#advertiserDashboard')).toBeVisible();
    await expect(page.locator('[data-ad-billing]')).toHaveText('Not Started');
    await expect(page.locator('[data-ad-display]')).toHaveText('Awaiting paid subscription');
    await expect(page.locator('[data-ad-checkout]')).toBeEnabled();
    await expect.poll(() => new URL(page.url()).searchParams.has('advertising')).toBe(false);
    expect(requests.filter(item => item.path === '/functions/v1/advertising-billing').map(item => item.body.action)).toEqual(['plan']);
  });
}

test('Advertise here opens signup for a guest and the private dashboard for a signed-in member', async ({ page }) => {
  await fullApp(page, false);
  await page.goto('/coinxchange/');
  await expect.poll(() => page.evaluate(() => typeof window.coinxchangeAccounts?.signedIn)).toBe('boolean');
  await page.evaluate(() => window.go('home'));
  await page.getByRole('button', { name: 'Advertise here', exact: true }).click();
  await expect(page.locator('#createAccountPanel')).toBeVisible();
  await expect(page.locator('#advertiserDashboard')).toBeHidden();

  await fullApp(page);
  await page.goto('/coinxchange/');
  await expect(page.locator('[data-ad-billing]')).toHaveText('Not Started');
  await page.evaluate(() => window.go('home'));
  await page.getByRole('button', { name: 'Advertise here', exact: true }).click();
  await expect(page.locator('#member')).toBeVisible();
  await expect(page.locator('#advertiserTitle')).toBeFocused();
});

test('the advertiser explicitly selects a tier before checkout and sends only its name', async ({ page }) => {
  await harness(page, {
    dashboard: { ...dashboard, campaign },
    plan: { enabled: true, plans: [
      { ...plan, tier: 'bronze', name: 'Bronze', amount: 1999, benefits: 'Standard rotation' },
      { ...plan, tier: 'silver', name: 'Silver', amount: 4999, benefits: 'Featured listing' },
      { ...plan, tier: 'gold', name: 'Gold', amount: 9999, benefits: 'Priority placement' }
    ] }
  });
  const checkout = page.locator('[data-ad-checkout]');
  const selector = page.getByLabel('Advertising tier', { exact: true });
  await expect(checkout).toBeDisabled();
  await expect(selector.locator('option')).toHaveCount(4);
  await selector.selectOption('silver');
  await expect(page.locator('[data-ad-plan]')).toContainText(/Silver.*49\.99/);
  await expect(page.locator('#adTierBenefits')).toHaveText('Featured listing');
  await expect(checkout).toBeEnabled();
  await checkout.click();
  await expect(page.locator('[data-ad-status]')).toContainText('Billing could not be opened');
  expect((await calls(page, 'advertising-billing')).filter(call => call.action === 'checkout'))
    .toEqual([{ name: 'advertising-billing', action: 'checkout', tier: 'silver' }]);
});

test('Bronze shows totals and Silver and Gold show daily reporting', async ({ page }) => {
  const metrics = { impressions: 12, clicks: 3, daily: [{ day: '2026-12-01', impressions: 12, clicks: 3 }] };
  await harness(page, { dashboard: { ...dashboard, campaign, metrics: { ...metrics, daily: [] },
    billing: { ...billing, status: 'active', tier: 'bronze' } } });
  const table = page.getByRole('table', { name: 'Daily ad activity · UTC' });
  await expect(page.locator('[data-ad-current-tier]')).toHaveText('Bronze');
  await expect(page.locator('[data-ad-impressions]')).toHaveText('12');
  await expect(table).toHaveCount(0);
  for (const tier of ['silver', 'gold']) {
    await page.evaluate(({ tier, metrics }) => {
      window.adState.dashboard.billing.tier = tier;
      window.adState.dashboard.metrics = metrics;
      return window.adView.load();
    }, { tier, metrics });
    await expect(table).toBeVisible();
    await expect(table.locator('tbody')).toContainText('2026-12-01');
    await expect(page.locator('[data-ad-impressions]')).toHaveText('12');
  }
});

test('premium and featured labels disclose each creative as sponsored', async ({ page }) => {
  for (const [recognition, label] of [['featured', 'Sponsored · Featured'], ['premium', 'Sponsored · Premium']]) {
    await harness(page, { serve: { ...serve, ad: { ...serve.ad, recognition } } });
    await expect(page.locator('[data-ad-creative]')).toContainText(label);
    // Use a fresh document and route table for the next synthetic creative.
    await page.unroute('**/advertising-harness');
  }
});

test('free collectors have no advertiser surfaces or requests', async ({page}) => {
 const requests=await fullApp(page,true,false);
 await page.goto('/coinxchange/?advertising=success');
 await expect(page.locator('#accountState')).toHaveText(/private account storage/);
 await page.evaluate(()=>window.go('home'));
 await expect(page.getByRole('button',{name:'Advertise here',exact:true})).toHaveCount(0);
 await expect(page.locator('#advertiserDashboard')).toHaveCount(0);
 expect(requests.some(q=>/advertis|ad_review/.test(q.path))).toBe(false);
 await page.evaluate(()=>window.go('social'));
 await expect(page.getByText('Synthetic pocket change discussion',{exact:true})).toBeVisible();
 await expect(page.getByRole('button',{name:'Open report queue'})).toHaveCount(0);
 await page.getByRole('button',{name:'View replies',exact:true}).click();
 await page.getByRole('button',{name:'Report reply',exact:true}).click();
 await page.getByRole('button',{name:'Send report',exact:true}).click();
 await expect(page.getByText('Report received for private review.')).toBeVisible();
 expect(requests.some(q=>q.body?.p_target==='33333333-3333-4333-8333-333333333333'&&q.body?.p_kind==='reply')).toBe(true);
});
