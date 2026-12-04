import {
  AdError, UUID, advertisingConfig, allowedOrigin, epochIso, jsonResponse, mintAdToken,
  objectId, publicError, readBody, readJson, safeHttpsUrl, stripeHostedUrl,
  subscriptionSnapshot, validatePortal, validatePrice, verifiedUser,
  verifyAdToken, verifyStripeSignature
} from './advertising-core.js';

const terminal = status => ['canceled', 'incomplete_expired'].includes(status);
const id = (value, prefix) => typeof value === 'string' && new RegExp(`^${prefix}_[A-Za-z0-9_]+$`).test(value);
const unavailable = () => new AdError(503, 'plan_unavailable', 'The monthly advertising plan is not available yet.');
const conflict = () => new AdError(409, 'subscription_exists', 'A subscription or payment is already in progress. Use Manage subscription or try again after its status updates.');
const pendingPlan = { enabled: false, amount: null, currency: null, currencyExponent: null,
  interval: 'month', name: 'Monthly sponsor placement' };

function mode(object, config) {
  if (!object || object.livemode !== config.liveMode) throw new Error('Payment mode mismatch.');
  return object;
}
function campaignFor(context, owner) {
  const campaign = context?.campaign;
  if (!campaign || !UUID.test(campaign.id || '') || campaign.owner_id !== owner ||
      campaign.review_status !== 'approved') {
    throw new AdError(409, 'approval_required', 'Submit your advertisement for approval before subscribing.');
  }
  return campaign;
}
function sameCreative(first, current) {
  if (first.id !== current.id || first.creative_revision !== current.creative_revision) {
    throw new AdError(409, 'advertisement_changed', 'Your advertisement changed. Refresh its approval status before subscribing.');
  }
}

// Capped, complete pagination: never infer that no active subscription exists from
// a partial provider list. This is a single-placement product, not a general cart.
async function listAll(service, path, parameters) {
  const result = [];
  let after;
  for (let page = 0; page < 5; page++) {
    const response = await service.stripe('GET', path, { ...parameters, limit: 100,
      ...(after ? { starting_after: after } : {}) });
    if (!Array.isArray(response?.data) || typeof response.has_more !== 'boolean') throw new Error('Incomplete provider list.');
    result.push(...response.data);
    if (!response.has_more) return result;
    const last = response.data.at(-1)?.id;
    if (!last || last === after) throw new Error('Invalid pagination.');
    after = last;
  }
  throw new Error('Account requires billing review.');
}

// Internal sandbox weights make Silver more frequent and Gold highest in
// the existing homepage placement. Do not market these as delivery guarantees.
const rotationWeight = tier => tier === 'gold' ? 3 : tier === 'silver' ? 2 : 1;
export function selectHomepageSponsor(candidates, random) {
  const total = candidates.reduce((sum, ad) => sum + rotationWeight(ad.tier), 0);
  let ticket = Math.floor(random * total);
  return candidates.find(ad => (ticket -= rotationWeight(ad.tier)) < 0);
}

export function createAdvertisingHandlers({ env, services, now = () => Date.now(), newNonce = () => crypto.randomUUID() }) {
  const config = advertisingConfig(env);
  const newService = () => services({ deadline: now() + 45_000, now });
  const getContext = (service, owner) => service.rpc('ad_billing_context', { p_owner_id: owner });

  async function withLease(service, owner, callback) {
    const nonce = newNonce();
    if (!await service.rpc('ad_checkout_lock', { p_owner_id: owner, p_nonce: nonce, p_release: false })) {
      throw new AdError(409, 'billing_busy', 'Your billing status is updating. Please try again shortly.');
    }
    try { return await callback(); }
    finally {
      // Lease expiration is the fallback if the provider or database times out.
      try { await service.rpc('ad_checkout_lock', { p_owner_id: owner, p_nonce: nonce, p_release: true }); } catch { /* expires in 60s */ }
    }
  }

  async function validatedPlan(service, selection) {
    const price = mode(await service.stripe('GET', `/prices/${selection.priceId}`), config);
    if (price.id !== selection.priceId) throw unavailable();
    const plan = validatePrice(price);
    if (!selection.tier) return plan;
    if (plan.currency !== 'usd' || plan.amount !== selection.amount) throw unavailable();
    return { ...plan, tier: selection.tier, name: selection.name, benefits: selection.benefits };
  }

  async function validateConfiguredPortal(service) {
    const portal = mode(await service.stripe('GET', `/billing_portal/configurations/${config.portalId}`), config);
    if (portal.id !== config.portalId) throw unavailable();
    validatePortal(portal);
  }

  async function listPlans(service) {
    await validateConfiguredPortal(service);
    const plans = await Promise.all(config.checkoutPlans.map(plan => validatedPlan(service, plan)));
    return config.tierMode ? { enabled: true, plans } : plans[0];
  }

  async function customer(service, user, context, create) {
    let customerId = context.customer_id;
    if (!customerId && create) {
      const created = mode(await service.stripe('POST', '/customers', {
        email: user.email, 'metadata[owner_id]': user.id, 'metadata[purpose]': 'coinxchange_advertising'
      }, `ad-customer-${user.id}`), config);
      if (!id(created.id, 'cus')) throw new Error('Invalid customer.');
      customerId = await service.rpc('ad_set_customer', { p_owner_id: user.id, p_customer_id: created.id });
    }
    if (!id(customerId, 'cus')) throw new AdError(409, 'no_subscription', 'There is no advertising subscription to manage yet.');
    const existing = mode(await service.stripe('GET', `/customers/${customerId}`), config);
    if (existing.deleted || existing.id !== customerId || existing.metadata?.owner_id !== user.id ||
        existing.metadata?.purpose !== 'coinxchange_advertising') throw new Error('Customer ownership mismatch.');
    return customerId;
  }

  async function checkout(service, user, tier) {
    if (!config.enabled) throw unavailable();
    const selection = config.checkoutPlans.find(plan => plan.tier === (tier ?? null));
    if (!selection) throw new AdError(400, 'unknown_tier', 'Choose an available advertising tier.');
    const { priceId } = selection;
    await validatedPlan(service, selection);
    await validateConfiguredPortal(service);
    return withLease(service, user.id, async () => {
      const context = await getContext(service, user.id);
      const campaign = campaignFor(context, user.id);
      const customerId = await customer(service, user, context, true);
      const subscriptions = await listAll(service, '/subscriptions', { customer: customerId, status: 'all' });
      const sessions = await listAll(service, '/checkout/sessions', { customer: customerId });
      for (const record of [...subscriptions, ...sessions]) {
        mode(record, config);
        if (objectId(record.customer) !== customerId) throw new Error('Customer mismatch.');
      }
      const open = sessions.filter(session => session.status === 'open');
      if (open.length > 1) throw conflict();
      const resume = open[0] || null;
      if (resume) {
        if (resume.mode !== 'subscription' || resume.metadata?.owner_id !== user.id ||
            resume.metadata?.campaign_id !== campaign.id || resume.metadata?.price_id !== priceId ||
            (resume.metadata?.tier ?? null) !== selection.tier ||
            !id(resume.id, 'cs')) throw conflict();
        const lines = await service.stripe('GET', `/checkout/sessions/${resume.id}/line_items`, { limit: 100 });
        if (lines.has_more || lines.data?.length !== 1 || objectId(lines.data[0]?.price) !== priceId ||
            lines.data[0]?.quantity !== 1) throw conflict();
      }
      const resumedSubscription = objectId(resume?.subscription);
      if (subscriptions.some(subscription => !terminal(subscription.status) &&
          !(subscription.status === 'incomplete' && subscription.id === resumedSubscription))) throw conflict();
      if (context.subscription_id && !terminal(context.status) &&
          !(context.status === 'incomplete' && context.subscription_id === resumedSubscription)) throw conflict();
      // A completed session can be awaiting payment or its subscription can be
      // temporarily absent from a list. Check it directly before creating another.
      for (const session of sessions.filter(value => value.status === 'complete')) {
        const subscriptionId = objectId(session.subscription);
        if (!id(subscriptionId, 'sub')) throw conflict();
        let subscription = subscriptions.find(value => value.id === subscriptionId);
        if (!subscription) subscription = mode(await service.stripe('GET', `/subscriptions/${subscriptionId}`), config);
        if (objectId(subscription.customer) !== customerId || !terminal(subscription.status)) throw conflict();
      }
      sameCreative(campaign, campaignFor(await getContext(service, user.id), user.id));
      if (resume) return { url: stripeHostedUrl(resume.url, 'checkout.stripe.com') };
      const newest = sessions.slice().sort((a, b) => (b.created || 0) - (a.created || 0) || b.id.localeCompare(a.id))[0];
      const priorId = newest ? newest.id : 'first';
      if (newest && !id(priorId, 'cs')) throw new Error('Invalid session.');
      const parameters = {
        mode: 'subscription', customer: customerId, client_reference_id: user.id,
        'line_items[0][price]': priceId, 'line_items[0][quantity]': 1,
        'payment_method_types[0]': 'card',
        success_url: `${config.siteOrigin}/?advertising=success#member`,
        cancel_url: `${config.siteOrigin}/?advertising=canceled#member`,
        'metadata[owner_id]': user.id, 'metadata[campaign_id]': campaign.id, 'metadata[price_id]': priceId,
        'subscription_data[metadata][owner_id]': user.id,
        'subscription_data[metadata][campaign_id]': campaign.id,
        'subscription_data[metadata][price_id]': priceId,
        ...(selection.tier ? { 'metadata[tier]': selection.tier, 'subscription_data[metadata][tier]': selection.tier } : {})
      };
      const session = mode(await service.stripe('POST', '/checkout/sessions', parameters,
        `ad-checkout-${campaign.id}-${priceId}-${priorId}`), config);
      return { url: stripeHostedUrl(session.url, 'checkout.stripe.com') };
    });
  }

  async function portal(service, user) {
    // Cancellation remains available while new advertising sales are disabled.
    if (!config.stripeKey || !config.portalId || !config.siteOrigin) throw unavailable();
    await validateConfiguredPortal(service);
    const context = await getContext(service, user.id);
    const customerId = await customer(service, user, context, false);
    const session = await service.stripe('POST', '/billing_portal/sessions', {
      customer: customerId, configuration: config.portalId, return_url: `${config.siteOrigin}/?advertising=manage#member`
    });
    return { url: stripeHostedUrl(session.url, 'billing.stripe.com') };
  }

  async function billing(request) {
    let requestOrigin;
    try {
      requestOrigin = allowedOrigin(request, config);
      if (request.method === 'OPTIONS') return jsonResponse({}, 200, requestOrigin);
      if (request.method !== 'POST') throw new AdError(405, 'method_not_allowed', 'Use POST for this request.');
      const body = await readJson(request);
      if (!['plan', 'checkout', 'portal'].includes(body.action)) throw new AdError(400, 'unknown_action', 'Choose an advertising action.');
      if (body.action === 'plan' && !config.enabled) return jsonResponse(pendingPlan, 200, requestOrigin);
      const service = newService();
      if (body.action === 'plan') return jsonResponse(await listPlans(service), 200, requestOrigin);
      const user = await verifiedUser(request, service.getUser);
      return jsonResponse(await (body.action === 'checkout' ? checkout(service, user, body.tier) : portal(service, user)), 200, requestOrigin);
    } catch (error) { return publicError(error, requestOrigin); }
  }

  async function events(request) {
    let requestOrigin;
    try {
      if (request.method === 'GET') {
        const url = new URL(request.url);
        if (url.searchParams.get('action') !== 'click') throw new AdError(400, 'unknown_action', 'This advertisement link is invalid.');
        const token = await verifyAdToken(url.searchParams.get('token'), config.eventSecret, Math.floor(now() / 1000));
        if (config.enabled) await newService().rpc('ad_record_event', { p_campaign_id: token.ad, p_nonce: token.nonce, p_kind: 'click' });
        return new Response(null, { status: 303, headers: { Location: token.url, 'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' } });
      }
      requestOrigin = allowedOrigin(request, config);
      if (request.method === 'OPTIONS') return jsonResponse({}, 200, requestOrigin);
      if (request.method !== 'POST') throw new AdError(405, 'method_not_allowed', 'Use POST for this request.');
      const body = await readJson(request);
      if (body.action === 'serve') {
        if (!config.enabled) return jsonResponse({ ad: null }, 200, requestOrigin);
        const candidates = await newService().rpc('ad_public_candidates', {});
        if (!Array.isArray(candidates) || candidates.length > 20) throw new Error('Invalid campaign list.');
        const safe = candidates.filter(ad => UUID.test(ad.id || '') && safeHttpsUrl(ad.destination_url) &&
          [['business_name', 80], ['headline', 100], ['body', 240]].every(([key, max]) =>
            typeof ad[key] === 'string' && ad[key].trim().length > 0 && ad[key].length <= max));
        if (!safe.length) return jsonResponse({ ad: null }, 200, requestOrigin);
        const number = crypto.getRandomValues(new Uint32Array(1))[0];
        const chosen = selectHomepageSponsor(safe, number / 2 ** 32);
        const token = await mintAdToken(chosen, config.eventSecret, Math.floor(now() / 1000), newNonce());
        const click = new URL('/functions/v1/advertising-events', config.supabaseOrigin);
        click.searchParams.set('action', 'click'); click.searchParams.set('token', token);
        const recognition = chosen.tier === 'gold' ? 'premium' : chosen.tier === 'silver' ? 'featured' : null;
        const ad = { id: chosen.id, business_name: chosen.business_name, headline: chosen.headline, body: chosen.body,
          ...(recognition ? { recognition } : {}) };
        return jsonResponse({ ad, impressionToken: token, clickUrl: click.href }, 200, requestOrigin);
      }
      if (body.action === 'impression') {
        if (!config.enabled) return jsonResponse({ recorded: false }, 200, requestOrigin);
        const token = await verifyAdToken(body.token, config.eventSecret, Math.floor(now() / 1000));
        if (Math.floor(now() / 1000) < token.iat + 1) return jsonResponse({ recorded: false }, 200, requestOrigin);
        const recorded = await newService().rpc('ad_record_event', { p_campaign_id: token.ad, p_nonce: token.nonce, p_kind: 'impression' });
        return jsonResponse({ recorded: recorded === true }, 200, requestOrigin);
      }
      throw new AdError(400, 'unknown_action', 'Choose an advertising action.');
    } catch (error) { return publicError(error, requestOrigin); }
  }

  async function webhook(request) {
    try {
      if (request.method !== 'POST') return jsonResponse({ error: 'Use POST.' }, 405);
      if (!config.webhookSecret || !config.stripeKey || !config.priceIds.length) throw unavailable();
      const raw = await readBody(request, 1_048_576);
      if (!await verifyStripeSignature(raw, request.headers.get('stripe-signature'), config.webhookSecret, Math.floor(now() / 1000))) {
        return jsonResponse({ error: 'Invalid webhook signature.' }, 400);
      }
      let event;
      try { event = JSON.parse(raw); } catch { return jsonResponse({ error: 'Invalid event.' }, 400); }
      if (!id(event.id, 'evt') || !Number.isSafeInteger(event.created) || !epochIso(event.created) ||
          event.livemode !== config.liveMode) return jsonResponse({ error: 'Invalid event.' }, 400);
      const object = event.data?.object;
      let subscriptionId;
      if (['customer.subscription.created', 'customer.subscription.updated', 'customer.subscription.deleted'].includes(event.type)) subscriptionId = object?.id;
      else if (['invoice.paid', 'invoice.payment_failed', 'invoice.payment_succeeded'].includes(event.type)) {
        subscriptionId = objectId(object?.parent?.type === 'subscription_details' && object.parent.subscription_details?.subscription);
      } else if (['checkout.session.completed', 'checkout.session.async_payment_succeeded', 'checkout.session.async_payment_failed'].includes(event.type)) {
        subscriptionId = objectId(object?.subscription);
      } else return jsonResponse({ received: true, ignored: true });
      if (!id(subscriptionId, 'sub')) return jsonResponse({ received: true, ignored: true });
      const service = newService();
      const first = mode(await service.stripe('GET', `/subscriptions/${subscriptionId}`), config);
      const owner = first.metadata?.owner_id;
      const campaignId = first.metadata?.campaign_id;
      if (!UUID.test(owner || '') || !UUID.test(campaignId || '')) return jsonResponse({ received: true, ignored: true });
      return await withLease(service, owner, async () => {
        // Always re-fetch inside the same lease used by Checkout. Delayed webhook
        // payloads and success-page redirects are never payment evidence.
        const subscription = mode(await service.stripe('GET', `/subscriptions/${subscriptionId}`, { 'expand[0]': 'latest_invoice' }), config);
        const customerId = objectId(subscription.customer);
        if (subscription.id !== subscriptionId || subscription.metadata?.owner_id !== owner ||
            subscription.metadata?.campaign_id !== campaignId || !id(customerId, 'cus')) throw new Error('Subscription ownership mismatch.');
        const customerRecord = mode(await service.stripe('GET', `/customers/${customerId}`), config);
        if (customerRecord.deleted || customerRecord.id !== customerId || customerRecord.metadata?.owner_id !== owner ||
            customerRecord.metadata?.purpose !== 'coinxchange_advertising') throw new Error('Customer ownership mismatch.');
        const actual = objectId(subscription.items?.data?.[0]?.price);
        const matched = config.reconciliationPlans.find(plan => plan.priceId === actual);
        const metadata = subscription.metadata;
        const tierMatches = matched && metadata?.tier === matched.tier && metadata?.price_id === actual;
        const legacyMatches = actual === config.legacyPriceId && (metadata?.tier ?? null) === null;
        const snapshot = subscriptionSnapshot(subscription, tierMatches || legacyMatches ? actual : null);
        // A terminal event still reconciles even if the billed item was retired.
        if (!snapshot.priceId) snapshot.priceId = config.priceIds[0];
        const applied = await service.rpc(config.tierMode ? 'ad_sync_subscription_tier' : 'ad_sync_subscription', {
          p_event_id: event.id, p_event_created: event.created, p_owner_id: owner, p_campaign_id: campaignId,
          p_subscription_id: subscriptionId, p_customer_id: customerId, p_price_id: snapshot.priceId,
          p_status: snapshot.status, p_current_period_end: snapshot.currentPeriodEnd,
          p_cancel_at_period_end: snapshot.cancelAtPeriodEnd, p_paid_through: snapshot.paidThrough,
          ...(config.tierMode ? { p_tier: tierMatches ? matched.tier : null } : {})
        });
        return jsonResponse({ received: true, applied: applied === true });
      });
    } catch (error) {
      // Every reconciliation failure requests redelivery, including a busy lease.
      // Do not send provider messages or customer data to the webhook caller.
      return jsonResponse({ error: 'Webhook reconciliation is temporarily unavailable.' }, error instanceof AdError && error.status === 413 ? 413 : 503);
    }
  }

  return { billing, events, webhook };
}
