import assert from 'node:assert/strict';
import test from 'node:test';
import { createAdvertisingServices } from '../supabase/functions/_shared/advertising-runtime.js';
import { STRIPE_VERSION } from '../supabase/functions/_shared/advertising-core.js';

// Local fixtures and injected transports only. No live credentials or network
// requests are used, including for the timeout and stalled-body cases.
const ENV = Object.freeze({
  SUPABASE_URL: 'https://fixture.supabase.co',
  SUPABASE_ANON_KEY: 'local-test-only-anon-key',
  SUPABASE_SERVICE_ROLE_KEY: 'local-test-only-service-role-key',
  STRIPE_SECRET_KEY: 'sk_test_LocalRuntimeFixtureOnly',
});
const USER_TOKEN = 'local-test-only-user-token';
const OWNER = '10000000-0000-4000-8000-000000000001';
const ERROR_MESSAGE = 'Advertising provider request failed.';

function json(value, init = {}) {
  return new Response(JSON.stringify(value), {
    ...init, headers: { 'content-type': 'application/json', ...init.headers },
  });
}

function services(fetchImpl, options = {}, env = ENV) {
  return createAdvertisingServices(env, { now: () => 0, ...options, fetchImpl });
}

function sanitizedError(error) {
  assert.equal(error.constructor, Error);
  assert.equal(error.message, ERROR_MESSAGE);
  assert.equal(error.cause, undefined);
  assert.deepEqual(Object.keys(error), []);
  return true;
}

test('Auth uses the configured origin, user bearer, API key, and a bounded nonredirecting request', async () => {
  const calls = [];
  const transport = services(async (url, init) => {
    calls.push({ url, init });
    return json({ id: OWNER, email_confirmed_at: '2026-01-01T00:00:00Z' });
  });
  assert.equal((await transport.getUser(USER_TOKEN)).id, OWNER);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://fixture.supabase.co/auth/v1/user');
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.headers.apikey, ENV.SUPABASE_ANON_KEY);
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${USER_TOKEN}`);
  assert.equal(calls[0].init.headers.Accept, 'application/json');
  assert.equal(calls[0].init.redirect, 'error');
  assert.ok(calls[0].init.signal instanceof AbortSignal);
  assert.equal(calls[0].init.signal.aborted, false);
  assert.equal(Object.isFrozen(transport), true);
});

test('Auth falls back to the service API key and treats only 401 and 403 as an absent user', async () => {
  let observed;
  const fallback = services(async (_url, init) => {
    observed = init.headers;
    return json({ id: OWNER });
  }, {}, { ...ENV, SUPABASE_ANON_KEY: undefined });
  assert.equal((await fallback.getUser(USER_TOKEN)).id, OWNER);
  assert.equal(observed.apikey, ENV.SUPABASE_SERVICE_ROLE_KEY);
  assert.equal(observed.Authorization, `Bearer ${USER_TOKEN}`);
  for (const status of [401, 403]) {
    assert.equal(await services(async () => json({ provider: 'private auth details' }, { status }))
      .getUser(USER_TOKEN), null);
  }
  await assert.rejects(services(async () => json({ provider: 'private auth details' }, { status: 500 }))
    .getUser(USER_TOKEN), sanitizedError);
});

test('service RPCs use fixed endpoints, service credentials, and JSON arguments', async () => {
  const allowed = ['ad_billing_context', 'ad_set_customer', 'ad_checkout_lock',
    'ad_sync_subscription', 'ad_public_candidates', 'ad_record_event'];
  const calls = [];
  const transport = services(async (url, init) => {
    calls.push({ url, init });
    return json(false);
  });
  for (const name of allowed) {
    assert.equal(await transport.rpc(name, { p_owner_id: OWNER, p_release: false }), false);
    const { url, init } = calls.at(-1);
    assert.equal(url, `https://fixture.supabase.co/rest/v1/rpc/${name}`);
    assert.equal(init.method, 'POST');
    assert.equal(init.headers.apikey, ENV.SUPABASE_SERVICE_ROLE_KEY);
    assert.equal(init.headers.Authorization, `Bearer ${ENV.SUPABASE_SERVICE_ROLE_KEY}`);
    assert.equal(init.headers['Content-Type'], 'application/json');
    assert.deepEqual(JSON.parse(init.body), { p_owner_id: OWNER, p_release: false });
  }
  assert.equal(calls.length, allowed.length);
  assert.equal(await services(async () => new Response(null, { status: 204 }))
    .rpc('ad_set_customer', {}), null);
});

test('Stripe GET appends /v1 once and encodes pagination and expansion query fields', async () => {
  let observed;
  const transport = services(async (url, init) => {
    observed = { url, init };
    return json({ object: 'list', data: [], has_more: false });
  });
  assert.equal((await transport.stripe('GET', '/subscriptions', {
    customer: 'cus_LocalFixture', status: 'all', limit: 100,
    starting_after: 'sub_LocalFixture', 'expand[0]': 'data.latest_invoice',
  })).has_more, false);
  const parsed = new URL(observed.url);
  assert.equal(parsed.origin, 'https://api.stripe.com');
  assert.equal(parsed.pathname, '/v1/subscriptions');
  assert.deepEqual(Object.fromEntries(parsed.searchParams), {
    customer: 'cus_LocalFixture', status: 'all', limit: '100',
    starting_after: 'sub_LocalFixture', 'expand[0]': 'data.latest_invoice',
  });
  assert.equal(observed.init.headers.Authorization, `Bearer ${ENV.STRIPE_SECRET_KEY}`);
  assert.equal(observed.init.headers['Stripe-Version'], STRIPE_VERSION);
  assert.equal(observed.init.headers['Stripe-Version'], '2025-03-31.basil');
  assert.equal(observed.init.body, undefined);
  assert.equal(observed.init.headers['Idempotency-Key'], undefined);
});

test('Stripe POST preserves bracket keys, scalar values, and an idempotency key', async () => {
  let observed;
  const transport = services(async (url, init) => {
    observed = { url, init };
    return json({ id: 'cs_LocalFixture' });
  });
  assert.equal((await transport.stripe('POST', '/checkout/sessions', {
    mode: 'subscription', customer: 'cus_LocalFixture',
    'line_items[0][price]': 'price_LocalFixture', 'line_items[0][quantity]': 1,
    'metadata[owner_id]': OWNER, 'subscription_data[metadata][campaign_id]': 'ad_fixture',
    allow_promotion_codes: false, success_url: 'https://site.example.test/ads?state=success&tab=billing',
  }, 'checkout-fixture-1')).id, 'cs_LocalFixture');
  assert.equal(observed.url, 'https://api.stripe.com/v1/checkout/sessions');
  assert.equal(observed.init.method, 'POST');
  assert.equal(observed.init.headers['Content-Type'], 'application/x-www-form-urlencoded');
  assert.equal(observed.init.headers['Idempotency-Key'], 'checkout-fixture-1');
  assert.equal(typeof observed.init.body, 'string');
  assert.deepEqual(Object.fromEntries(new URLSearchParams(observed.init.body)), {
    mode: 'subscription', customer: 'cus_LocalFixture',
    'line_items[0][price]': 'price_LocalFixture', 'line_items[0][quantity]': '1',
    'metadata[owner_id]': OWNER, 'subscription_data[metadata][campaign_id]': 'ad_fixture',
    allow_promotion_codes: 'false', success_url: 'https://site.example.test/ads?state=success&tab=billing',
  });
});

test('unsafe paths, methods, form values, and idempotency headers fail before any request', async () => {
  let calls = 0;
  const transport = services(async () => { calls += 1; return json({}); });
  for (const path of ['https://evil.example.test/collect', '//evil.example.test/collect',
    '/prices/../customers', '/prices/%2e%2e/customers', '/prices/price_a?expand[]=secret',
    '/prices/price_a#fragment', '/prices\\customers', '/prices//price_a', '/prices/price_a/',
    `/prices/${'a'.repeat(1024)}`]) {
    await assert.rejects(transport.stripe('GET', path), sanitizedError);
  }
  for (const method of ['DELETE', 'PUT', 'PATCH', 'get', null]) {
    await assert.rejects(transport.stripe(method, '/prices/price_fixture'), sanitizedError);
  }
  for (const params of [null, [], 'customer=cus_fixture', { customer: undefined }, { customer: null },
    { metadata: { owner_id: OWNER } }, { expand: ['latest_invoice'] }, { limit: Infinity },
    { limit: NaN }, { 'bad\nkey': 'fixture' }, { 'foo[bar': 'fixture' }]) {
    await assert.rejects(transport.stripe('POST', '/checkout/sessions', params), sanitizedError);
  }
  for (const key of ['', 'contains a space', 'has\nnewline', 'x'.repeat(256), 7]) {
    await assert.rejects(transport.stripe('POST', '/checkout/sessions', {}, key), sanitizedError);
  }
  assert.equal(calls, 0);
});

test('RPC names and credentials cannot redirect or inject request headers', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls += 1; return json({}); };
  const transport = services(fetchImpl);
  for (const name of ['save_ad_campaign', '../ad_billing_context', 'ad_billing_context?other=1',
    'https://evil.example.test/rpc', 'ad_billing_context/extra', null]) {
    await assert.rejects(transport.rpc(name), sanitizedError);
  }
  for (const args of [null, [], 'args', 1]) {
    await assert.rejects(transport.rpc('ad_billing_context', args), sanitizedError);
  }
  const circular = {}; circular.value = circular;
  await assert.rejects(transport.rpc('ad_billing_context', circular), sanitizedError);
  for (const token of ['', 'has space', 'has\nnewline', '\u0000', 'x'.repeat(16001), null]) {
    await assert.rejects(transport.getUser(token), sanitizedError);
  }
  for (const key of ['', 'header\ninjection']) {
    await assert.rejects(services(fetchImpl, {}, { ...ENV, SUPABASE_SERVICE_ROLE_KEY: key })
      .rpc('ad_billing_context'), sanitizedError);
    await assert.rejects(services(fetchImpl, {}, { ...ENV, SUPABASE_ANON_KEY: key,
      SUPABASE_SERVICE_ROLE_KEY: key }).getUser(USER_TOKEN), sanitizedError);
  }
  await assert.rejects(services(fetchImpl, {}, { ...ENV, SUPABASE_URL: 'http://fixture.supabase.co' })
    .getUser(USER_TOKEN), sanitizedError);
  await assert.rejects(services(fetchImpl, {}, { ...ENV, STRIPE_SECRET_KEY: 'invalid\nkey' })
    .stripe('GET', '/prices/price_fixture'), sanitizedError);
  assert.equal(calls, 0);
});

test('provider and fetch failures never expose payloads, exception details, or causes', async () => {
  const privateText = 'secret=local-private-fixture customer=cus_PrivateFixture';
  for (const status of [400, 401, 403, 429, 500]) {
    await assert.rejects(services(async () => json({ error: { message: privateText } }, { status }))
      .stripe('POST', '/checkout/sessions'), sanitizedError);
  }
  await assert.rejects(services(async () => { throw new Error(privateText, { cause: privateText }); })
    .rpc('ad_public_candidates'), sanitizedError);
  await assert.rejects(services(async () => new Response(privateText, { status: 200 }))
    .rpc('ad_public_candidates'), sanitizedError);
  await assert.rejects(services(async () => new Response(new Uint8Array([0xc3, 0x28])))
    .rpc('ad_public_candidates'), sanitizedError);
});

test('provider response bodies are bounded using both Content-Length and received bytes', async () => {
  await assert.rejects(services(async () => json({}, { headers: { 'content-length': '1048577' } }))
    .rpc('ad_public_candidates'), sanitizedError);
  await assert.rejects(services(async () => json({}, { headers: { 'content-length': 'not-a-length' } }))
    .rpc('ad_public_candidates'), sanitizedError);
  await assert.rejects(services(async () => new Response(`"${'x'.repeat(1048577)}"`))
    .rpc('ad_public_candidates'), sanitizedError);
  let canceled = false;
  await assert.rejects(services(async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(1048577)); },
    cancel() { canceled = true; },
  }))).rpc('ad_public_candidates'), sanitizedError);
  assert.equal(canceled, true);
});

test('all provider methods share an absolute deadline that does not renew per call', async () => {
  let clock = 0;
  let calls = 0;
  const transport = services(async () => { calls += 1; return json({ id: OWNER }); }, {
    now: () => clock, deadline: 30,
  });
  assert.equal((await transport.getUser(USER_TOKEN)).id, OWNER);
  clock = 29;
  assert.equal((await transport.rpc('ad_billing_context')).id, OWNER);
  clock = 30;
  await assert.rejects(transport.stripe('GET', '/prices/price_fixture'), sanitizedError);
  assert.equal(calls, 2);
});

test('the handler deadline is capped at 45 seconds even if a larger budget is supplied', async () => {
  for (const deadline of [undefined, 90_000]) {
    let clock = 0;
    let calls = 0;
    const transport = services(async () => { calls += 1; return json({}); }, {
      now: () => clock, deadline,
    });
    clock = 44_999;
    await transport.rpc('ad_public_candidates');
    clock = 45_000;
    await assert.rejects(transport.rpc('ad_public_candidates'), sanitizedError);
    assert.equal(calls, 1);
  }
  for (const deadline of [NaN, 0, -1]) {
    let calls = 0;
    await assert.rejects(services(async () => { calls += 1; return json({}); }, { deadline })
      .rpc('ad_public_candidates'), sanitizedError);
    assert.equal(calls, 0);
  }
});

test('a response arriving after the deadline is rejected even for 204 or unauthenticated results', async () => {
  for (const status of [200, 204, 401, 403]) {
    let clock = 0;
    const transport = services(async () => {
      clock = 20;
      return status === 204 ? new Response(null, { status }) : json({}, { status });
    }, { deadline: 20, now: () => clock });
    await assert.rejects(transport.getUser(USER_TOKEN), sanitizedError);
  }
});

test('the shared deadline also covers JSON body consumption after headers arrive', async () => {
  let clock = 0;
  let headersRead = false;
  let releaseBody;
  const headersArrived = new Promise(resolve => { releaseBody = resolve; });
  const transport = services(async () => ({
    ok: true, status: 200,
    headers: { get() { headersRead = true; releaseBody(); return null; } },
    body: new ReadableStream({
      async pull(controller) {
        // The runtime has already checked its header-arrival deadline before
        // it reads Content-Length. Delay this body until that point.
        await headersArrived;
        clock = 20;
        controller.enqueue(new TextEncoder().encode('{"ok":true}'));
        controller.close();
      },
    }),
  }), { deadline: 20, now: () => clock });
  await assert.rejects(transport.rpc('ad_public_candidates'), sanitizedError);
  assert.equal(headersRead, true);
});

test('fetch and stalled response bodies time out, abort, and respect the smaller remaining budget', async () => {
  // Accelerate real timers while asserting the requested timeout durations.
  // Tests in this file run serially; the global timer is restored in finally.
  const realSetTimeout = globalThis.setTimeout;
  const durations = [];
  globalThis.setTimeout = (callback, delay, ...args) => {
    durations.push(delay);
    return realSetTimeout(callback, 5, ...args);
  };
  try {
    let signal;
    await assert.rejects(services(async (_url, init) => {
      signal = init.signal;
      return new Promise(() => {}); // Deliberately ignores AbortSignal.
    }).rpc('ad_public_candidates'), sanitizedError);
    assert.equal(durations.at(-1), 10_000);
    assert.equal(signal.aborted, true);

    await assert.rejects(services(async (_url, init) => {
      signal = init.signal;
      return new Promise(() => {});
    }, { deadline: 7 }).rpc('ad_public_candidates'), sanitizedError);
    assert.equal(durations.at(-1), 7);
    assert.equal(signal.aborted, true);

    let canceled = false;
    await assert.rejects(services(async (_url, init) => {
      signal = init.signal;
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode('{"never":')); },
        cancel() { canceled = true; },
      }));
    }).rpc('ad_public_candidates'), sanitizedError);
    assert.equal(durations.at(-1), 10_000);
    assert.equal(signal.aborted, true);
    assert.equal(canceled, true);
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});
