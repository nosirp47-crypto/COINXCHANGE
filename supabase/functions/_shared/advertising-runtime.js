import { advertisingConfig, STRIPE_VERSION } from './advertising-core.js';

const HANDLER_BUDGET_MS = 45_000;
const CALL_BUDGET_MS = 10_000;
const RESPONSE_LIMIT_BYTES = 1_048_576;
const SERVICE_RPCS = new Set([
  'ad_billing_context', 'ad_set_customer', 'ad_checkout_lock',
  'ad_sync_subscription', 'ad_public_candidates', 'ad_record_event'
]);

function providerError() {
  // Neither provider bodies nor fetch exceptions are safe to expose: they can
  // contain credentials, customer information, or request URLs.
  return new Error('Advertising provider request failed.');
}

function credential(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 16_000 &&
    !/[\s\u0000-\u001f\u007f]/.test(value);
}

function formParams(params) {
  if (!params || Array.isArray(params) || typeof params !== 'object' ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(params))) throw providerError();
  const form = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    // Explicit flat bracket keys retain Stripe's field names without allowing
    // nested objects to turn silently into "[object Object]".
    if (!/^[a-zA-Z0-9_]+(?:\[[a-zA-Z0-9_]*\])*$/.test(key) || key.length > 255 ||
        !['string', 'number', 'boolean'].includes(typeof value) ||
        (typeof value === 'number' && !Number.isFinite(value))) throw providerError();
    form.append(key, String(value));
  }
  return form;
}

export function createAdvertisingServices(env, {
  deadline,
  now = () => Date.now(),
  fetchImpl = fetch
} = {}) {
  const config = advertisingConfig(env);
  const startedAt = now();
  const deadlineAt = deadline === undefined
    ? startedAt + HANDLER_BUDGET_MS
    : Math.min(deadline, startedAt + HANDLER_BUDGET_MS);
  const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY;
  const authKey = env.SUPABASE_ANON_KEY || serviceKey;

  async function requestJson(url, init, unauthorizedIsNull = false) {
    const remaining = deadlineAt - now();
    if (!Number.isFinite(startedAt) || !Number.isFinite(deadlineAt) ||
        !Number.isFinite(remaining) || remaining <= 0) throw providerError();
    const controller = new AbortController();
    let reader = null;
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        // Abort also covers a response body that stalls after its headers. The
        // explicit race bounds adapters/mocks that do not honor AbortSignal.
        if (reader) reader.cancel().catch(() => {});
        reject(providerError());
      }, Math.min(CALL_BUDGET_MS, remaining));
    });
    const operation = (async () => {
      const response = await fetchImpl(url, { ...init, redirect: 'error', signal: controller.signal });
      if (now() >= deadlineAt) {
        if (response.body) await response.body.cancel();
        throw providerError();
      }
      if (unauthorizedIsNull && [401, 403].includes(response.status)) {
        if (response.body) await response.body.cancel();
        return null;
      }
      if (!response.ok) {
        if (response.body) await response.body.cancel();
        throw providerError();
      }
      if (response.status === 204) return null;
      const declaredLength = Number(response.headers.get('content-length') || 0);
      if (!Number.isFinite(declaredLength) || declaredLength > RESPONSE_LIMIT_BYTES || !response.body) {
        if (response.body) await response.body.cancel();
        throw providerError();
      }
      reader = response.body.getReader();
      const chunks = [];
      let size = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > RESPONSE_LIMIT_BYTES) {
            await reader.cancel();
            throw providerError();
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
        reader = null;
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      if (now() >= deadlineAt) throw providerError();
      return body;
    })();
    try {
      return await Promise.race([operation, timeout]);
    } catch {
      controller.abort();
      throw providerError();
    } finally {
      clearTimeout(timer);
    }
  }

  return Object.freeze({
    async getUser(token) {
      if (!config.supabaseOrigin || !credential(authKey) || !credential(token)) throw providerError();
      return requestJson(`${config.supabaseOrigin}/auth/v1/user`, {
        method: 'GET',
        headers: { apikey: authKey, Authorization: `Bearer ${token}`, Accept: 'application/json' }
      }, true);
    },

    async rpc(name, args = {}) {
      if (!config.supabaseOrigin || !credential(serviceKey) || !SERVICE_RPCS.has(name) ||
          !args || typeof args !== 'object' || Array.isArray(args)) throw providerError();
      let body;
      try { body = JSON.stringify(args); } catch { throw providerError(); }
      return requestJson(`${config.supabaseOrigin}/rest/v1/rpc/${name}`, {
        method: 'POST',
        headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}`,
          'Content-Type': 'application/json', Accept: 'application/json' },
        body
      });
    },

    async stripe(method, path, params = {}, idempotencyKey = null) {
      if (!config.stripeKey || !['GET', 'POST'].includes(method) || typeof path !== 'string' ||
          path.length > 1024 || !/^\/[a-z][a-z0-9_]*(?:\/[A-Za-z0-9_-]+)*$/.test(path) ||
          (idempotencyKey !== null && (typeof idempotencyKey !== 'string' ||
            !/^[\x21-\x7e]{1,255}$/.test(idempotencyKey)))) throw providerError();
      const form = formParams(params);
      const url = new URL(`https://api.stripe.com/v1${path}`);
      const headers = { Authorization: `Bearer ${config.stripeKey}`,
        'Stripe-Version': STRIPE_VERSION, Accept: 'application/json' };
      if (idempotencyKey !== null) headers['Idempotency-Key'] = idempotencyKey;
      const init = { method, headers };
      if (method === 'GET') url.search = form.toString();
      else {
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
        init.body = form.toString();
      }
      return requestJson(url.href, init);
    }
  });
}
