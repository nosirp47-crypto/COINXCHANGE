import assert from 'node:assert/strict';
import { createHmac, webcrypto } from 'node:crypto';
import test from 'node:test';
import { createAdvertisingHandlers, selectHomepageSponsor } from '../supabase/functions/_shared/advertising-handlers.js';

globalThis.crypto ||= webcrypto;

// All identifiers and credentials in this suite are synthetic fixtures. The
// injected services below never import the provider runtime or use the network.
const OWNER = '10000000-0000-4000-8000-000000000001';
const OTHER = '10000000-0000-4000-8000-000000000002';
const AD = '20000000-0000-4000-8000-000000000001';
const NONCE = '30000000-0000-4000-8000-000000000001';
const NOW = 1_800_000_000;
const END = NOW + 30 * 86_400;
const PRICE = 'price_MonthlyFixture';
const PORTAL = 'bpc_LocalFixture';
const CUSTOMER = 'cus_LocalFixture';
const SUB = 'sub_LocalFixture';
const SITE = 'https://coinxchange-staging.pages.dev';
const SUPABASE = 'https://fixture.supabase.co';
const EVENT_SECRET = 'local-test-only-advertising-event-secret';
const WEBHOOK_SECRET = 'whsec_LocalFixtureOnly';
const ACCESS_TOKEN = 'local-test-only-confirmed-user-token';
const copy = value => structuredClone(value);

function subscription(patch = {}) {
  return {
    id: SUB, customer: CUSTOMER, livemode: false, status: 'active',
    cancel_at_period_end: false, pause_collection: null,
    metadata: { owner_id: OWNER, campaign_id: AD, price_id: PRICE },
    items: { has_more: false, data: [{ id: 'si_LocalFixture', price: PRICE, quantity: 1,
      current_period_start: NOW - 1_000, current_period_end: END }] },
    latest_invoice: {
      id: 'in_LocalFixture', status: 'paid',
      parent: { type: 'subscription_details', subscription_details: { subscription: SUB } },
      lines: { has_more: false, data: [{ id: 'il_LocalFixture',
        pricing: { type: 'price_details', price_details: { price: PRICE } },
        parent: { type: 'subscription_item_details', subscription_item_details: { subscription_item: 'si_LocalFixture' } },
        period: { start: NOW - 1_000, end: END } }] }
    }, ...patch
  };
}

function session(patch = {}) {
  return { id: 'cs_OpenFixture', customer: CUSTOMER, livemode: false, status: 'open',
    mode: 'subscription', metadata: { owner_id: OWNER, campaign_id: AD, price_id: PRICE },
    subscription: null, created: NOW - 30,
    url: 'https://checkout.stripe.com/c/pay/cs_OpenFixture', ...patch };
}

function event(patch = {}) {
  return { id: 'evt_LocalFixture', created: NOW, livemode: false,
    type: 'customer.subscription.updated', data: { object: { id: SUB } }, ...patch };
}

function harness(options = {}) {
  const env = {
    ADVERTISING_ENABLED: 'true', ADVERTISING_SITE_URL: SITE,
    ADVERTISING_ALLOWED_ORIGINS: 'https://mycoinxchange.com, https://preview.example.test/',
    ADVERTISING_EVENT_SECRET: EVENT_SECRET,
    STRIPE_ADVERTISING_PRICE_ID: PRICE,
    STRIPE_ADVERTISING_PORTAL_CONFIGURATION_ID: PORTAL,
    STRIPE_SECRET_KEY: 'sk_test_LocalFixtureOnly', STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
    SUPABASE_URL: SUPABASE, SUPABASE_SERVICE_ROLE_KEY: 'local-test-only-service-role-fixture',
    ...options.env
  };
  const state = {
    clock: NOW * 1_000, lease: null, nonceCount: 0,
    user: { id: OWNER, email: 'advertiser@example.test',
      email_confirmed_at: '2026-01-01T00:00:00Z', is_anonymous: false },
    context: { campaign: { id: AD, owner_id: OWNER, review_status: 'approved', creative_revision: 1 },
      customer_id: CUSTOMER, subscription_id: null, status: null },
    price: { id: PRICE, livemode: false, active: true, unit_amount: 1_250, currency: 'usd',
      type: 'recurring', billing_scheme: 'per_unit',
      recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' } },
    portal: { id: PORTAL, livemode: false, active: true, features: {
      subscription_cancel: { enabled: true, mode: 'at_period_end' }, subscription_update: { enabled: false } } },
    customer: { id: CUSTOMER, livemode: false,
      metadata: { owner_id: OWNER, purpose: 'coinxchange_advertising' } },
    subscriptions: [], sessions: [], latestSubscription: subscription(),
    lineItems: { has_more: false, data: [{ price: PRICE, quantity: 1 }] },
    candidates: [{ id: AD, business_name: 'Fixture Coins', headline: 'Collect remarkable coins',
      body: 'Explore our monthly collection.', destination_url: 'https://advertiser.example.test/coins?campaign=monthly' }],
    syncedEvents: new Set(), recordedEvents: new Set(), ...options.state
  };
  const calls = [];
  async function defaultRpc(name, parameters) {
    if (name === 'ad_checkout_lock') {
      if (parameters.p_release) {
        if (state.lease === parameters.p_nonce) state.lease = null;
        return true;
      }
      if (state.lease) return false;
      state.lease = parameters.p_nonce;
      return true;
    }
    if (name === 'ad_billing_context') return copy(state.context);
    if (name === 'ad_set_customer') {
      state.context.customer_id = parameters.p_customer_id;
      return parameters.p_customer_id;
    }
    if (['ad_sync_subscription','ad_sync_subscription_tier'].includes(name)) {
      if (state.syncedEvents.has(parameters.p_event_id)) return false;
      state.syncedEvents.add(parameters.p_event_id);
      return true;
    }
    if (name === 'ad_public_candidates') return copy(state.candidates);
    if (name === 'ad_record_event') {
      const key = `${parameters.p_campaign_id}:${parameters.p_nonce}:${parameters.p_kind}`;
      if (state.recordedEvents.has(key)) return false;
      state.recordedEvents.add(key);
      return true;
    }
    throw new Error(`Unexpected fixture RPC: ${name}`);
  }
  async function defaultStripe(method, path) {
    if (method === 'GET' && path === `/prices/${PRICE}`) return copy(state.price);
    if (method === 'GET' && path === `/billing_portal/configurations/${PORTAL}`) return copy(state.portal);
    if (method === 'GET' && path === `/customers/${CUSTOMER}`) return copy(state.customer);
    if (method === 'GET' && path === '/subscriptions') return { data: copy(state.subscriptions), has_more: false };
    if (method === 'GET' && path === '/checkout/sessions') return { data: copy(state.sessions), has_more: false };
    if (method === 'GET' && path === `/subscriptions/${SUB}`) return copy(state.latestSubscription);
    if (method === 'GET' && /^\/checkout\/sessions\/cs_[A-Za-z0-9_]+\/line_items$/.test(path)) return copy(state.lineItems);
    if (method === 'POST' && path === '/customers') return copy(state.customer);
    if (method === 'POST' && path === '/checkout/sessions') return {
      id: 'cs_CreatedFixture', livemode: false, url: 'https://checkout.stripe.com/c/pay/cs_CreatedFixture'
    };
    if (method === 'POST' && path === '/billing_portal/sessions') return { url: 'https://billing.stripe.com/p/session/fixture' };
    throw new Error(`Unexpected fixture Stripe request: ${method} ${path}`);
  }
  const service = {
    getUser: async token => {
      calls.push({ kind: 'auth', token });
      return options.getUser ? options.getUser(token, state) : copy(state.user);
    },
    rpc: async (name, parameters) => {
      calls.push({ kind: 'rpc', name, parameters: copy(parameters) });
      return options.rpc ? options.rpc(name, parameters, defaultRpc, state) : defaultRpc(name, parameters);
    },
    stripe: async (method, path, parameters, idempotency) => {
      calls.push({ kind: 'stripe', method, path, parameters: copy(parameters), idempotency });
      return options.stripe ? options.stripe(method, path, parameters, idempotency, defaultStripe, state)
        : defaultStripe(method, path, parameters, idempotency);
    }
  };
  const handlers = createAdvertisingHandlers({ env,
    services: settings => { calls.push({ kind: 'factory', deadline: settings.deadline }); return service; },
    now: () => state.clock,
    newNonce: () => `30000000-0000-4000-8000-${String(++state.nonceCount).padStart(12, '0')}`
  });
  return { handlers, state, calls };
}

function jsonRequest(endpoint, body, options = {}) {
  const { method = 'POST', origin = SITE, authorization = `Bearer ${ACCESS_TOKEN}` } = options;
  const headers = { 'content-type': 'application/json' };
  if (origin !== null) headers.origin = origin;
  if (authorization !== null) headers.authorization = authorization;
  return new Request(`${SUPABASE}/functions/v1/advertising-${endpoint}`, {
    method, headers, ...(['GET', 'HEAD', 'OPTIONS'].includes(method) ? {} : { body: JSON.stringify(body) })
  });
}
const billing = (h, action, extra = {}, options = {}) => h.handlers.billing(jsonRequest('billing', { action, ...extra }, options));
const events = (h, action, extra = {}, options = {}) => h.handlers.events(jsonRequest('events', { action, ...extra }, options));
const stripeCalls = (h, path, method) => h.calls.filter(c => c.kind === 'stripe' && c.path === path && (!method || c.method === method));
const rpcCalls = (h, name) => h.calls.filter(c => c.kind === 'rpc' && c.name === name);
async function body(response, status = 200) {
  assert.equal(response.status, status);
  return response.json();
}
async function errorCode(response, status, code) {
  assert.equal((await body(response, status)).code, code);
}
async function redacted(response, webhook = false) {
  assert.deepEqual(await body(response, 503), webhook
    ? { error: 'Webhook reconciliation is temporarily unavailable.' }
    : { error: 'Advertising is temporarily unavailable. Please try again later.', code: 'advertising_unavailable' });
}
function signedWebhook(payload = event(), options = {}) {
  const raw = options.raw ?? JSON.stringify(payload);
  const timestamp = options.timestamp ?? NOW;
  const signature = createHmac('sha256', WEBHOOK_SECRET).update(`${timestamp}.${raw}`).digest('hex');
  return new Request(`${SUPABASE}/functions/v1/advertising-webhook`, { method: 'POST',
    headers: { 'content-type': 'application/json', 'stripe-signature': options.signature ?? `t=${timestamp},v1=${signature}` },
    body: options.transmittedBody ?? raw });
}
function independentToken(patch = {}) {
  const payload = { v: 1, ad: AD, nonce: NONCE, iat: NOW, exp: NOW + 600,
    url: 'https://advertiser.example.test/coins?campaign=monthly', ...patch };
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${encoded}.${createHmac('sha256', EVENT_SECRET).update(encoded).digest('base64url')}`;
}
function clickRequest(token) {
  const url = new URL(`${SUPABASE}/functions/v1/advertising-events`);
  url.searchParams.set('action', 'click'); url.searchParams.set('token', token);
  return new Request(url);
}
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

test('disabled plan and serve return inert results without constructing a provider service', async () => {
  for (const env of [{ ADVERTISING_ENABLED: 'false' }, { STRIPE_ADVERTISING_PRICE_ID: '' }]) {
    const h = harness({ env });
    assert.deepEqual(await body(await billing(h, 'plan')), { enabled: false, amount: null, currency: null,
      currencyExponent: null, interval: 'month', name: 'Monthly sponsor placement' });
    assert.deepEqual(await body(await events(h, 'serve')), { ad: null });
    assert.deepEqual(h.calls, []);
  }
});

test('billing and tracking enforce exact origins, and valid preflight requires no service', async () => {
  for (const endpoint of ['billing', 'events']) {
    for (const origin of [null, 'null', `${SITE}.attacker.test`, `${SITE}/`, 'http://coinxchange-staging.pages.dev']) {
      const h = harness();
      const response = await h.handlers[endpoint](jsonRequest(endpoint, { action: endpoint === 'billing' ? 'plan' : 'serve' }, { origin }));
      await errorCode(response, 403, 'origin_not_allowed');
      assert.equal(response.headers.get('Access-Control-Allow-Origin'), null);
      assert.deepEqual(h.calls, []);
    }
    for (const origin of [SITE, 'https://mycoinxchange.com', 'https://preview.example.test']) {
      const h = harness();
      const response = await h.handlers[endpoint](jsonRequest(endpoint, {}, { method: 'OPTIONS', origin }));
      assert.deepEqual(await body(response), {});
      assert.equal(response.headers.get('Access-Control-Allow-Origin'), origin);
      assert.equal(response.headers.get('Access-Control-Allow-Credentials'), null);
      assert.equal(response.headers.get('Cache-Control'), 'no-store');
      assert.deepEqual(h.calls, []);
    }
  }
});

test('checkout and portal require a bearer token validated by Auth and a confirmed account', async () => {
  for (const action of ['checkout', 'portal']) {
    for (const authorization of [null, 'Bearer too-short', 'Basic local-fixture']) {
      const h = harness();
      await errorCode(await billing(h, action, {}, { authorization }), 401, 'sign_in_required');
      assert.equal(h.calls.some(c => c.kind === 'auth' || c.kind === 'stripe' || c.kind === 'rpc'), false);
    }
    for (const user of [null, { id: OWNER, email: 'a@example.test', email_confirmed_at: null },
      { id: OWNER, email: 'a@example.test', email_confirmed_at: '2026-01-01', is_anonymous: true },
      { id: 'invalid', email: 'a@example.test', email_confirmed_at: '2026-01-01' }]) {
      const h = harness({ state: { user } });
      await errorCode(await billing(h, action, { owner_id: OWNER, email_confirmed_at: '2026-01-01' }), 401, 'verified_account_required');
      assert.deepEqual(h.calls.filter(c => c.kind === 'auth'), [{ kind: 'auth', token: ACCESS_TOKEN }]);
      assert.equal(h.calls.some(c => c.kind === 'stripe' || c.kind === 'rpc'), false);
    }
  }
});

test('plan returns only validated server price data and requires safe cancellation configuration', async () => {
  const h = harness();
  assert.deepEqual(await body(await billing(h, 'plan', { price_id: 'price_Attacker', amount: 1 })), {
    enabled: true, amount: 1_250, currency: 'usd', currencyExponent: 2, interval: 'month', name: 'Monthly sponsor placement'
  });
  assert.equal(stripeCalls(h, `/prices/${PRICE}`).length, 1);
  assert.equal(h.calls.some(c => c.kind === 'auth'), false);
  h.state.portal.features.subscription_cancel.mode = 'immediately';
  await errorCode(await billing(h, 'checkout'), 503, 'portal_unavailable');
  assert.equal(stripeCalls(h, '/checkout/sessions', 'POST').length, 0);
});

test('checkout ignores client price, owner, campaign, customer and return URLs', async () => {
  const h = harness();
  const response = await billing(h, 'checkout', { price_id: 'price_Attacker', campaign_id: OTHER,
    owner_id: OTHER, customer_id: 'cus_Attacker', amount: 1, success_url: 'https://attacker.test', cancel_url: 'https://attacker.test' });
  assert.equal((await body(response)).url, 'https://checkout.stripe.com/c/pay/cs_CreatedFixture');
  const [created] = stripeCalls(h, '/checkout/sessions', 'POST');
  assert.deepEqual(created.parameters, {
    mode: 'subscription', customer: CUSTOMER, client_reference_id: OWNER,
    'line_items[0][price]': PRICE, 'line_items[0][quantity]': 1, 'payment_method_types[0]': 'card',
    success_url: `${SITE}/?advertising=success#member`, cancel_url: `${SITE}/?advertising=canceled#member`,
    'metadata[owner_id]': OWNER, 'metadata[campaign_id]': AD, 'metadata[price_id]': PRICE,
    'subscription_data[metadata][owner_id]': OWNER, 'subscription_data[metadata][campaign_id]': AD,
    'subscription_data[metadata][price_id]': PRICE
  });
  assert.equal(created.idempotency, `ad-checkout-${AD}-${PRICE}-first`);
  assert.equal(h.calls.find(c => c.kind === 'factory').deadline, NOW * 1_000 + 45_000);
  assert.deepEqual(rpcCalls(h, 'ad_checkout_lock').map(c => c.parameters), [
    { p_owner_id: OWNER, p_nonce: NONCE, p_release: false }, { p_owner_id: OWNER, p_nonce: NONCE, p_release: true }
  ]);
  assert.equal(h.state.lease, null);
});

test('checkout requires owner approval before creating a customer or checkout', async () => {
  for (const patch of [{ review_status: 'pending' }, { review_status: 'rejected' }, { owner_id: OTHER }]) {
    const h = harness(); Object.assign(h.state.context.campaign, patch); h.state.context.customer_id = null;
    await errorCode(await billing(h, 'checkout'), 409, 'approval_required');
    assert.equal(stripeCalls(h, '/customers', 'POST').length, 0);
    assert.equal(stripeCalls(h, '/checkout/sessions', 'POST').length, 0);
    assert.equal(h.state.lease, null);
  }
});

test('approval and creative revision are checked again immediately before payment', async () => {
  for (const [patch, code] of [[{ creative_revision: 2 }, 'advertisement_changed'], [{ review_status: 'pending' }, 'approval_required']]) {
    let reads = 0;
    const h = harness({ rpc: async (name, parameters, fallback, state) => {
      if (name === 'ad_billing_context' && ++reads === 2) Object.assign(state.context.campaign, patch);
      return fallback(name, parameters);
    } });
    await errorCode(await billing(h, 'checkout'), 409, code);
    assert.equal(stripeCalls(h, '/checkout/sessions', 'POST').length, 0);
    assert.equal(h.state.lease, null);
  }
});

test('customer ownership, purpose, deletion and payment mode fail closed', async () => {
  for (const patch of [{ metadata: { owner_id: OTHER, purpose: 'coinxchange_advertising' } },
    { metadata: { owner_id: OWNER, purpose: 'other_product' } }, { deleted: true }, { livemode: true }, { id: 'cus_OtherFixture' }]) {
    const h = harness(); Object.assign(h.state.customer, patch);
    await redacted(await billing(h, 'checkout'));
    assert.equal(stripeCalls(h, '/checkout/sessions', 'POST').length, 0);
    assert.equal(h.state.lease, null);
  }
});

test('new customer creation uses verified identity and stable owner idempotency', async () => {
  const h = harness(); h.state.context.customer_id = null;
  await body(await billing(h, 'checkout', { email: 'attacker@example.test', owner_id: OTHER }));
  const [created] = stripeCalls(h, '/customers', 'POST');
  assert.deepEqual(created.parameters, { email: 'advertiser@example.test',
    'metadata[owner_id]': OWNER, 'metadata[purpose]': 'coinxchange_advertising' });
  assert.equal(created.idempotency, `ad-customer-${OWNER}`);
  assert.deepEqual(rpcCalls(h, 'ad_set_customer')[0].parameters, { p_owner_id: OWNER, p_customer_id: CUSTOMER });
  await body(await billing(h, 'checkout'));
  assert.equal(stripeCalls(h, '/customers', 'POST').length, 1);
});

test('simultaneous checkout requests serialize under one owner lease', async () => {
  const entered = deferred(); const proceed = deferred(); let waiting = false;
  const h = harness({ rpc: async (name, parameters, fallback) => {
    if (name === 'ad_billing_context' && !waiting) {
      waiting = true; entered.resolve(); await proceed.promise;
    }
    return fallback(name, parameters);
  } });
  const first = billing(h, 'checkout');
  await entered.promise;
  try { await errorCode(await billing(h, 'checkout'), 409, 'billing_busy'); }
  finally { proceed.resolve(); }
  await body(await first);
  assert.equal(stripeCalls(h, '/checkout/sessions', 'POST').length, 1);
  assert.equal(rpcCalls(h, 'ad_checkout_lock').filter(c => c.parameters.p_release).length, 1);
  assert.equal(h.state.lease, null);
});

test('retries use the same idempotency key and terminal session selection is deterministic', async () => {
  const h = harness();
  h.state.sessions = [session({ id: 'cs_Older', status: 'expired', created: NOW - 90 }),
    session({ id: 'cs_NewA', status: 'expired', created: NOW - 10 }),
    session({ id: 'cs_NewZ', status: 'expired', created: NOW - 10 })];
  await body(await billing(h, 'checkout'));
  h.state.sessions.reverse();
  await body(await billing(h, 'checkout'));
  const created = stripeCalls(h, '/checkout/sessions', 'POST');
  assert.deepEqual(created.map(c => c.idempotency), Array(2).fill(`ad-checkout-${AD}-${PRICE}-cs_NewZ`));
  assert.deepEqual(created[0].parameters, created[1].parameters);
});

test('the matching incomplete subscription resumes its existing open checkout', async () => {
  const h = harness();
  h.state.sessions = [session({ subscription: SUB })];
  h.state.subscriptions = [subscription({ status: 'incomplete' })];
  Object.assign(h.state.context, { subscription_id: SUB, status: 'incomplete' });
  assert.deepEqual(await body(await billing(h, 'checkout')), { url: h.state.sessions[0].url });
  assert.equal(stripeCalls(h, '/checkout/sessions', 'POST').length, 0);
  assert.deepEqual(stripeCalls(h, '/checkout/sessions/cs_OpenFixture/line_items')[0].parameters, { limit: 100 });
  assert.equal(rpcCalls(h, 'ad_billing_context').length, 2);
});

test('mismatched, multiple, wrong-plan or truncated open checkouts cannot be resumed or replaced', async () => {
  const cases = [
    h => { h.state.sessions[0].metadata.owner_id = OTHER; },
    h => { h.state.sessions[0].metadata.campaign_id = OTHER; },
    h => { h.state.sessions[0].metadata.price_id = 'price_Other'; },
    h => { h.state.sessions[0].mode = 'payment'; },
    h => { h.state.sessions.push(session({ id: 'cs_SecondOpen' })); },
    h => { h.state.lineItems.data[0].quantity = 2; },
    h => { h.state.lineItems.data[0].price = 'price_Other'; },
    h => { h.state.lineItems.has_more = true; }
  ];
  for (const change of cases) {
    const h = harness(); h.state.sessions = [session()]; change(h);
    await errorCode(await billing(h, 'checkout'), 409, 'subscription_exists');
    assert.equal(stripeCalls(h, '/checkout/sessions', 'POST').length, 0);
    assert.equal(h.state.lease, null);
  }
});

test('every other nonterminal provider subscription prevents a second subscription', async () => {
  for (const status of ['active', 'trialing', 'past_due', 'unpaid', 'paused', 'incomplete', 'future_status']) {
    const h = harness(); h.state.subscriptions = [subscription({ status })];
    await errorCode(await billing(h, 'checkout'), 409, 'subscription_exists');
    assert.equal(stripeCalls(h, '/checkout/sessions', 'POST').length, 0, status);
  }
  const h = harness();
  h.state.sessions = [session({ subscription: SUB })];
  h.state.subscriptions = [subscription({ id: 'sub_OtherIncomplete', status: 'incomplete' })];
  await errorCode(await billing(h, 'checkout'), 409, 'subscription_exists');
});

test('nonterminal database state still blocks checkout when provider state is terminal', async () => {
  for (const status of ['active', 'past_due', 'paused', 'incomplete', null]) {
    const h = harness();
    Object.assign(h.state.context, { subscription_id: SUB, status });
    h.state.subscriptions = [subscription({ status: 'canceled' })];
    await errorCode(await billing(h, 'checkout'), 409, 'subscription_exists');
    assert.equal(stripeCalls(h, '/checkout/sessions', 'POST').length, 0);
  }
  for (const status of ['canceled', 'incomplete_expired']) {
    const h = harness(); Object.assign(h.state.context, { subscription_id: SUB, status });
    h.state.subscriptions = [subscription({ status })];
    await body(await billing(h, 'checkout'));
  }
});

test('completed checkout missing from subscription list is looked up directly and blocks until terminal', async () => {
  for (const status of ['active', 'incomplete', 'past_due', 'canceled', 'incomplete_expired']) {
    const h = harness();
    h.state.sessions = [session({ status: 'complete', subscription: { id: SUB } })];
    h.state.latestSubscription.status = status;
    const response = await billing(h, 'checkout');
    if (['canceled', 'incomplete_expired'].includes(status)) await body(response);
    else await errorCode(response, 409, 'subscription_exists');
    assert.equal(stripeCalls(h, `/subscriptions/${SUB}`).length, 1);
  }
  const h = harness(); h.state.sessions = [session({ status: 'complete', subscription: null })];
  await errorCode(await billing(h, 'checkout'), 409, 'subscription_exists');
});

test('paginated subscription and session lists are exhausted before a new checkout', async () => {
  for (const paginatedPath of ['/subscriptions', '/checkout/sessions']) {
    const h = harness({ stripe: async (method, path, parameters, key, fallback) => {
      if (method === 'GET' && path === paginatedPath) {
        if (!parameters.starting_after) return { has_more: true, data: [paginatedPath === '/subscriptions'
          ? subscription({ id: 'sub_FirstPage', status: 'canceled' }) : session({ id: 'cs_FirstPage', status: 'expired' })] };
        assert.equal(parameters.starting_after, paginatedPath === '/subscriptions' ? 'sub_FirstPage' : 'cs_FirstPage');
        return { has_more: false, data: [paginatedPath === '/subscriptions'
          ? subscription() : session({ status: 'complete', subscription: SUB })] };
      }
      return fallback(method, path, parameters, key);
    } });
    await errorCode(await billing(h, 'checkout'), 409, 'subscription_exists');
    assert.equal(stripeCalls(h, paginatedPath, 'GET').length, 2);
    assert.equal(stripeCalls(h, '/checkout/sessions', 'POST').length, 0);
  }
});

test('pagination stops after five pages and rejects malformed or nonadvancing provider lists', async () => {
  for (const kind of ['five_pages', 'no_progress', 'empty_page', 'missing_has_more', 'not_array']) {
    let pages = 0;
    const h = harness({ stripe: async (method, path, parameters, key, fallback) => {
      if (method === 'GET' && path === '/subscriptions') {
        pages++;
        if (kind === 'empty_page') return { data: [], has_more: true };
        if (kind === 'missing_has_more') return { data: [] };
        if (kind === 'not_array') return { data: {}, has_more: false };
        return { data: [subscription({ id: `sub_Page${kind === 'no_progress' ? 'Same' : pages}`, status: 'canceled' })], has_more: true };
      }
      return fallback(method, path, parameters, key);
    } });
    await redacted(await billing(h, 'checkout'));
    assert.equal(pages, kind === 'five_pages' ? 5 : kind === 'no_progress' ? 2 : 1);
    assert.equal(stripeCalls(h, '/checkout/sessions', 'POST').length, 0);
    assert.equal(h.state.lease, null);
  }
});

test('portal remains available when new sales are disabled and fixes customer and return URL', async () => {
  const h = harness({ env: { ADVERTISING_ENABLED: 'false' } });
  assert.deepEqual(await body(await billing(h, 'portal', { customer_id: 'cus_Attacker', return_url: 'https://attacker.test' })),
    { url: 'https://billing.stripe.com/p/session/fixture' });
  assert.deepEqual(stripeCalls(h, '/billing_portal/sessions', 'POST')[0].parameters,
    { customer: CUSTOMER, configuration: PORTAL, return_url: `${SITE}/?advertising=manage#member` });
  assert.equal(stripeCalls(h, '/customers', 'POST').length, 0);
  await errorCode(await billing(h, 'checkout'), 503, 'plan_unavailable');
});

test('portal does not create customers and rejects foreign customer ownership', async () => {
  const h = harness(); h.state.context.customer_id = null;
  await errorCode(await billing(h, 'portal'), 409, 'no_subscription');
  assert.equal(stripeCalls(h, '/customers', 'POST').length, 0);
  h.state.context.customer_id = CUSTOMER; h.state.customer.metadata.owner_id = OTHER;
  await redacted(await billing(h, 'portal'));
  assert.equal(stripeCalls(h, '/billing_portal/sessions', 'POST').length, 0);
});

test('checkout and portal reject unsafe hosted URLs from provider responses', async () => {
  for (const action of ['checkout', 'portal']) {
    for (const url of ['https://attacker.test/pay', 'https://checkout.stripe.com.attacker.test/pay', 'http://checkout.stripe.com/pay']) {
      const h = harness({ stripe: async (method, path, parameters, key, fallback) => {
        if (method === 'POST' && ['/checkout/sessions', '/billing_portal/sessions'].includes(path)) return { livemode: false, url };
        return fallback(method, path, parameters, key);
      } });
      await redacted(await billing(h, action));
    }
  }
});

test('independently signed webhook uses a fresh current snapshot acquired inside the owner lease', async () => {
  const h = harness({ stripe: async (method, path, parameters, key, fallback, state) => {
    if (method === 'GET' && path === `/subscriptions/${SUB}`) {
      if (!parameters) { assert.equal(state.lease, null); return subscription({ status: 'past_due' }); }
      assert.ok(state.lease);
      assert.deepEqual(parameters, { 'expand[0]': 'latest_invoice' });
      const current = subscription({ cancel_at_period_end: true });
      current.latest_invoice.lines.data[0].period.end = END + 50_000;
      return current;
    }
    return fallback(method, path, parameters, key);
  } });
  assert.deepEqual(await body(await h.handlers.webhook(signedWebhook(event({ data: { object: { id: SUB, status: 'canceled' } } })))),
    { received: true, applied: true });
  const [sync] = rpcCalls(h, 'ad_sync_subscription');
  assert.deepEqual(sync.parameters, {
    p_event_id: 'evt_LocalFixture', p_event_created: NOW, p_owner_id: OWNER, p_campaign_id: AD,
    p_subscription_id: SUB, p_customer_id: CUSTOMER, p_price_id: PRICE, p_status: 'active',
    p_current_period_end: new Date(END * 1_000).toISOString(), p_cancel_at_period_end: true,
    p_paid_through: new Date(END * 1_000).toISOString()
  });
  const acquired = h.calls.findIndex(c => c.name === 'ad_checkout_lock' && !c.parameters.p_release);
  const fetched = h.calls.findIndex(c => c.path === `/subscriptions/${SUB}` && c.parameters);
  const synced = h.calls.indexOf(sync);
  const released = h.calls.findIndex(c => c.name === 'ad_checkout_lock' && c.parameters.p_release);
  assert.ok(acquired < fetched && fetched < synced && synced < released);
  assert.equal(h.state.lease, null);
});

test('tampered, stale and wrong-mode webhook requests are rejected before accessing any service', async () => {
  for (const make of [
    () => signedWebhook(event(), { transmittedBody: JSON.stringify(event({ created: NOW - 1 })) }),
    () => signedWebhook(event(), { timestamp: NOW - 301 }),
    () => signedWebhook(event(), { timestamp: NOW + 301 }),
    () => signedWebhook(event({ livemode: true })),
    () => signedWebhook(event(), { signature: `t=${NOW},v1=${'0'.repeat(64)}` })
  ]) {
    const h = harness();
    await body(await h.handlers.webhook(make()), 400);
    assert.deepEqual(h.calls, []);
  }
});

test('Basil invoice and checkout webhooks reconcile their subscription while unrelated events are ignored', async () => {
  for (const payload of [
    event({ type: 'invoice.paid', data: { object: { parent: { type: 'subscription_details', subscription_details: { subscription: { id: SUB } } } } } }),
    event({ type: 'checkout.session.completed', data: { object: { subscription: SUB } } })
  ]) {
    const h = harness();
    assert.equal((await body(await h.handlers.webhook(signedWebhook(payload)))).applied, true);
    assert.equal(stripeCalls(h, `/subscriptions/${SUB}`).length, 2);
  }
  for (const payload of [event({ type: 'charge.succeeded' }), event({ type: 'invoice.paid', data: { object: { subscription: SUB } } })]) {
    const h = harness();
    assert.deepEqual(await body(await h.handlers.webhook(signedWebhook(payload))), { received: true, ignored: true });
    assert.deepEqual(h.calls, []);
  }
});

test('terminal cancellations clear entitlement even with a truncated invoice and disabled new sales', async () => {
  for (const status of ['canceled', 'incomplete_expired']) {
    const h = harness({ env: { ADVERTISING_ENABLED: 'false' } });
    h.state.latestSubscription.status = status;
    h.state.latestSubscription.latest_invoice.lines.has_more = true;
    assert.equal((await body(await h.handlers.webhook(signedWebhook(event({ type: 'customer.subscription.deleted' }))))).applied, true);
    const { parameters } = rpcCalls(h, 'ad_sync_subscription')[0];
    assert.equal(parameters.p_status, status); assert.equal(parameters.p_paid_through, null);
    assert.equal(h.state.lease, null);
  }
});

test('active truncated invoices retry instead of granting or overwriting a payment snapshot', async () => {
  const h = harness(); h.state.latestSubscription.latest_invoice.lines.has_more = true;
  await redacted(await h.handlers.webhook(signedWebhook()), true);
  assert.equal(rpcCalls(h, 'ad_sync_subscription').length, 0);
  assert.equal(h.state.lease, null);
});

test('duplicate webhook reconciliation returns applied false without treating redelivery as an error', async () => {
  const h = harness();
  assert.deepEqual(await body(await h.handlers.webhook(signedWebhook())), { received: true, applied: true });
  assert.deepEqual(await body(await h.handlers.webhook(signedWebhook())), { received: true, applied: false });
  assert.equal(rpcCalls(h, 'ad_sync_subscription').length, 2);
  assert.equal(h.state.syncedEvents.size, 1);
  assert.equal(h.state.lease, null);
});

test('busy webhook lease asks for retry without fetching or applying a stale snapshot', async () => {
  const h = harness(); h.state.lease = 'another-request-lease';
  await redacted(await h.handlers.webhook(signedWebhook()), true);
  assert.equal(stripeCalls(h, `/subscriptions/${SUB}`).length, 1);
  assert.equal(rpcCalls(h, 'ad_sync_subscription').length, 0);
  assert.equal(h.state.lease, 'another-request-lease');
  assert.equal(rpcCalls(h, 'ad_checkout_lock').filter(c => c.parameters.p_release).length, 0);
});

test('webhook refuses changed ownership and foreign customers inside the lease', async () => {
  for (const kind of ['subscription_owner', 'customer_owner', 'customer_purpose']) {
    const h = harness({ stripe: async (method, path, parameters, key, fallback) => {
      const result = await fallback(method, path, parameters, key);
      if (kind === 'subscription_owner' && path === `/subscriptions/${SUB}` && parameters) result.metadata.owner_id = OTHER;
      if (kind === 'customer_owner' && path === `/customers/${CUSTOMER}`) result.metadata.owner_id = OTHER;
      if (kind === 'customer_purpose' && path === `/customers/${CUSTOMER}`) result.metadata.purpose = 'other_product';
      return result;
    } });
    await redacted(await h.handlers.webhook(signedWebhook()), true);
    assert.equal(rpcCalls(h, 'ad_sync_subscription').length, 0);
    assert.equal(h.state.lease, null);
  }
});

test('provider, Auth and database failures remain redacted and billing leases are released', async () => {
  const diagnostic = 'private provider fixture: token=NEVER_RETURN_THIS customer email@example.test';
  for (const kind of ['provider', 'database', 'auth']) {
    const h = harness({
      getUser: kind === 'auth' ? () => { throw new Error(diagnostic); } : undefined,
      stripe: async (method, path, parameters, key, fallback) => {
        if (kind === 'provider' && path === '/subscriptions') throw new Error(diagnostic);
        return fallback(method, path, parameters, key);
      },
      rpc: async (name, parameters, fallback) => {
        if (kind === 'database' && name === 'ad_billing_context') throw new Error(diagnostic);
        return fallback(name, parameters);
      }
    });
    await redacted(await billing(h, 'checkout'));
    assert.equal(h.state.lease, null);
  }
  for (const kind of ['provider', 'database']) {
    const h = harness({
      stripe: async (method, path, parameters, key, fallback) => {
        if (kind === 'provider' && path === `/subscriptions/${SUB}` && parameters) throw new Error(diagnostic);
        return fallback(method, path, parameters, key);
      },
      rpc: async (name, parameters, fallback) => {
        if (kind === 'database' && name === 'ad_sync_subscription') throw new Error(diagnostic);
        return fallback(name, parameters);
      }
    });
    await redacted(await h.handlers.webhook(signedWebhook()), true);
    assert.equal(h.state.lease, null);
  }
});

test('serve returns only public creative fields and a token independently verifiable with HMAC', async () => {
  const h = harness();
  Object.assign(h.state.candidates[0], { owner_id: OWNER, customer_id: CUSTOMER, private_notes: 'fixture private note' });
  const served = await body(await events(h, 'serve', {}, { authorization: null }));
  assert.deepEqual(served.ad, { id: AD, business_name: 'Fixture Coins', headline: 'Collect remarkable coins', body: 'Explore our monthly collection.' });
  const [encoded, signature] = served.impressionToken.split('.');
  assert.equal(signature, createHmac('sha256', EVENT_SECRET).update(encoded).digest('base64url'));
  assert.deepEqual(JSON.parse(Buffer.from(encoded, 'base64url').toString()), {
    v: 1, ad: AD, nonce: NONCE, iat: NOW, exp: NOW + 600, url: h.state.candidates[0].destination_url
  });
  const click = new URL(served.clickUrl);
  assert.equal(click.origin, SUPABASE);
  assert.equal(click.pathname, '/functions/v1/advertising-events');
  assert.equal(click.searchParams.get('action'), 'click');
  assert.equal(click.searchParams.get('token'), served.impressionToken);
  assert.equal(h.calls.some(c => c.kind === 'auth' || c.kind === 'stripe'), false);
});

test('serve to one-second impression and click forwards the same signed nonce and campaign', async () => {
  const h = harness(); const served = await body(await events(h, 'serve'));
  assert.deepEqual(await body(await events(h, 'impression', { token: served.impressionToken })), { recorded: false });
  assert.equal(rpcCalls(h, 'ad_record_event').length, 0);
  h.state.clock += 1_000;
  assert.deepEqual(await body(await events(h, 'impression', { token: served.impressionToken, campaign_id: OTHER, nonce: 'forged' })), { recorded: true });
  assert.deepEqual(await body(await events(h, 'impression', { token: served.impressionToken })), { recorded: false });
  const clicked = await h.handlers.events(new Request(served.clickUrl));
  assert.equal(clicked.status, 303);
  assert.equal(clicked.headers.get('Location'), h.state.candidates[0].destination_url);
  assert.equal(clicked.headers.get('Cache-Control'), 'no-store');
  assert.equal(clicked.headers.get('Referrer-Policy'), 'no-referrer');
  assert.deepEqual(rpcCalls(h, 'ad_record_event').map(c => c.parameters), [
    { p_campaign_id: AD, p_nonce: NONCE, p_kind: 'impression' },
    { p_campaign_id: AD, p_nonce: NONCE, p_kind: 'impression' },
    { p_campaign_id: AD, p_nonce: NONCE, p_kind: 'click' }
  ]);
  assert.equal((await h.handlers.events(new Request(served.clickUrl))).status, 303);
  assert.equal(h.state.recordedEvents.size, 2);
});

test('tampered and expired ad tokens never record events or redirect', async () => {
  const valid = independentToken();
  const [encoded, signature] = valid.split('.');
  const altered = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(encoded, 'base64url').toString()), url: 'https://attacker.test' })).toString('base64url');
  for (const [token, clock] of [[`${altered}.${signature}`, NOW + 2], [valid, NOW + 600], ['invalid.token', NOW + 2]]) {
    const h = harness(); h.state.clock = clock * 1_000;
    await errorCode(await events(h, 'impression', { token }), 400, 'invalid_ad_token');
    const response = await h.handlers.events(clickRequest(token));
    await errorCode(response, 400, 'invalid_ad_token');
    assert.equal(response.headers.get('Location'), null);
    assert.equal(rpcCalls(h, 'ad_record_event').length, 0);
  }
});

test('disabled tracking stops serving and counting but existing valid clicks still reach the signed destination', async () => {
  const h = harness({ env: { ADVERTISING_ENABLED: 'false' } });
  assert.deepEqual(await body(await events(h, 'serve')), { ad: null });
  assert.deepEqual(await body(await events(h, 'impression', { token: 'not-needed-while-disabled' })), { recorded: false });
  const response = await h.handlers.events(clickRequest(independentToken()));
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('Location'), 'https://advertiser.example.test/coins?campaign=monthly');
  await errorCode(await h.handlers.events(clickRequest('invalid.token')), 400, 'invalid_ad_token');
  assert.deepEqual(h.calls, []);
});

test('serve filters malformed creatives and rejects an oversized candidate result', async () => {
  for (const patch of [{ id: 'invalid' }, { destination_url: 'javascript:alert(1)' },
    { business_name: ' ' }, { headline: 'x'.repeat(101) }, { body: 'x'.repeat(241) }]) {
    const h = harness(); Object.assign(h.state.candidates[0], patch);
    assert.deepEqual(await body(await events(h, 'serve')), { ad: null });
  }
  const h = harness(); h.state.candidates = Array.from({ length: 21 }, () => copy(h.state.candidates[0]));
  await redacted(await events(h, 'serve'));
});

test('tracking database failures are retryable and never leak provider diagnostics', async () => {
  const h = harness({ rpc: async () => { throw new Error('private fixture database message'); } });
  await redacted(await events(h, 'serve'));
  h.state.clock += 1_000;
  await redacted(await events(h, 'impression', { token: independentToken() }));
  const response = await h.handlers.events(clickRequest(independentToken()));
  await redacted(response);
  assert.equal(response.headers.get('Location'), null);
});

const tierFixtures = [
  ['bronze', 'price_BronzeFixture', 1999],
  ['silver', 'price_SilverFixture', 4999],
  ['gold', 'price_GoldFixture', 9999]
];
const tierEnv = Object.fromEntries(tierFixtures.map(([tier, price]) =>
  ['STRIPE_ADVERTISING_' + tier.toUpperCase() + '_PRICE_ID', price]));
function tierHarness(extraEnv = {}, priceOverride = {}) {
  return harness({ env: { ...tierEnv, ...extraEnv },
    stripe(method, path, params, idempotency, fallback, state) {
      const price = tierFixtures.find(([, id]) => path === '/prices/' + id);
      if (method === 'GET' && price) return { ...state.price, id: price[1], unit_amount: price[2], ...priceOverride };
      return fallback(method, path, params, idempotency);
    } });
}

test('sandbox lists all tiers and Checkout binds only the server-selected exact Price', async () => {
  const plans = (await body(await billing(tierHarness(), 'plan'))).plans;
  assert.deepEqual(plans.map(p => [p.tier, p.amount]), tierFixtures.map(([tier, , amount]) => [tier, amount]));
  for (const [tier, price] of tierFixtures) {
    const h = tierHarness();
    await body(await billing(h, 'checkout', { tier, price: 'price_Untrusted' }));
    const [call] = stripeCalls(h, '/checkout/sessions', 'POST');
    assert.equal(call.parameters['line_items[0][price]'], price);
    assert.equal(call.parameters['subscription_data[metadata][price_id]'], price);
    assert.equal(call.parameters['subscription_data[metadata][tier]'], tier);
    assert.ok(call.idempotency.includes(price));
  }
  const h = tierHarness();
  await errorCode(await billing(h, 'checkout', { tier: 'price_Untrusted' }), 400, 'unknown_tier');
  assert.equal(stripeCalls(h, '/checkout/sessions', 'POST').length, 0);
});

test('tier checkout rejects wrong pricing, partial or duplicate catalogs, and live keys', async () => {
  await errorCode(await billing(tierHarness({}, { unit_amount: 100 }), 'checkout', { tier: 'gold' }), 503, 'plan_unavailable');
  for (const env of [
    { STRIPE_ADVERTISING_SILVER_PRICE_ID: '' },
    { STRIPE_ADVERTISING_SILVER_PRICE_ID: tierFixtures[0][1] },
    { STRIPE_SECRET_KEY: 'sk_live_SyntheticFixture' }
  ]) {
    const h = tierHarness(env);
    assert.equal((await body(await billing(h, 'plan'))).enabled, false);
    await errorCode(await billing(h, 'checkout', { tier: 'gold' }), 503, 'plan_unavailable');
    assert.equal(stripeCalls(h, '/checkout/sessions', 'POST').length, 0);
  }
});

test('tier Checkout resumes only the same campaign, tier and exact line item', async () => {
  const [tier, price] = tierFixtures[1];
  const h = tierHarness();
  h.state.sessions = [session({ metadata: { owner_id: OWNER, campaign_id: AD, price_id: price, tier } })];
  h.state.lineItems = { data: [{ price, quantity: 1 }], has_more: false };
  await errorCode(await billing(h, 'checkout', { tier: 'gold' }), 409, 'subscription_exists');
  assert.equal((await body(await billing(h, 'checkout', { tier }))).url, h.state.sessions[0].url);
  h.state.lineItems.data[0].price = tierFixtures[2][1];
  await errorCode(await billing(h, 'checkout', { tier }), 409, 'subscription_exists');
  assert.equal(stripeCalls(h, '/checkout/sessions', 'POST').length, 0);
});

test('tier-aware renewal grants paid time only for matching metadata and priced invoice, even when sales are off', async () => {
  for (const [tier, price] of tierFixtures) {
    for (const matches of [true, false]) {
      const h = tierHarness({ ADVERTISING_ENABLED: 'false' });
      const sub = subscription();
      sub.metadata = { owner_id: OWNER, campaign_id: AD, price_id: price, tier: matches ? tier : 'other' };
      sub.items.data[0].price = price;
      sub.latest_invoice.lines.data[0].pricing.price_details.price = price;
      h.state.latestSubscription = sub;
      const invoiceEvent = event({ type: 'invoice.paid', data: { object: sub.latest_invoice } });
      assert.equal((await body(await h.handlers.webhook(signedWebhook(invoiceEvent)))).applied, true);
      const [sync] = rpcCalls(h, 'ad_sync_subscription_tier');
      assert.equal(sync.parameters.p_tier, matches ? tier : null);
      assert.equal(sync.parameters.p_price_id, price);
      assert.equal(sync.parameters.p_status, matches ? 'active' : 'paused');
      assert.equal(sync.parameters.p_paid_through, matches ? new Date(END * 1000).toISOString() : null);
      assert.equal((await body(await h.handlers.webhook(signedWebhook(invoiceEvent)))).applied, false);
      await body(await billing(h, 'portal'));
    }
  }
});

test('mixed home inventory gives Silver increased rotation and Gold the highest priority', () => {
  const ads = ['bronze','silver','gold'].map(tier => ({ tier }));
  const sequence = Array.from({ length: 6 }, (_, i) => selectHomepageSponsor(ads, (i + 0.5) / 6).tier);
  assert.deepEqual(sequence, ['bronze','silver','silver','gold','gold','gold']);
  assert.equal(selectHomepageSponsor(ads.slice(0, 1), 0.9).tier, 'bronze');
});

test('the server gives paid sponsors distinct recognition without exposing their billing data', async () => {
  for (const [tier, recognition] of [['bronze', undefined], ['silver','featured'], ['gold','premium']]) {
    const h = tierHarness();
    h.state.candidates = [{ id: AD, tier, business_name: 'Fixture', headline: 'Coins', body: 'Ad',
      destination_url: 'https://example.test/', billing_data: 'private' }];
    const { ad } = await body(await events(h, 'serve'));
    assert.equal(ad.recognition, recognition);
    assert.ok(!('tier' in ad));
    assert.ok(!('billing_data' in ad));
  }
});
