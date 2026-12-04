import assert from 'node:assert/strict';
import { createHmac, webcrypto } from 'node:crypto';
import test from 'node:test';
import {
  AdError, TOKEN_LIFETIME_SECONDS, advertisingConfig, allowedOrigin, epochIso,
  jsonResponse, mintAdToken, publicError, readBody, readJson, safeHttpsUrl,
  stripeHostedUrl, subscriptionSnapshot, validatePortal, validatePrice,
  verifiedUser, verifyAdToken, verifyStripeSignature,
} from '../supabase/functions/_shared/advertising-core.js';

// Local fixtures only. Nothing in this suite contacts a provider or reads credentials.
globalThis.crypto ||= webcrypto;
const OWNER = '10000000-0000-4000-8000-000000000001';
const AD = '20000000-0000-4000-8000-000000000001';
const NONCE = '30000000-0000-4000-8000-000000000001';
const NOW = 1_800_000_000;
const PERIOD_START = NOW - 1000;
const PERIOD_END = NOW + 30 * 86400;
const PRICE = 'price_MonthlyFixture';
const EVENT_SECRET = 'local-test-only-advertising-event-secret';
const WEBHOOK_SECRET = 'whsec_LocalFixtureOnly';
const ACCESS_TOKEN = 'local-test-only-confirmed-user-token';

function configEnv(overrides = {}) {
  return {
    ADVERTISING_ENABLED: 'true',
    ADVERTISING_SITE_URL: 'https://staging-fixture.example.test',
    ADVERTISING_ALLOWED_ORIGINS: 'https://mycoinxchange.com, https://preview.example.test/',
    ADVERTISING_EVENT_SECRET: EVENT_SECRET,
    STRIPE_ADVERTISING_PRICE_ID: PRICE,
    STRIPE_ADVERTISING_PORTAL_CONFIGURATION_ID: 'bpc_LocalFixture',
    STRIPE_SECRET_KEY: 'sk_test_LocalFixtureOnly',
    STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
    SUPABASE_URL: 'https://fixture.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'local-test-only-service-role-fixture',
    ...overrides,
  };
}

function request(headers = {}, body) {
  return new Request('https://fixture.supabase.co/functions/v1/advertising-billing', {
    method: 'POST', headers, ...(body === undefined ? {} : { body }),
  });
}

function confirmedUser(overrides = {}) {
  return { id: OWNER, email: 'advertiser@example.test', email_confirmed_at: '2026-01-01T00:00:00Z',
    is_anonymous: false, ...overrides };
}

function priceFixture(overrides = {}) {
  return { id: PRICE, active: true, unit_amount: 1250, currency: 'usd', type: 'recurring',
    billing_scheme: 'per_unit', recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' },
    ...overrides };
}

function snapshotFixture() {
  return {
    id: 'sub_LocalFixture', status: 'active', cancel_at_period_end: false, pause_collection: null,
    items: { has_more: false, data: [{ id: 'si_LocalFixture', price: PRICE, quantity: 1,
      current_period_start: PERIOD_START, current_period_end: PERIOD_END }] },
    latest_invoice: {
      id: 'in_LocalFixture', status: 'paid',
      parent: { type: 'subscription_details', subscription_details: { subscription: 'sub_LocalFixture' } },
      lines: { has_more: false, data: [{ id: 'il_LocalFixture',
        pricing: { type: 'price_details', price_details: { price: PRICE } },
        parent: { type: 'subscription_item_details', subscription_item_details: { subscription_item: 'si_LocalFixture' } },
        period: { start: PERIOD_START, end: PERIOD_END },
      }] },
    },
  };
}

function expectAdError(status, code) {
  return error => error instanceof AdError && error.status === status && error.code === code;
}

function signedToken(payload, secret = EVENT_SECRET) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`;
}

function tokenPayload(overrides = {}) {
  return { v: 1, ad: AD, nonce: NONCE, iat: NOW, exp: NOW + TOKEN_LIFETIME_SECONDS,
    url: 'https://advertiser.example.test/coins?campaign=monthly', ...overrides };
}

function stripeSignature(raw, timestamp = NOW, secret = WEBHOOK_SECRET) {
  return createHmac('sha256', secret).update(`${timestamp}.${raw}`).digest('hex');
}

test('advertising stays disabled by default and without every required server setting', () => {
  assert.equal(advertisingConfig({}).enabled, false);
  assert.equal(advertisingConfig(configEnv()).enabled, true);
  for (const field of ['ADVERTISING_ENABLED', 'ADVERTISING_SITE_URL', 'ADVERTISING_EVENT_SECRET',
    'STRIPE_ADVERTISING_PRICE_ID', 'STRIPE_ADVERTISING_PORTAL_CONFIGURATION_ID', 'STRIPE_SECRET_KEY',
    'STRIPE_WEBHOOK_SECRET', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY']) {
    assert.equal(advertisingConfig(configEnv({ [field]: '' })).enabled, false, field);
  }
  for (const value of ['TRUE', true, '1']) {
    assert.equal(advertisingConfig(configEnv({ ADVERTISING_ENABLED: value })).enabled, false);
  }
  assert.equal(advertisingConfig(configEnv()).liveMode, false);
  assert.equal(advertisingConfig(configEnv({ STRIPE_SECRET_KEY: 'rk_live_LocalFixtureOnly' })).liveMode, true);
});

test('hosted staging allows only its paired origin, distinct tiers and test credentials', () => {
  const staging = {
    SUPABASE_URL: 'https://uyccxknjcugtvgoiukoh.supabase.co',
    ADVERTISING_SITE_URL: 'https://coinxchange-staging.pages.dev',
    ADVERTISING_ALLOWED_ORIGINS: 'https://mycoinxchange.com',
    STRIPE_ADVERTISING_BRONZE_PRICE_ID: 'price_Bronze',
    STRIPE_ADVERTISING_SILVER_PRICE_ID: 'price_Silver',
    STRIPE_ADVERTISING_GOLD_PRICE_ID: 'price_Gold',
  };
  const config = advertisingConfig(configEnv(staging));
  assert.equal(config.enabled, true);
  assert.deepEqual([...config.allowedOrigins], [staging.ADVERTISING_SITE_URL]);
  assert.deepEqual(config.checkoutPlans.map(plan => plan.amount), [1999, 4999, 9999]);
  for (const overrides of [
    { STRIPE_SECRET_KEY: 'sk_live_LocalFixtureOnly' },
    { SUPABASE_URL: 'https://other.example.test' },
    { ADVERTISING_SITE_URL: 'https://mycoinxchange.com' },
  ]) {
    const rejected = advertisingConfig(configEnv({ ...staging, ...overrides }));
    assert.equal(rejected.stripeKey, null);
    assert.equal(rejected.enabled, false);
  }
  assert.equal(advertisingConfig(configEnv({
    SUPABASE_URL: staging.SUPABASE_URL, ADVERTISING_SITE_URL: staging.ADVERTISING_SITE_URL,
  })).enabled, false);
});

test('configuration rejects unsafe origins and malformed provider identifiers', () => {
  const rejected = {
    ADVERTISING_SITE_URL: 'https://example.test/subpath',
    SUPABASE_URL: 'https://user:password@example.test',
    STRIPE_ADVERTISING_PRICE_ID: 'price_fixture?price=another',
    STRIPE_ADVERTISING_PORTAL_CONFIGURATION_ID: 'bpc_fixture/other',
    STRIPE_SECRET_KEY: 'pk_test_LocalFixtureOnly',
    STRIPE_WEBHOOK_SECRET: 'not-a-webhook-secret',
    ADVERTISING_EVENT_SECRET: 'too-short',
  };
  for (const [field, value] of Object.entries(rejected)) {
    assert.equal(advertisingConfig(configEnv({ [field]: value })).enabled, false, field);
  }
  const config = advertisingConfig(configEnv({ ADVERTISING_ALLOWED_ORIGINS:
    'https://valid.example.test/,http://insecure.example.test,https://wrong.example.test/path,https://valid.example.test/' }));
  assert.deepEqual([...config.allowedOrigins].sort(), ['https://staging-fixture.example.test', 'https://valid.example.test']);
});

test('CORS accepts exact configured origins and does not accept suffixes or absent Origin', () => {
  const config = advertisingConfig(configEnv());
  for (const value of ['https://staging-fixture.example.test', 'https://mycoinxchange.com', 'https://preview.example.test']) {
    assert.equal(allowedOrigin(request({ origin: value }), config), value);
  }
  for (const value of [undefined, 'null', 'http://mycoinxchange.com', 'https://mycoinxchange.com.evil.test',
    'https://mycoinxchange.com:8443', 'https://unlisted.example.test']) {
    assert.throws(() => allowedOrigin(request(value === undefined ? {} : { origin: value }), config),
      expectAdError(403, 'origin_not_allowed'));
  }
  const response = jsonResponse({ ok: true }, 200, 'https://mycoinxchange.com');
  assert.equal(response.headers.get('access-control-allow-origin'), 'https://mycoinxchange.com');
  assert.equal(response.headers.get('vary'), 'Origin');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('access-control-allow-credentials'), null);
  assert.equal(jsonResponse({ ok: true }).headers.get('access-control-allow-origin'), null);
});

test('authentication checks Supabase Auth and accepts only a confirmed named user', async () => {
  const user = confirmedUser();
  let calls = 0;
  assert.equal(await verifiedUser(request({ authorization: `Bearer ${ACCESS_TOKEN}` }), async token => {
    calls += 1;
    assert.equal(token, ACCESS_TOKEN);
    return user;
  }), user);
  assert.equal(calls, 1);
  const unverified = [null, confirmedUser({ id: 'not-a-user-id' }), confirmedUser({ is_anonymous: true }),
    confirmedUser({ email: '' }), confirmedUser({ email_confirmed_at: null }), confirmedUser({ email_confirmed_at: 'invalid' }),
    confirmedUser({ email_confirmed_at: null, user_metadata: { email_verified: true, role: 'founder' } })];
  for (const value of unverified) {
    await assert.rejects(verifiedUser(request({ authorization: `Bearer ${ACCESS_TOKEN}` }), async () => value),
      expectAdError(401, 'verified_account_required'));
  }
});

test('malformed authorization is rejected before contacting Auth', async () => {
  for (const header of [undefined, 'Basic fixture', 'Bearer short', `Bearer ${'x'.repeat(16001)}`, `Bearer ${ACCESS_TOKEN} second`]) {
    let called = false;
    await assert.rejects(verifiedUser(request(header === undefined ? {} : { authorization: header }), async () => {
      called = true; return confirmedUser();
    }), expectAdError(401, 'sign_in_required'));
    assert.equal(called, false);
  }
  await assert.rejects(verifiedUser(request({ authorization: `Bearer ${ACCESS_TOKEN}` }), async () => {
    throw new Error('Auth is unavailable');
  }), /Auth is unavailable/);
});

test('JSON requests require objects and bounded, valid UTF-8 bodies', async () => {
  assert.deepEqual(await readJson(request({ 'content-type': 'application/json; charset=utf-8' }, '{"action":"plan"}')), { action: 'plan' });
  for (const text of ['null', '[]', 'true', '"plan"', '{']) {
    await assert.rejects(readJson(request({ 'content-type': 'application/json' }, text)), expectAdError(400, 'invalid_request'));
  }
  await assert.rejects(readJson(request({ 'content-type': 'text/plain' }, '{}')), expectAdError(415, 'json_required'));
  await assert.rejects(readJson(request({ 'content-type': 'application/json' }, new Uint8Array([0xc3, 0x28]))),
    expectAdError(400, 'invalid_request'));
  await assert.rejects(readBody(request({ 'content-length': '9000' }, '{}')), expectAdError(413, 'request_too_large'));
  await assert.rejects(readJson(request({ 'content-type': 'application/json' }, `{"value":"${'x'.repeat(9000)}"}`)),
    expectAdError(413, 'request_too_large'));
  assert.equal(await readBody(request({}, 'abcd'), 4), 'abcd');
});

test('unexpected provider errors are not exposed to a browser', async () => {
  const response = publicError(new Error('provider secret=local-sensitive-fixture customer=cus_fixture'));
  assert.equal(response.status, 503);
  const body = await response.text();
  assert.equal(body.includes('local-sensitive-fixture'), false);
  assert.equal(body.includes('cus_fixture'), false);
  const expected = publicError(new AdError(409, 'billing_pending', 'Billing is being synchronized.'));
  assert.equal(expected.status, 409);
  assert.equal((await expected.json()).code, 'billing_pending');
});

test('monthly prices expose integer minor units and an explicit currency exponent', () => {
  for (const currency of ['usd', 'cad', 'eur', 'gbp', 'aud', 'nzd', 'chf']) {
    assert.deepEqual(validatePrice(priceFixture({ currency, unit_amount: 1234 })), {
      enabled: true, amount: 1234, currency, currencyExponent: 2, interval: 'month', name: 'Monthly sponsor placement',
    });
  }
  for (const currency of ['jpy', 'bhd', 'usd ', 'USD', 'unknown', null]) {
    assert.throws(() => validatePrice(priceFixture({ currency })), expectAdError(503, 'plan_unavailable'));
  }
});

test('annual, metered, tiered, free, fractional, and inactive prices cannot be sold as the monthly plan', () => {
  const invalid = [null, priceFixture({ active: false }), priceFixture({ type: 'one_time' }),
    priceFixture({ billing_scheme: 'tiered' }), ...[0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, null, '1000']
      .map(unit_amount => priceFixture({ unit_amount })),
    priceFixture({ recurring: { interval: 'year', interval_count: 1, usage_type: 'licensed' } }),
    priceFixture({ recurring: { interval: 'month', interval_count: 2, usage_type: 'licensed' } }),
    priceFixture({ recurring: { interval: 'month', interval_count: 1, usage_type: 'metered' } }),
    priceFixture({ recurring: null })];
  for (const value of invalid) assert.throws(() => validatePrice(value), expectAdError(503, 'plan_unavailable'));
});

test('the billing portal permits only period-end cancellation and no plan changes', () => {
  const valid = { active: true, features: { subscription_cancel: { enabled: true, mode: 'at_period_end' },
    subscription_update: { enabled: false } } };
  assert.doesNotThrow(() => validatePortal(valid));
  const invalid = [null, { ...valid, active: false },
    { active: true, features: {} },
    { active: true, features: { subscription_cancel: { enabled: false, mode: 'at_period_end' } } },
    { active: true, features: { subscription_cancel: { enabled: true, mode: 'immediately' } } },
    { active: true, features: { ...valid.features, subscription_update: { enabled: true } } }];
  for (const portal of invalid) assert.throws(() => validatePortal(portal), expectAdError(503, 'portal_unavailable'));
});

test('payment redirects require the exact Stripe host and safe HTTPS destinations', () => {
  assert.equal(stripeHostedUrl('https://checkout.stripe.com/c/pay/cs_fixture', 'checkout.stripe.com'),
    'https://checkout.stripe.com/c/pay/cs_fixture');
  assert.equal(stripeHostedUrl('https://billing.stripe.com/p/session/fixture', 'billing.stripe.com'),
    'https://billing.stripe.com/p/session/fixture');
  for (const url of ['http://checkout.stripe.com/c/pay/fixture', 'https://checkout.stripe.com.evil.test/fixture',
    'https://checkout.stripe.com:8443/fixture', 'https://user@checkout.stripe.com/fixture',
    'javascript:alert(1)', 'https://billing.stripe.com/fixture']) {
    assert.throws(() => stripeHostedUrl(url, 'checkout.stripe.com'));
  }
  for (const url of ['http://advertiser.example.test', 'javascript:alert(1)', 'data:text/html,hi',
    'https://user:pass@advertiser.example.test', 'https://advertiser.example.test/a b', 'https://advertiser.example.test/\n']) {
    assert.equal(safeHttpsUrl(url), null);
  }
});

test('ad tokens bind campaign, render nonce, destination and a ten-minute lifetime', async () => {
  const token = await mintAdToken({ id: AD, destination_url: 'https://advertiser.example.test/coins?campaign=monthly' },
    EVENT_SECRET, NOW, NONCE);
  assert.equal(token, signedToken(tokenPayload()));
  assert.deepEqual(await verifyAdToken(token, EVENT_SECRET, NOW + 599), tokenPayload());
  await assert.rejects(verifyAdToken(token, EVENT_SECRET, NOW + 600), expectAdError(400, 'invalid_ad_token'));
  await assert.rejects(verifyAdToken(token, 'another-local-fixture-secret-at-least-32-chars', NOW),
    expectAdError(400, 'invalid_ad_token'));
});

test('ad token tampering, replay outside the time window, and malformed claims fail closed', async () => {
  const original = signedToken(tokenPayload());
  const [body, signature] = original.split('.');
  const replacedBody = Buffer.from(JSON.stringify(tokenPayload({ url: 'https://attacker.example.test' }))).toString('base64url');
  for (const token of [`${replacedBody}.${signature}`, `${body}.${signature.slice(0, -3)}AAA`,
    `${original}.extra`, 'missing-signature', '', 'a'.repeat(4097)]) {
    await assert.rejects(verifyAdToken(token, EVENT_SECRET, NOW), expectAdError(400, 'invalid_ad_token'));
  }
  const invalidClaims = [{ v: 2 }, { ad: 'invalid' }, { nonce: 'invalid' }, { iat: NOW + 6, exp: NOW + 606 },
    { iat: NOW + 0.5, exp: NOW + 600.5 }, { exp: NOW + 3600 }, { url: 'http://advertiser.example.test' },
    { url: 'https://user:password@advertiser.example.test' }];
  for (const overrides of invalidClaims) {
    await assert.rejects(verifyAdToken(signedToken(tokenPayload(overrides)), EVENT_SECRET, NOW),
      expectAdError(400, 'invalid_ad_token'));
  }
  await assert.rejects(mintAdToken({ id: AD, destination_url: 'javascript:alert(1)' }, EVENT_SECRET, NOW, NONCE));
  await assert.rejects(mintAdToken({ id: AD, destination_url: 'https://advertiser.example.test' }, 'short', NOW, NONCE));
});

test('Stripe signatures verify the original bytes and accept a matching signature among multiple v1 entries', async () => {
  const raw = '{"id":"evt_LocalFixture","data":{"object":{"id":"sub_LocalFixture"}}}';
  const signature = stripeSignature(raw);
  assert.equal(await verifyStripeSignature(raw, `t=${NOW},v1=${signature}`, WEBHOOK_SECRET, NOW), true);
  assert.equal(await verifyStripeSignature(raw, `t=${NOW},v1=${'0'.repeat(64)},v1=${signature}`, WEBHOOK_SECRET, NOW), true);
  assert.equal(await verifyStripeSignature(raw, `t=${NOW},v1=${signature},v0=${'0'.repeat(64)}`, WEBHOOK_SECRET, NOW + 300), true);
  assert.equal(await verifyStripeSignature(raw + '\n', `t=${NOW},v1=${signature}`, WEBHOOK_SECRET, NOW), false);
  assert.equal(await verifyStripeSignature(raw, `t=${NOW},v1=${signature}`, 'whsec_WrongLocalFixture', NOW), false);
});

test('Stripe signature verification rejects expired, future, ambiguous and malformed headers', async () => {
  const raw = '{}';
  const signature = stripeSignature(raw);
  for (const timestamp of [NOW - 301, NOW + 301]) {
    assert.equal(await verifyStripeSignature(raw, `t=${timestamp},v1=${stripeSignature(raw, timestamp)}`, WEBHOOK_SECRET, NOW), false);
  }
  for (const header of [undefined, '', `t=${NOW},t=${NOW},v1=${signature}`, `v1=${signature}`,
    `t=not-a-number,v1=${signature}`, `t=${NOW},v1=xyz`, `t=${NOW},v1=${signature.toUpperCase()}`,
    'x'.repeat(4097)]) {
    assert.equal(await verifyStripeSignature(raw, header, WEBHOOK_SECRET, NOW), false);
  }
});

test('Basil invoice evidence grants only the matching paid subscription period', () => {
  const subscription = snapshotFixture();
  const snapshot = subscriptionSnapshot(subscription, PRICE);
  assert.equal(snapshot.status, 'active');
  assert.equal(snapshot.priceId, PRICE);
  assert.equal(snapshot.currentPeriodEnd, epochIso(PERIOD_END));
  assert.equal(snapshot.paidThrough, epochIso(PERIOD_END));
  assert.equal(snapshot.cancelAtPeriodEnd, false);
  // Stripe expandable IDs may be either strings or expanded objects.
  subscription.items.data[0].price = { id: PRICE };
  subscription.latest_invoice.parent.subscription_details.subscription = { id: subscription.id };
  subscription.latest_invoice.lines.data[0].pricing.price_details.price = { id: PRICE };
  subscription.latest_invoice.lines.data[0].parent.subscription_item_details.subscription_item = { id: 'si_LocalFixture' };
  assert.equal(subscriptionSnapshot(subscription, PRICE).paidThrough, epochIso(PERIOD_END));
});

test('a paid invoice cannot authorize another subscription, item or price', () => {
  const mutations = [
    sub => { sub.latest_invoice.parent.subscription_details.subscription = 'sub_Other'; },
    sub => { sub.latest_invoice.parent.type = 'quote_details'; },
    sub => { sub.latest_invoice.lines.data[0].parent.subscription_item_details.subscription_item = 'si_Other'; },
    sub => { sub.latest_invoice.lines.data[0].parent.type = 'invoice_item_details'; },
    sub => { sub.latest_invoice.lines.data[0].pricing.price_details.price = 'price_Other'; },
    sub => { sub.latest_invoice.lines.data[0].pricing.type = 'other'; },
    sub => { delete sub.latest_invoice.parent; sub.latest_invoice.subscription = sub.id; },
    sub => { delete sub.latest_invoice.lines.data[0].pricing; sub.latest_invoice.lines.data[0].price = PRICE; },
    sub => { delete sub.latest_invoice.lines.data[0].parent; sub.latest_invoice.lines.data[0].subscription_item = 'si_LocalFixture'; },
  ];
  for (const mutate of mutations) {
    const subscription = snapshotFixture(); mutate(subscription);
    assert.equal(subscriptionSnapshot(subscription, PRICE).paidThrough, null);
  }
});

test('paid-through is capped by both the invoice line and current subscription item period', () => {
  const subscription = snapshotFixture();
  subscription.latest_invoice.lines.data[0].period.end = PERIOD_END + 90 * 86400;
  assert.equal(subscriptionSnapshot(subscription, PRICE).paidThrough, epochIso(PERIOD_END));
  subscription.latest_invoice.lines.data[0].period.end = PERIOD_END - 100;
  assert.equal(subscriptionSnapshot(subscription, PRICE).paidThrough, epochIso(PERIOD_END - 100));
  const unrelated = structuredClone(subscription.latest_invoice.lines.data[0]);
  unrelated.period.end = PERIOD_END + 365 * 86400;
  unrelated.pricing.price_details.price = 'price_Unrelated';
  subscription.latest_invoice.lines.data.push(unrelated);
  assert.equal(subscriptionSnapshot(subscription, PRICE).paidThrough, epochIso(PERIOD_END - 100));
});

test('unpaid, missing or unexpanded invoices cannot grant an entitlement', () => {
  for (const status of ['open', 'draft', 'void', 'uncollectible', null]) {
    const subscription = snapshotFixture(); subscription.latest_invoice.status = status;
    assert.equal(subscriptionSnapshot(subscription, PRICE).paidThrough, null);
  }
  for (const invoice of [null, undefined, 'in_Unexpanded']) {
    const subscription = snapshotFixture(); subscription.latest_invoice = invoice;
    assert.equal(subscriptionSnapshot(subscription, PRICE).paidThrough, null);
  }
  const subscription = snapshotFixture(); subscription.latest_invoice.lines.data = [];
  assert.equal(subscriptionSnapshot(subscription, PRICE).paidThrough, null);
});

test('invalid or missing billing periods cannot grant future service', () => {
  for (const end of [undefined, null, 0, -1, 253402300799, '1800000000', NaN]) {
    const subscription = snapshotFixture(); subscription.items.data[0].current_period_end = end;
    // The pre-Basil top-level period cannot stand in for the actual subscription item.
    subscription.current_period_end = PERIOD_END;
    assert.equal(subscriptionSnapshot(subscription, PRICE).paidThrough, null);
  }
  for (const period of [{ start: PERIOD_END, end: PERIOD_END }, { start: PERIOD_END, end: PERIOD_START },
    { start: PERIOD_START, end: PERIOD_END + 0.5 }, { start: PERIOD_START, end: '1900000000' }]) {
    const subscription = snapshotFixture(); subscription.latest_invoice.lines.data[0].period = period;
    assert.equal(subscriptionSnapshot(subscription, PRICE).paidThrough, null);
  }
});

test('active subscriptions with truncated invoice evidence fail closed for retry', () => {
  const subscription = snapshotFixture(); subscription.latest_invoice.lines.has_more = true;
  assert.throws(() => subscriptionSnapshot(subscription, PRICE), /[Ii]ncomplete invoice/);
});

test('period-end cancellation retains only the paid month', () => {
  const subscription = snapshotFixture(); subscription.cancel_at_period_end = true;
  assert.deepEqual(subscriptionSnapshot(subscription, PRICE), { status: 'active', priceId: PRICE,
    currentPeriodEnd: epochIso(PERIOD_END), paidThrough: epochIso(PERIOD_END), cancelAtPeriodEnd: true });
});

test('non-serving states reconcile even if invoice evidence is truncated', () => {
  for (const status of ['canceled', 'incomplete_expired', 'past_due', 'paused', 'unpaid', 'incomplete', 'trialing']) {
    const subscription = snapshotFixture(); subscription.status = status;
    subscription.latest_invoice.lines.has_more = true;
    const snapshot = subscriptionSnapshot(subscription, PRICE);
    assert.equal(snapshot.status, status, status);
    assert.equal(snapshot.paidThrough, null, status);
  }
});

test('unknown statuses, paused collection and unexpected plans stop serving without granting payment', () => {
  const mutations = [
    sub => { sub.status = 'unknown_future_status'; },
    sub => { sub.pause_collection = { behavior: 'keep_as_draft' }; },
    sub => { sub.items.data[0].price = 'price_OtherPlan'; },
    sub => { sub.items.data[0].quantity = 2; },
    sub => { sub.items.data[0].quantity = 0; },
    sub => { sub.items.data[0].quantity = '1'; },
    sub => { sub.items.data.push(structuredClone(sub.items.data[0])); },
    sub => { sub.items.data = []; },
    sub => { sub.items.has_more = true; },
  ];
  for (const mutate of mutations) {
    const subscription = snapshotFixture(); mutate(subscription);
    subscription.latest_invoice.lines.has_more = true;
    const snapshot = subscriptionSnapshot(subscription, PRICE);
    assert.equal(snapshot.status, 'paused');
    assert.equal(snapshot.paidThrough, null);
  }
});

test('terminal states stay terminal even when the plan is unexpected or collection paused', () => {
  for (const status of ['canceled', 'incomplete_expired']) {
    const subscription = snapshotFixture(); subscription.status = status;
    subscription.items.data[0].price = 'price_NoLongerSupported';
    subscription.pause_collection = { behavior: 'void' };
    subscription.latest_invoice.lines.has_more = true;
    const snapshot = subscriptionSnapshot(subscription, PRICE);
    assert.equal(snapshot.status, status);
    assert.equal(snapshot.paidThrough, null);
  }
});
