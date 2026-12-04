// Shared by the Edge Functions and local tests. No browser credentials or payment data live here.
export const STRIPE_VERSION = '2025-03-31.basil';
const STAGING_SITE_ORIGIN = 'https://coinxchange-staging.pages.dev';
const STAGING_SUPABASE_ORIGIN = 'https://uyccxknjcugtvgoiukoh.supabase.co';
const TIER_TEST_NOTICE = 'Stripe test subscription. ';
const TIERS = Object.freeze([
  { tier: 'bronze', name: 'Bronze', amount: 1999, benefits: TIER_TEST_NOTICE + 'Standard homepage rotation and basic reporting.' },
  { tier: 'silver', name: 'Silver', amount: 4999, benefits: TIER_TEST_NOTICE + 'Increased homepage rotation, Featured sponsor label, and daily reporting.' },
  { tier: 'gold', name: 'Gold', amount: 9999, benefits: TIER_TEST_NOTICE + 'Highest homepage rotation priority, Premium sponsor label, and daily reporting.' }
].map(Object.freeze));
const validPriceId = value => typeof value === 'string' && /^price_[A-Za-z0-9]+$/.test(value);
export const TOKEN_LIFETIME_SECONDS = 600;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const encoder = new TextEncoder();

export class AdError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function safeHttpsUrl(value) {
  if (typeof value !== 'string' || value.length > 2048 || /[\u0000-\u0020\u007f]/.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) return null;
    return url.href;
  } catch { return null; }
}

function origin(value) {
  const valid = safeHttpsUrl(value);
  if (!valid) return null;
  const url = new URL(valid);
  return url.pathname === '/' && !url.search && !url.hash ? url.origin : null;
}

export function advertisingConfig(env) {
  const siteOrigin = origin(env.ADVERTISING_SITE_URL || '');
  const supabaseOrigin = origin(env.SUPABASE_URL || '');
  const staging = supabaseOrigin === STAGING_SUPABASE_ORIGIN || siteOrigin === STAGING_SITE_ORIGIN;
  const allowedOrigins = new Set((env.ADVERTISING_ALLOWED_ORIGINS || '').split(',')
    .map(value => origin(value.trim())).filter(Boolean));
  if (staging) allowedOrigins.clear();
  if (siteOrigin && (!staging || siteOrigin === STAGING_SITE_ORIGIN)) allowedOrigins.add(siteOrigin);
  const legacyPriceId = validPriceId(env.STRIPE_ADVERTISING_PRICE_ID) ? env.STRIPE_ADVERTISING_PRICE_ID : null;
  const configured = TIERS.map(tier => ({ ...tier, priceId: env[`STRIPE_ADVERTISING_${tier.tier.toUpperCase()}_PRICE_ID`] }));
  const tierMode = configured.some(tier => tier.priceId != null && tier.priceId !== '');
  const completeCatalog = configured.every(tier => validPriceId(tier.priceId)) &&
    new Set(configured.map(tier => tier.priceId)).size === TIERS.length;
  const checkoutPlans = Object.freeze((tierMode ? (completeCatalog ? configured : []) :
    (legacyPriceId ? [{ tier: null, priceId: legacyPriceId }] : [])).map(Object.freeze));
  // Reconcile correctly configured prices even when sales are disabled or the
  // complete catalog is not ready. Never use a duplicated mapping.
  const reconciliationPlans = Object.freeze(configured.filter(plan => validPriceId(plan.priceId) &&
    configured.filter(other => other.priceId === plan.priceId).length === 1).map(Object.freeze));
  const priceIds = Object.freeze([...new Set([...reconciliationPlans.map(plan => plan.priceId),
    ...(legacyPriceId ? [legacyPriceId] : [])])]);
  const portalId = /^bpc_[A-Za-z0-9]+$/.test(env.STRIPE_ADVERTISING_PORTAL_CONFIGURATION_ID || '')
    ? env.STRIPE_ADVERTISING_PORTAL_CONFIGURATION_ID : null;
  const configuredStripeKey = /^(?:sk|rk)_(?:test|live)_[A-Za-z0-9]+$/.test(env.STRIPE_SECRET_KEY || '')
    ? env.STRIPE_SECRET_KEY : null;
  const stripeKey = !staging || (supabaseOrigin === STAGING_SUPABASE_ORIGIN &&
    siteOrigin === STAGING_SITE_ORIGIN && configuredStripeKey?.includes('_test_')) ? configuredStripeKey : null;
  const eventSecret = typeof env.ADVERTISING_EVENT_SECRET === 'string' && env.ADVERTISING_EVENT_SECRET.length >= 32
    ? env.ADVERTISING_EVENT_SECRET : null;
  const webhookSecret = /^whsec_[A-Za-z0-9]+$/.test(env.STRIPE_WEBHOOK_SECRET || '')
    ? env.STRIPE_WEBHOOK_SECRET : null;
  // Three-tier selection is sandbox-only until placement and reporting
  // entitlements are implemented and reviewed. Existing billing management
  // and webhook reconciliation stay available even when sales are closed.
  const liveMode = stripeKey ? stripeKey.includes('_live_') : null;
  const enabled = (!tierMode || liveMode === false) && (!staging || tierMode) && env.ADVERTISING_ENABLED === 'true' && Boolean(siteOrigin && supabaseOrigin &&
    checkoutPlans.length && portalId && stripeKey && eventSecret && webhookSecret && env.SUPABASE_SERVICE_ROLE_KEY);
  return Object.freeze({ siteOrigin, supabaseOrigin, allowedOrigins, legacyPriceId, tierMode, checkoutPlans, reconciliationPlans, priceIds, portalId,
    stripeKey, eventSecret, webhookSecret, enabled,
    liveMode });
}

export function jsonResponse(body, status = 200, requestOrigin = null) {
  const headers = new Headers({ 'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Vary': 'Origin' });
  if (requestOrigin) {
    headers.set('Access-Control-Allow-Origin', requestOrigin);
    headers.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
    headers.set('Access-Control-Allow-Headers', 'authorization, apikey, content-type, x-client-info');
  }
  return new Response(JSON.stringify(body), { status, headers });
}

export function allowedOrigin(request, config) {
  const value = request.headers.get('origin');
  if (!value || !config.allowedOrigins.has(value)) {
    throw new AdError(403, 'origin_not_allowed', 'This website is not enabled for advertising.');
  }
  return value;
}

export function publicError(error, requestOrigin = null) {
  if (error instanceof AdError) return jsonResponse({ error: error.message, code: error.code }, error.status, requestOrigin);
  // Provider responses can contain identifiers or secrets. Never return or log them.
  return jsonResponse({ error: 'Advertising is temporarily unavailable. Please try again later.',
    code: 'advertising_unavailable' }, 503, requestOrigin);
}

export async function readBody(request, limit = 8192) {
  const declaredLength = Number(request.headers.get('content-length') || 0);
  if (declaredLength > limit) throw new AdError(413, 'request_too_large', 'This request is too large.');
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new AdError(413, 'request_too_large', 'This request is too large.');
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let position = 0;
  for (const chunk of chunks) { bytes.set(chunk, position); position += chunk.byteLength; }
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

export async function readJson(request) {
  if (!(request.headers.get('content-type') || '').toLowerCase().startsWith('application/json')) {
    throw new AdError(415, 'json_required', 'Send this request as JSON.');
  }
  try {
    const body = JSON.parse(await readBody(request));
    if (!body || Array.isArray(body) || typeof body !== 'object') throw new Error();
    return body;
  } catch (error) {
    if (error instanceof AdError) throw error;
    throw new AdError(400, 'invalid_request', 'This request could not be read.');
  }
}

export async function verifiedUser(request, getUser) {
  const authorization = request.headers.get('authorization') || '';
  if (!/^Bearer [^\s]{20,16000}$/i.test(authorization)) {
    throw new AdError(401, 'sign_in_required', 'Sign in to manage your advertising.');
  }
  // getUser contacts Supabase Auth. Decoding a JWT or trusting browser metadata is insufficient.
  const user = await getUser(authorization.slice(7));
  if (!user || !UUID.test(user.id || '') || user.is_anonymous === true ||
      !user.email || !Number.isFinite(Date.parse(user.email_confirmed_at || ''))) {
    throw new AdError(401, 'verified_account_required', 'Sign in with a confirmed email address to manage advertising.');
  }
  return user;
}

export function validatePrice(price) {
  // Start with explicitly supported two-decimal currencies. Never infer a charge's
  // minor-unit exponent from a browser locale or silently reinterpret its amount.
  const supportedCurrencies = new Set(['usd', 'cad', 'eur', 'gbp', 'aud', 'nzd', 'chf']);
  if (!price || price.active !== true || !Number.isSafeInteger(price.unit_amount) || price.unit_amount <= 0 ||
      !supportedCurrencies.has(price.currency) || price.type !== 'recurring' ||
      price.billing_scheme !== 'per_unit' ||
      price.recurring?.interval !== 'month' || price.recurring?.interval_count !== 1 ||
      price.recurring?.usage_type !== 'licensed') {
    throw new AdError(503, 'plan_unavailable', 'The monthly advertising plan is not available yet.');
  }
  return { enabled: true, amount: price.unit_amount, currency: price.currency,
    currencyExponent: 2, interval: 'month', name: 'Monthly sponsor placement' };
}

export function validatePortal(portal) {
  // A dedicated portal prevents switching to unreviewed prices and preserves the paid month on cancellation.
  if (portal?.active !== true || portal.features?.subscription_cancel?.enabled !== true ||
      portal.features.subscription_cancel.mode !== 'at_period_end' ||
      portal.features?.subscription_update?.enabled === true) {
    throw new AdError(503, 'portal_unavailable', 'Subscription management is not configured yet.');
  }
}

export function stripeHostedUrl(value, hostname) {
  const valid = safeHttpsUrl(value);
  if (!valid || new URL(valid).hostname !== hostname || new URL(valid).port) {
    throw new Error('Unexpected payment URL.');
  }
  return valid;
}

function base64url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}
function fromBase64url(value) {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('Invalid encoding.');
  const binary = atob(value.replaceAll('-', '+').replaceAll('_', '/').padEnd(Math.ceil(value.length / 4) * 4, '='));
  return Uint8Array.from(binary, character => character.charCodeAt(0));
}
async function hmac(secret, value) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(value)));
}
function constantEqual(left, right) {
  if (left.length !== right.length) return false;
  let mismatch = 0;
  for (let i = 0; i < left.length; i++) mismatch |= left[i] ^ right[i];
  return mismatch === 0;
}

export async function mintAdToken(ad, secret, nowSeconds, nonce = crypto.randomUUID()) {
  const url = safeHttpsUrl(ad.destination_url);
  if (!UUID.test(ad.id || '') || !UUID.test(nonce) || !url || !secret || secret.length < 32) throw new Error('Invalid campaign.');
  const body = base64url(encoder.encode(JSON.stringify({ v: 1, ad: ad.id, nonce,
    iat: nowSeconds, exp: nowSeconds + TOKEN_LIFETIME_SECONDS, url })));
  return `${body}.${base64url(await hmac(secret, body))}`;
}

export async function verifyAdToken(token, secret, nowSeconds) {
  try {
    if (typeof token !== 'string' || token.length > 4096 || !secret || secret.length < 32) throw new Error();
    const [body, signature, extra] = token.split('.');
    if (!body || !signature || extra !== undefined) throw new Error();
    if (!constantEqual(await hmac(secret, body), fromBase64url(signature))) throw new Error();
    const payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(fromBase64url(body)));
    if (payload.v !== 1 || !UUID.test(payload.ad || '') || !UUID.test(payload.nonce || '') ||
        !Number.isSafeInteger(payload.iat) || !Number.isSafeInteger(payload.exp) ||
        payload.exp - payload.iat !== TOKEN_LIFETIME_SECONDS || payload.iat > nowSeconds + 5 ||
        payload.exp <= nowSeconds || !safeHttpsUrl(payload.url)) throw new Error();
    return payload;
  } catch { throw new AdError(400, 'invalid_ad_token', 'This advertisement link has expired. Refresh the page and try again.'); }
}

export async function verifyStripeSignature(rawBody, header, secret, nowSeconds) {
  if (typeof header !== 'string' || header.length > 4096 || !secret) return false;
  const fields = header.split(',').map(part => part.trim().split('='));
  const timestamps = fields.filter(([name]) => name === 't').map(([, value]) => value);
  const signatures = fields.filter(([name]) => name === 'v1').map(([, value]) => value);
  if (timestamps.length !== 1 || !/^\d{1,12}$/.test(timestamps[0] || '') ||
      Math.abs(nowSeconds - Number(timestamps[0])) > 300) return false;
  const expected = await hmac(secret, `${timestamps[0]}.${rawBody}`);
  return signatures.some(signature => /^[0-9a-f]{64}$/.test(signature || '') &&
    constantEqual(expected, Uint8Array.from(signature.match(/../g), hex => parseInt(hex, 16))));
}

export function objectId(value) { return typeof value === 'string' ? value : value?.id || null; }
export function epochIso(value) {
  return Number.isSafeInteger(value) && value > 0 && value < 253402300799
    ? new Date(value * 1000).toISOString() : null;
}

export function subscriptionSnapshot(subscription, priceId) {
  const items = subscription?.items?.data;
  const item = Array.isArray(items) && items.length === 1 ? items[0] : null;
  const eligiblePlan = priceId && item && objectId(item.price) === priceId && item.quantity === 1 &&
    subscription.items.has_more !== true;
  const periodEnd = epochIso(item?.current_period_end);
  const invoice = subscription?.latest_invoice;
  const validStatuses = new Set(['active', 'canceled', 'incomplete', 'incomplete_expired', 'past_due', 'paused', 'trialing', 'unpaid']);
  const terminal = ['canceled', 'incomplete_expired'].includes(subscription?.status);
  // Cancellation must reconcile even when the old invoice or plan is unusual.
  const status = terminal ? subscription.status :
    (!eligiblePlan || subscription?.pause_collection || !validStatuses.has(subscription?.status)) ? 'paused' : subscription.status;
  let paidThrough = null;
  if (status === 'active' && invoice && typeof invoice === 'object' && invoice.lines?.has_more === true) {
    // This single-price product should not have a truncated invoice. Retry for
    // operator review instead of granting access using an incomplete snapshot.
    throw new Error('Incomplete invoice snapshot.');
  }
  if (status === 'active' && eligiblePlan && periodEnd && invoice && typeof invoice === 'object' && invoice.status === 'paid' &&
      invoice.parent?.type === 'subscription_details' &&
      objectId(invoice.parent?.subscription_details?.subscription) === subscription.id) {
    const ends = (invoice.lines?.data || []).filter(line =>
      line.pricing?.type === 'price_details' && line.parent?.type === 'subscription_item_details' &&
      objectId(line.pricing?.price_details?.price) === priceId &&
      objectId(line.parent?.subscription_item_details?.subscription_item) === item.id &&
      line.period?.end > line.period?.start && Number.isSafeInteger(line.period.end))
      .map(line => Math.min(line.period.end, item.current_period_end));
    if (ends.length) paidThrough = epochIso(Math.max(...ends));
  }
  return { status, priceId: objectId(item?.price) || priceId, currentPeriodEnd: periodEnd,
    paidThrough, cancelAtPeriodEnd: subscription.cancel_at_period_end === true };
}
