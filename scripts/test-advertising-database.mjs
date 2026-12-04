import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

// Execute the real migration in an isolated PostgreSQL engine. These checks
// exercise privileges, state transitions, event ordering, and UTC aggregates;
// they do not contact a hosted project, Stripe, or an email service.
const db = new PGlite();
const ids = {
  founder: '00000000-0000-4000-8000-000000000001',
  first: '00000000-0000-4000-8000-000000000002',
  second: '00000000-0000-4000-8000-000000000003',
  unverified: '00000000-0000-4000-8000-000000000004',
  anonymous: '00000000-0000-4000-8000-000000000005',
  deleted: '00000000-0000-4000-8000-000000000006',
  empty: '00000000-0000-4000-8000-000000000007',
};
const creative = ['Atlas Coins', 'Coins with history', 'Explore our collection of historic coins.', 'https://example.test/coins?source=ad#collection'];
const authRpcs = ['advertiser_dashboard', 'save_ad_campaign', 'set_ad_paused', 'ad_review_queue', 'review_ad_campaign'];
const serviceRpcs = ['ad_billing_context', 'ad_set_customer', 'ad_checkout_lock', 'ad_sync_subscription', 'ad_sync_subscription_tier', 'ad_public_candidates', 'ad_record_event'];
const helperNames = ['ad_require_member', 'ad_require_founder', 'ad_require_service', 'ad_require_billable_owner', 'ad_campaign_json', 'ad_guard_account_deletion'];
const tables = ['ad_campaigns', 'ad_customers', 'ad_subscriptions', 'ad_billing_events', 'ad_event_nonces', 'ad_daily_metrics'];
let checks = 0;
let eventSequence = 0;
let firstCampaign;
let secondCampaign;
let paidUntil;
let periodEnd;

function equal(actual, expected, message) {
  assert.deepEqual(actual, expected, message);
  checks += 1;
}
function ok(actual, message) {
  assert.ok(actual, message);
  checks += 1;
}
async function as(role, user = '') {
  assert.ok(['postgres', 'anon', 'authenticated', 'service_role'].includes(role));
  await db.exec(`reset role;${role === 'postgres' ? '' : ` set role ${role};`}`);
  await db.query("select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claims', $2, false)", [user, JSON.stringify({ sub: user, role })]);
}
async function rpc(name, args = []) {
  assert.ok([...authRpcs, ...serviceRpcs].includes(name));
  const { rows } = await db.query(`select public.${name}(${args.map((_, index) => `$${index + 1}`).join(',')}) as result`, args);
  return rows[0].result;
}
async function fails(action, code = '42501', message) {
  await assert.rejects(typeof action === 'string' ? db.exec(action) : action(), error => error.code === code, message);
  checks += 1;
}
async function sync(overrides = {}) {
  const event = {
    id: `evt_local_${++eventSequence}`, created: 1000 + eventSequence,
    owner: ids.first, campaign: firstCampaign.id,
    subscription: 'sub_first', customer: 'cus_first', price: 'price_configured_test',
    status: 'active', periodEnd, cancelAtEnd: false, paidUntil,
    ...overrides,
  };
  return rpc('ad_sync_subscription', [event.id, event.created, event.owner, event.campaign, event.subscription, event.customer, event.price, event.status, event.periodEnd, event.cancelAtEnd, event.paidUntil]);
}
async function approve(id) {
  await as('authenticated', ids.founder);
  const campaign = (await rpc('ad_review_queue')).find(ad => ad.id === id);
  assert.ok(campaign);
  return rpc('review_ad_campaign', [id, 'approved', 'Reviewed destination and creative.', campaign.creative_revision]);
}
async function candidates() {
  await as('service_role');
  return rpc('ad_public_candidates');
}

try {
  await db.exec(`
    create role anon nologin;
    create role authenticated nologin;
    create role service_role nologin bypassrls;
    create schema auth;
    grant usage on schema auth to anon, authenticated;
    create table auth.users (
      id uuid primary key, email text, raw_user_meta_data jsonb,
      raw_app_meta_data jsonb, created_at timestamptz, updated_at timestamptz,
      deleted_at timestamptz, email_confirmed_at timestamptz, is_anonymous boolean default false
    );
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
    $$;
  `);
  for (const migration of ['20261122000100_accounts_and_private_data.sql', '20261128074147_founder_signup_counts.sql', '20261204051045_monthly_advertising.sql', '20261204064106_advertising_tier_benefits.sql']) {
    await db.exec(await readFile(new URL(`../supabase/migrations/${migration}`, import.meta.url), 'utf8'));
  }
  for (const [name, id] of Object.entries(ids)) {
    await db.query(`insert into auth.users(id, email, created_at, email_confirmed_at, is_anonymous, deleted_at, raw_user_meta_data)
      values($1, $2, now(), case when $3 then now() else null end, $4, case when $5 then now() else null end,
        '{"role":"founder","is_admin":true}'::jsonb)`, [id, `${name}@example.test`, name !== 'unverified', name === 'anonymous', name === 'deleted']);
  }
  await db.query('insert into coinxchange_private.founder_members(user_id) values($1)', [ids.founder]);
  const dates = (await db.query("select (now()+interval '30 days')::text paid, (now()+interval '31 days')::text period_end, (now() at time zone 'UTC')::date::text today")).rows[0];
  paidUntil = dates.paid;
  periodEnd = dates.period_end;

  // Database privileges remain deny-by-default, even for direct private access.
  const catalog = await db.query(`select n.nspname, p.proname, p.prosecdef, p.proconfig,
      has_function_privilege('anon', p.oid, 'execute') as anon_execute,
      has_function_privilege('authenticated', p.oid, 'execute') as auth_execute,
      has_function_privilege('service_role', p.oid, 'execute') as service_execute
    from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where n.nspname in ('public','coinxchange_private') and p.proname=any($1::text[])`, [[...authRpcs, ...serviceRpcs, ...helperNames]]);
  equal(catalog.rows.length, 30, 'Only the defined RPC and helper functions are installed.');
  for (const fn of catalog.rows) {
    equal(fn.prosecdef, fn.nspname === 'coinxchange_private' && fn.proname !== 'ad_campaign_json', `${fn.proname} has the intended security mode.`);
    ok(fn.proconfig.some(value => value === 'search_path=""' || value === 'search_path='), `${fn.proname} fixes an empty search path.`);
    equal(fn.anon_execute, false, 'Anonymous clients cannot directly call any advertising function.');
    equal(fn.auth_execute, authRpcs.includes(fn.proname), 'Authenticated execute grants are narrow.');
    equal(fn.service_execute, serviceRpcs.includes(fn.proname), 'Service execute grants are narrow.');
  }
  const tableCatalog = (await db.query(`select c.relname, c.relrowsecurity,
      has_table_privilege('authenticated', c.oid, 'select,insert,update,delete') as auth_access,
      has_table_privilege('service_role', c.oid, 'select,insert,update,delete') as service_access
    from pg_class c join pg_namespace n on n.oid=c.relnamespace
    where n.nspname='coinxchange_private' and c.relname=any($1::text[])`, [tables])).rows;
  equal(tableCatalog.length, 6);
  for (const table of tableCatalog) equal([table.relrowsecurity, table.auth_access, table.service_access], [true, false, false]);

  await as('anon');
  await fails(() => rpc('advertiser_dashboard'));
  await fails(() => rpc('save_ad_campaign', creative));
  await fails(() => rpc('ad_public_candidates'));
  await fails('select * from coinxchange_private.ad_campaigns');
  await as('authenticated', ids.first);
  for (const table of tables) await fails(`select * from coinxchange_private.${table}`);
  await fails('select coinxchange_private.ad_require_member()');
  await fails(() => rpc('ad_public_candidates'));
  await fails(() => rpc('ad_billing_context', [ids.first]));
  await fails(() => rpc('ad_set_customer', [ids.first, 'cus_spoof']));
  await fails(() => rpc('ad_checkout_lock', [ids.first, 'spoof', false]));
  await fails(() => rpc('ad_record_event', [ids.first, 'spoof', 'impression']));
  await fails(() => rpc('ad_sync_subscription', ['evt_spoof', 1, ids.first, ids.first, 'sub_spoof', 'cus_spoof', 'price_spoof', 'active', periodEnd, false, paidUntil]));
  await fails(() => rpc('ad_review_queue'));
  await fails(() => rpc('review_ad_campaign', [ids.first, 'approved', 'self review', 1]));
  const empty = await rpc('advertiser_dashboard');
  equal(empty.campaign, null);
  equal(empty.billing, { status: 'not_started', current_period_end: null, cancel_at_period_end: false, paid_through: null, tier: null });
  equal([empty.metrics.impressions, empty.metrics.clicks, empty.metrics.daily.length], [0, 0, 30]);
  equal(empty.metrics.daily.at(-1), { day: dates.today, impressions: 0, clicks: 0 });
  await fails(() => rpc('set_ad_paused', [true]), 'P0002');

  // Only confirmed, nonanonymous, nondeleted authenticated members can use
  // advertiser or founder endpoints. Editable JWT metadata does not grant it.
  for (const user of ['', ids.unverified, ids.anonymous, ids.deleted]) {
    await as('authenticated', user);
    await fails(() => rpc('advertiser_dashboard'));
    await fails(() => rpc('save_ad_campaign', creative));
    await fails(() => rpc('set_ad_paused', [true]));
    await fails(() => rpc('ad_review_queue'));
  }
  await as('postgres');
  await db.query('insert into coinxchange_private.founder_members(user_id) values($1),($2),($3)', [ids.unverified, ids.anonymous, ids.deleted]);
  for (const user of [ids.unverified, ids.anonymous, ids.deleted]) {
    await as('authenticated', user);
    await fails(() => rpc('ad_review_queue'));
  }

  await as('authenticated', ids.first);
  firstCampaign = await rpc('save_ad_campaign', creative.map(value => ` ${value} `));
  equal([firstCampaign.business_name, firstCampaign.headline, firstCampaign.body, firstCampaign.destination_url], creative);
  equal([firstCampaign.owner_id, firstCampaign.review_status, firstCampaign.is_paused, firstCampaign.creative_revision], [ids.first, 'pending', false, 1]);
  const invalidCreatives = [
    [null, ...creative.slice(1)], ['', ...creative.slice(1)], [' '.repeat(3), ...creative.slice(1)], ['n'.repeat(81), ...creative.slice(1)],
    [creative[0], '', creative[2], creative[3]], [creative[0], 'h'.repeat(101), creative[2], creative[3]],
    [creative[0], creative[1], '', creative[3]], [creative[0], creative[1], 'b'.repeat(241), creative[3]],
    ...['http://example.test', 'javascript:alert(1)', '/relative', 'https://', 'https://user:pass@example.test', 'https://example.test/a b', `https://example.test/${'x'.repeat(2048)}`].map(url => [...creative.slice(0, 3), url]),
  ];
  for (const invalid of invalidCreatives) await fails(() => rpc('save_ad_campaign', invalid), '22023');
  equal((await rpc('save_ad_campaign', creative)).id, firstCampaign.id, 'There is one campaign per owner.');
  await fails(`update coinxchange_private.ad_campaigns set review_status='approved' where id='${firstCampaign.id}'`);
  await fails(() => rpc('set_ad_paused', [null]), '22023');
  await as('authenticated', ids.second);
  equal((await rpc('advertiser_dashboard')).campaign, null, 'The second owner cannot read the first campaign.');
  secondCampaign = await rpc('save_ad_campaign', ['Other Coins', 'Another collection', 'Visit another collection.', 'https://other.example.test/']);
  ok(secondCampaign.id !== firstCampaign.id);
  equal((await rpc('advertiser_dashboard')).campaign.id, secondCampaign.id);
  await as('authenticated', ids.first);
  equal((await rpc('advertiser_dashboard')).campaign.id, firstCampaign.id);

  await as('authenticated', ids.founder);
  equal((await rpc('ad_review_queue')).map(ad => ad.id).sort(), [firstCampaign.id, secondCampaign.id].sort());
  await fails(() => rpc('review_ad_campaign', [firstCampaign.id, 'pending', null, 1]), '22023');
  await fails(() => rpc('review_ad_campaign', [firstCampaign.id, 'approved', 'x'.repeat(1001), 1]), '22023');
  await fails(() => rpc('review_ad_campaign', [ids.empty, 'approved', null, 1]), 'P0002');
  await fails(() => rpc('review_ad_campaign', [firstCampaign.id, 'approved', null, null]), '22023');
  await fails(() => rpc('review_ad_campaign', [firstCampaign.id, 'approved', null, 0]), '22023');
  await fails(() => rpc('review_ad_campaign', [firstCampaign.id, 'approved', null]), '42883', 'A review must include the creative revision that was examined.');
  const approved = await approve(firstCampaign.id);
  equal([approved.review_status, approved.review_note], ['approved', 'Reviewed destination and creative.']);
  await approve(secondCampaign.id);
  await as('authenticated', ids.first);
  const unchanged = await rpc('save_ad_campaign', creative);
  equal([unchanged.review_status, unchanged.reviewed_at, unchanged.review_note, unchanged.updated_at, unchanged.creative_revision], [approved.review_status, approved.reviewed_at, approved.review_note, approved.updated_at, 1], 'An unchanged save preserves approval and revision.');
  const edited = await rpc('save_ad_campaign', [creative[0], `${creative[1]}!`, creative[2], creative[3]]);
  equal([edited.review_status, edited.review_note, edited.reviewed_at, edited.creative_revision], ['pending', null, null, 2], 'A creative change requires review again and increments the creative revision.');
  await as('authenticated', ids.founder);
  await fails(() => rpc('review_ad_campaign', [firstCampaign.id, 'approved', 'Approval of a stale queue entry.', 1]), '40001');
  await fails(() => rpc('review_ad_campaign', [firstCampaign.id, 'rejected', 'Rejection of a stale queue entry.', 1]), '40001');
  equal((await rpc('ad_review_queue')).find(ad => ad.id === firstCampaign.id).review_status, 'pending', 'A review loaded before the edit cannot approve unseen changes.');
  equal(await candidates(), [], 'Unpaid approved and paid-less pending ads are not candidates.');

  // A JWT body claiming service_role is insufficient even if a function grant
  // is accidentally broadened; the actual database role is rechecked.
  await as('postgres');
  await db.exec('grant execute on function coinxchange_private.ad_public_candidates() to authenticated');
  await as('authenticated', ids.first);
  await db.query("select set_config('request.jwt.claims', $1, false)", [JSON.stringify({ sub: ids.first, role: 'service_role' })]);
  await fails('select coinxchange_private.ad_public_candidates()');
  await as('postgres');
  await db.exec('revoke execute on function coinxchange_private.ad_public_candidates() from authenticated');

  await as('service_role');
  for (const table of tables) await fails(`select * from coinxchange_private.${table}`);
  await fails(() => rpc('advertiser_dashboard'));
  await fails(() => rpc('ad_billing_context', [ids.unverified]), '22023');
  await fails(() => rpc('ad_set_customer', [ids.deleted, 'cus_deleted']), '22023');
  equal(await rpc('ad_set_customer', [ids.first, 'cus_first']), 'cus_first');
  equal(await rpc('ad_set_customer', [ids.first, 'cus_first']), 'cus_first', 'Customer association is idempotent.');
  await fails(() => rpc('ad_set_customer', [ids.first, 'cus_replacement']), '22023');
  await fails(() => rpc('ad_set_customer', [ids.second, 'cus_first']), '23505');
  equal(await rpc('ad_set_customer', [ids.second, 'cus_second']), 'cus_second');
  const context = await rpc('ad_billing_context', [ids.first]);
  equal([context.campaign.id, context.customer_id, context.subscription_id, context.status, context.paid_through], [firstCampaign.id, 'cus_first', null, 'not_started', null]);

  equal(await rpc('ad_checkout_lock', [ids.first, 'lease-a', false]), true);
  equal(await rpc('ad_checkout_lock', [ids.first, 'lease-a', false]), true, 'The same nonce can renew its lease.');
  equal(await rpc('ad_checkout_lock', [ids.first, 'lease-b', false]), false, 'A different checkout cannot acquire a live lease.');
  equal(await rpc('ad_checkout_lock', [ids.first, 'lease-b', true]), false, 'A different nonce cannot release the lease.');
  equal(await rpc('ad_checkout_lock', [ids.first, 'lease-a', true]), true);
  equal(await rpc('ad_checkout_lock', [ids.first, 'lease-b', false]), true);
  await as('postgres');
  await db.query("update coinxchange_private.ad_customers set checkout_locked_until=now()-interval '1 second' where owner_id=$1", [ids.first]);
  await as('service_role');
  equal(await rpc('ad_checkout_lock', [ids.first, 'lease-c', false]), true, 'An expired lease can be acquired without waiting.');
  equal(await rpc('ad_checkout_lock', [ids.first, 'lease-b', true]), false, 'The former owner cannot release a newer lease.');
  await fails(() => rpc('ad_checkout_lock', [ids.first, '', false]), '22023');
  await fails(() => rpc('ad_checkout_lock', [ids.first, 'lease-c', null]), '22023');
  await fails(() => rpc('ad_checkout_lock', ['00000000-0000-4000-8000-999999999999', 'missing', false]), '22023');
  equal(await rpc('ad_checkout_lock', [ids.first, 'lease-c', true]), true);
  for (const owner of [ids.unverified, ids.anonymous, ids.deleted]) {
    equal(await rpc('ad_checkout_lock', [owner, 'webhook-cancellation', false]), true, 'Service cancellation work can acquire a lease after account eligibility changes.');
    equal(await rpc('ad_checkout_lock', [owner, 'webhook-cancellation', true]), true);
    await fails(() => rpc('ad_billing_context', [owner]), '22023', 'Cancellation leases do not grant eligibility to create Checkout.');
  }

  // Event insertion and subscription update are a single transaction. A bad
  // association cannot consume the event ID or transfer another owner's ad.
  await fails(() => sync({ id: 'evt_atomic_retry', created: 2000, campaign: secondCampaign.id }), '22023');
  await fails(() => sync({ id: 'evt_atomic_retry', created: 2000, customer: 'cus_second' }), '22023');
  equal(await sync({ id: 'evt_atomic_retry', created: 2000 }), true);
  equal(await sync({ id: 'evt_atomic_retry', created: 2000 }), false, 'Duplicate webhook events are ignored.');
  equal(await candidates(), [], 'Payment cannot bypass creative review.');
  await approve(firstCampaign.id);
  let publicAds = await candidates();
  equal(publicAds.length, 1);
  equal(Object.keys(publicAds[0]).sort(), ['id', 'business_name', 'headline', 'body', 'destination_url', 'tier'].sort(), 'Public data omits owners, billing, reviews, and metrics.');
  equal(publicAds[0].id, firstCampaign.id);
  equal(await sync({ created: 1999, status: 'past_due' }), false, 'An older webhook cannot overwrite the current state.');
  equal((await rpc('ad_billing_context', [ids.first])).status, 'active');
  equal(await sync({ created: 2001, paidUntil: null, cancelAtEnd: true }), true);
  equal(new Date((await rpc('ad_billing_context', [ids.first])).paid_through).getTime(), new Date(paidUntil).getTime(), 'A status-only event preserves payment evidence on the same subscription.');
  await as('authenticated', ids.first);
  const beforePause = (await rpc('advertiser_dashboard')).billing;
  const paused = await rpc('set_ad_paused', [true]);
  equal([paused.is_paused, paused.creative_revision, paused.review_status], [true, 2, 'approved'], 'Pause changes preserve the reviewed creative revision.');
  equal((await rpc('advertiser_dashboard')).billing, beforePause, 'Pausing ad delivery does not alter billing.');
  equal(await candidates(), []);
  equal(await rpc('ad_record_event', [firstCampaign.id, 'paused', 'impression']), false);
  await as('authenticated', ids.first);
  await rpc('set_ad_paused', [false]);
  equal((await candidates()).length, 1);

  for (const [index, status] of ['past_due', 'unpaid', 'paused', 'trialing', 'incomplete'].entries()) {
    equal(await sync({ created: 2010 + index, status }), true);
    equal(await candidates(), [], `${status} never qualifies even with a future paid-through date.`);
    equal(await rpc('ad_record_event', [firstCampaign.id, `status-${status}`, 'impression']), false);
    await fails(() => sync({ id: `evt_blocked_replacement_${status}`, subscription: 'sub_blocked', created: 2010 + index }), '55000', `${status} cannot be replaced before terminal cancellation synchronizes.`);
    await as('postgres');
    equal((await db.query('select event_id from coinxchange_private.ad_billing_events where event_id=$1', [`evt_blocked_replacement_${status}`])).rows, [], 'The rejected replacement remains retryable.');
    await fails(() => db.query('delete from auth.users where id=$1', [ids.first]), '55000', `Account deletion cannot leave a ${status} subscription charging.`);
    await fails(() => db.query('update auth.users set deleted_at=now() where id=$1', [ids.first]), '55000', `Soft deletion cannot leave a ${status} subscription charging.`);
    await as('service_role');
  }
  equal(await sync({ created: 2020 }), true);
  equal(await sync({ owner: ids.second, campaign: secondCampaign.id, customer: 'cus_second', subscription: 'sub_second', created: 2020, paidUntil: null }), true);
  equal((await candidates()).map(ad => ad.id), [firstCampaign.id], 'Active without verified payment is still ineligible.');
  equal(await rpc('ad_record_event', [secondCampaign.id, 'unpaid', 'impression']), false);
  await fails(() => sync({ owner: ids.second, campaign: secondCampaign.id, customer: 'cus_second', subscription: 'sub_first', created: 2021 }), '22023');
  await fails(() => sync({ created: 2021, status: 'unknown' }), '22023');
  await fails(() => sync({ created: 2021, paidUntil: 'infinity' }), '22023');

  // Terminal cancellation is irreversible for that subscription ID. A later
  // purchase has its own payment evidence, and old history cannot replace it.
  await fails(() => sync({ id: 'evt_replacement_retry', subscription: 'sub_first_new', created: 2030, paidUntil: null }), '55000', 'A replacement arriving before cancellation must retry.');
  await as('postgres');
  equal((await db.query("select event_id from coinxchange_private.ad_billing_events where event_id='evt_replacement_retry'")).rows, [], 'The retryable exception rolls back dedupe.');
  equal((await db.query("select subscription_id from coinxchange_private.ad_subscriptions where subscription_id='sub_first_new'")).rows, [], 'The retryable exception also rolls back replacement state.');
  await as('service_role');
  equal(await sync({ created: 2030, status: 'canceled', paidUntil: null }), true);
  equal(await candidates(), []);
  equal(await sync({ created: 2031 }), false, 'A canceled subscription ID cannot reactivate.');
  equal((await rpc('ad_billing_context', [ids.first])).status, 'canceled');
  equal(await sync({ id: 'evt_replacement_retry', subscription: 'sub_first_new', created: 2030, paidUntil: null }), true, 'A replacement can retry and promote when cancellation has the same event-created second.');
  equal(await sync({ id: 'evt_replacement_retry', subscription: 'sub_first_new', created: 2030, paidUntil: null }), false, 'A successful replacement retry is then deduplicated.');
  equal((await rpc('ad_billing_context', [ids.first])).subscription_id, 'sub_first_new');
  equal((await rpc('ad_billing_context', [ids.first])).paid_through, null, 'New subscriptions do not inherit paid-through dates.');
  equal(await candidates(), []);
  equal(await sync({ subscription: 'sub_first_new', created: 2041 }), true);
  equal((await candidates()).length, 1);
  equal(await sync({ subscription: 'sub_first', created: 2050, status: 'canceled' }), true);
  equal((await rpc('ad_billing_context', [ids.first])).subscription_id, 'sub_first_new', 'Late historical cancellation cannot replace a live new subscription.');
  equal(await sync({ subscription: 'sub_first_new', created: 2060, status: 'canceled' }), true);
  equal(await sync({ subscription: 'sub_first', created: 2070, status: 'canceled' }), true);
  equal((await rpc('ad_billing_context', [ids.first])).subscription_id, 'sub_first_new', 'Superseded history cannot replace a canceled current subscription either.');
  equal(await sync({ subscription: 'sub_final', created: 2080 }), true);
  equal((await candidates()).length, 1);

  // Neither revocation nor a creative edit may continue producing metrics.
  await as('authenticated', ids.founder);
  await rpc('review_ad_campaign', [firstCampaign.id, 'rejected', 'Destination needs clarification.', 2]);
  equal(await candidates(), []);
  equal(await rpc('ad_record_event', [firstCampaign.id, 'rejected', 'impression']), false);
  await approve(firstCampaign.id);
  await as('postgres');
  await db.query("update coinxchange_private.ad_subscriptions set paid_through=now()-interval '1 second' where subscription_id='sub_final'");
  equal(await candidates(), []);
  equal(await rpc('ad_record_event', [firstCampaign.id, 'expired-payment', 'impression']), false);
  equal(await sync({ subscription: 'sub_final', created: 2081 }), true);
  await as('postgres');
  await db.query('update auth.users set email_confirmed_at=null where id=$1', [ids.first]);
  equal(await candidates(), [], 'A user whose email verification is revoked cannot deliver ads.');
  equal(await rpc('ad_record_event', [firstCampaign.id, 'unverified-owner', 'click']), false);
  await as('postgres');
  await db.query('update auth.users set email_confirmed_at=now() where id=$1', [ids.first]);

  await as('service_role');
  equal(await rpc('ad_record_event', [firstCampaign.id, 'render-a', 'impression']), true);
  equal(await rpc('ad_record_event', [firstCampaign.id, 'render-a', 'impression']), false, 'An impression nonce counts once.');
  equal(await rpc('ad_record_event', [firstCampaign.id, 'render-a', 'click']), true, 'The same signed render can also produce one click.');
  equal(await rpc('ad_record_event', [firstCampaign.id, 'render-a', 'click']), false);
  equal(await rpc('ad_record_event', [ids.empty, 'missing', 'impression']), false);
  await fails(() => rpc('ad_record_event', [firstCampaign.id, '', 'impression']), '22023');
  await fails(() => rpc('ad_record_event', [firstCampaign.id, 'x'.repeat(129), 'impression']), '22023');
  await fails(() => rpc('ad_record_event', [firstCampaign.id, 'render-a', 'view']), '22023');

  await as('postgres');
  await db.query(`insert into coinxchange_private.ad_event_nonces(campaign_id,nonce,kind,recorded_at) values
    ($1,'still-protected','impression',now()-interval '30 minutes'),
    ($1,'old-expired','impression',now()-interval '2 days')`, [firstCampaign.id]);
  await as('service_role');
  equal(await rpc('ad_record_event', [firstCampaign.id, 'still-protected', 'impression']), false, 'Dedupe outlives the signed-token validity window.');
  equal(await rpc('ad_record_event', [firstCampaign.id, 'render-b', 'impression']), true);
  await as('postgres');
  equal((await db.query("select nonce from coinxchange_private.ad_event_nonces where nonce='old-expired'")).rows, [], 'Expired dedupe rows are pruned.');
  equal((await db.query("select nonce from coinxchange_private.ad_event_nonces where nonce='still-protected'")).rows.length, 1);
  await db.query(`insert into coinxchange_private.ad_daily_metrics(campaign_id,day,impressions,clicks) values
    ($1, (now() at time zone 'UTC')::date-29, 4, 2),
    ($1, (now() at time zone 'UTC')::date-30, 900, 900),
    ($1, (now() at time zone 'UTC')::date+1, 800, 800),
    ($2, (now() at time zone 'UTC')::date, 700, 700)`, [firstCampaign.id, secondCampaign.id]);
  await db.exec("set timezone='Pacific/Kiritimati'");
  await as('authenticated', ids.first);
  const dashboard = await rpc('advertiser_dashboard');
  equal([dashboard.metrics.impressions, dashboard.metrics.clicks, dashboard.metrics.daily.length], [6, 3, 30], 'Metrics include only this advertiser and the last 30 UTC dates.');
  equal(dashboard.metrics.daily.at(-1), { day: dates.today, impressions: 2, clicks: 1 });
  equal([dashboard.metrics.daily[0].impressions, dashboard.metrics.daily[0].clicks], [4, 2]);
  equal(dashboard.metrics.daily[1].impressions, 0, 'Days without activity are zero-filled.');
  equal(dashboard.billing.status, 'active');
  await as('authenticated', ids.second);
  equal((await rpc('advertiser_dashboard')).metrics.impressions, 700, 'Owners see only their own aggregates.');

  // A bounded candidate set exposes only approved eligible creatives, even
  // when more advertisers exist than the serving endpoint needs at once.
  await as('postgres');
  await db.exec(`
    do $$
    declare n integer; owner uuid; campaign uuid;
    begin
      for n in 101..125 loop
        owner := ('00000000-0000-4000-8000-' || lpad(n::text,12,'0'))::uuid;
        insert into auth.users(id,email,created_at,email_confirmed_at)
          values(owner,'advertiser-' || n || '@example.test',now(),now());
        insert into coinxchange_private.ad_campaigns(owner_id,business_name,headline,body,destination_url,review_status)
          values(owner,'Local fixture','Fixture headline','Fixture body','https://example.test/','approved') returning id into campaign;
        insert into coinxchange_private.ad_customers(owner_id,customer_id) values(owner,'cus_fixture_' || n);
        insert into coinxchange_private.ad_subscriptions(subscription_id,owner_id,campaign_id,customer_id,price_id,status,paid_through,last_event_created)
          values('sub_fixture_' || n,owner,campaign,'cus_fixture_' || n,'price_configured_test','active',now()+interval '1 day',1);
        update coinxchange_private.ad_customers set current_subscription_id='sub_fixture_' || n where owner_id=owner;
      end loop;
    end;
    $$;
  `);
  publicAds = await candidates();
  equal(publicAds.length, 20, 'The serving RPC is bounded to 20 candidates.');
  ok(publicAds.every(ad => Object.keys(ad).sort().join(',') === 'body,business_name,destination_url,headline,id,tier'));
  const sampledCampaigns = new Set();
  for (const seed of [0.1, 0.3, 0.6, 0.8]) {
    await db.query('select setseed($1)', [seed]);
    const sample = await candidates();
    equal(sample.length, 20);
    for (const campaign of sample) sampledCampaigns.add(campaign.id);
  }
  ok(sampledCampaigns.size > 20, 'Sampling before the limit gives campaigns outside the first 20 UUIDs a chance to be served.');

  // A fresh service-reconciled tier controls the report; daily history is not
  // rewritten or exposed to Bronze. A stale redelivery cannot change its tier.
  await as('postgres');
  await db.exec("update coinxchange_private.ad_campaigns set is_paused=true where business_name='Local fixture'");
  const tierEvent = ['evt_tier_bronze', 2500, ids.second, secondCampaign.id, 'sub_second',
    'cus_second', 'price_configured_test', 'active', periodEnd, false, paidUntil, 'bronze'];
  await as('authenticated', ids.second);
  await fails(() => rpc('ad_sync_subscription_tier', tierEvent));
  const historical = (await rpc('advertiser_dashboard')).metrics;
  await as('service_role');
  await fails(() => rpc('ad_sync_subscription_tier', [...tierEvent.slice(0, -1), 'unknown']), '22023');
  equal(await rpc('ad_sync_subscription_tier', tierEvent), true);
  equal(await rpc('ad_sync_subscription_tier', [...tierEvent.slice(0, -1), 'gold']), false);
  await as('authenticated', ids.second);
  const bronzeReport = await rpc('advertiser_dashboard');
  equal(bronzeReport.billing.tier, 'bronze');
  equal(bronzeReport.metrics, { ...historical, daily: [] });
  await as('service_role');
  equal(await rpc('ad_sync_subscription_tier', ['evt_tier_silver', 2501, ...tierEvent.slice(2, -1), 'silver']), true);
  equal((await candidates()).find(ad => ad.id === secondCampaign.id).tier, 'silver');
  await as('authenticated', ids.second);
  equal((await rpc('advertiser_dashboard')).metrics, historical, 'Tier views preserve old aggregate totals and daily history.');

  // Billing remains cancelable after verification is revoked. Hard and soft
  // deletion require operator cleanup even after every subscription is terminal:
  // an external Checkout session may still be payable after its lease expires.
  await as('postgres');
  await fails(() => db.query('delete from auth.users where id=$1', [ids.second]), '55000', 'An active advertiser cannot delete its account while billing continues.');
  await fails(() => db.query('update auth.users set deleted_at=now() where id=$1', [ids.second]), '55000', 'An active advertiser cannot soft-delete its account while billing continues.');
  equal((await db.query('select deleted_at from auth.users where id=$1', [ids.second])).rows[0].deleted_at, null);
  await as('service_role');
  const secondSubscription = { owner: ids.second, campaign: secondCampaign.id, customer: 'cus_second', subscription: 'sub_second' };
  equal(await sync({ ...secondSubscription, created: 3000, status: 'incomplete_expired', paidUntil: null }), true);
  equal(await sync({ ...secondSubscription, created: 3001 }), false, 'An incomplete-expired subscription cannot reactivate.');
  const secondReplacement = { ...secondSubscription, subscription: 'sub_second_new' };
  equal(await sync({ ...secondReplacement, id: 'evt_equal_second_after_terminal', created: 3000 }), true, 'A replacement arriving after terminal state promotes even within the same event-created second.');
  equal(await sync({ ...secondReplacement, id: 'evt_equal_second_after_terminal', created: 3000 }), false);
  equal((await rpc('ad_billing_context', [ids.second])).subscription_id, 'sub_second_new');
  await as('postgres');
  await db.query('update auth.users set email_confirmed_at=null where id=$1', [ids.second]);
  await as('service_role');
  equal(await rpc('ad_checkout_lock', [ids.second, 'cancellation-after-revocation', false]), true);
  await fails(() => rpc('ad_billing_context', [ids.second]), '22023', 'Revoked verification blocks Checkout without blocking cancellation synchronization.');
  equal(await sync({ ...secondReplacement, created: 3010, status: 'canceled', paidUntil: null }), true);
  await as('postgres');
  await fails(() => db.query('delete from auth.users where id=$1', [ids.second]), '55000', 'Account deletion also waits for a live billing lease after cancellation.');
  await fails(() => db.query('update auth.users set deleted_at=now() where id=$1', [ids.second]), '55000');
  await as('service_role');
  equal(await rpc('ad_checkout_lock', [ids.second, 'cancellation-after-revocation', true]), true);
  await as('postgres');
  await fails(() => db.query('delete from auth.users where id=$1', [ids.second]), '55000', 'Canceled billing still requires operator cleanup of external Checkout sessions.');
  await fails(() => db.query('update auth.users set deleted_at=now() where id=$1', [ids.second]), '55000');
  // Simulate privileged cleanup after Stripe sessions are expired and all
  // subscriptions are confirmed terminal. No public RPC grants this operation.
  await db.query('delete from coinxchange_private.ad_customers where owner_id=$1', [ids.second]);
  await db.query('update auth.users set deleted_at=now() where id=$1', [ids.second]);
  ok((await db.query('select deleted_at from auth.users where id=$1', [ids.second])).rows[0].deleted_at, 'An advertiser can soft-delete after privileged billing cleanup.');
  await db.query('delete from auth.users where id=$1', [ids.second]);
  equal((await db.query('select id from coinxchange_private.ad_campaigns where owner_id=$1', [ids.second])).rows, []);
  equal((await db.query('select owner_id from coinxchange_private.ad_customers where owner_id=$1', [ids.second])).rows, []);
  equal((await db.query('select subscription_id from coinxchange_private.ad_subscriptions where owner_id=$1', [ids.second])).rows, []);
  equal((await db.query('select event_id from coinxchange_private.ad_billing_events where owner_id=$1', [ids.second])).rows, []);
  equal((await db.query('select day from coinxchange_private.ad_daily_metrics where campaign_id=$1', [secondCampaign.id])).rows, [], 'Account deletion after cancellation cascades private advertiser data.');

  // A previously soft-deleted account from before this guard can still finish
  // cancellation. It cannot resume advertising or open a new Checkout.
  const previouslyDeleted = (await db.query(`insert into coinxchange_private.ad_campaigns
    (owner_id,business_name,headline,body,destination_url) values($1,$2,$3,$4,$5) returning id`, [ids.deleted, ...creative])).rows[0];
  await db.query('update coinxchange_private.ad_customers set customer_id=$2 where owner_id=$1', [ids.deleted, 'cus_previously_deleted']);
  await as('service_role');
  equal(await rpc('ad_checkout_lock', [ids.deleted, 'late-cancel-after-soft-delete', false]), true, 'A service webhook can still acquire the owner lease after an earlier soft deletion.');
  equal(await sync({ owner: ids.deleted, campaign: previouslyDeleted.id, customer: 'cus_previously_deleted', subscription: 'sub_previously_deleted', created: 3100, status: 'canceled', paidUntil: null }), true);
  equal(await rpc('ad_checkout_lock', [ids.deleted, 'late-cancel-after-soft-delete', true]), true);
  await fails(() => rpc('ad_billing_context', [ids.deleted]), '22023');

  // A customer-only row protects a long-lived external Checkout session before
  // any subscription exists, both after lease expiry and after explicit release.
  await as('service_role');
  equal(await rpc('ad_checkout_lock', [ids.empty, 'checkout-before-subscription', false]), true);
  await as('postgres');
  await fails(() => db.query('delete from auth.users where id=$1', [ids.empty]), '55000');
  await fails(() => db.query('update auth.users set deleted_at=now() where id=$1', [ids.empty]), '55000');
  await as('service_role');
  equal(await rpc('ad_set_customer', [ids.empty, 'cus_checkout_still_open']), 'cus_checkout_still_open');
  await as('postgres');
  await db.query("update coinxchange_private.ad_customers set checkout_locked_until=now()-interval '61 seconds' where owner_id=$1", [ids.empty]);
  equal((await db.query('select subscription_id from coinxchange_private.ad_subscriptions where owner_id=$1', [ids.empty])).rows, []);
  await assert.rejects(db.query('delete from auth.users where id=$1', [ids.empty]), error => error.code === '55000' && error.message.includes('expire open Checkout sessions'));
  checks += 1;
  await fails(() => db.query('update auth.users set deleted_at=now() where id=$1', [ids.empty]), '55000', 'An expired lease cannot bypass cleanup of a customer with an open Checkout.');
  await as('service_role');
  equal(await rpc('ad_checkout_lock', [ids.empty, 'checkout-before-subscription', true]), true);
  await as('postgres');
  await fails(() => db.query('delete from auth.users where id=$1', [ids.empty]), '55000', 'Releasing a lease cannot delete an owner while Checkout remains payable.');
  await fails(() => db.query('update auth.users set deleted_at=now() where id=$1', [ids.empty]), '55000');
  await db.query('delete from coinxchange_private.ad_customers where owner_id=$1', [ids.empty]);
  await db.query('delete from auth.users where id=$1', [ids.empty]);
  equal((await db.query('select id from auth.users where id=$1', [ids.empty])).rows, []);

  console.log(`PASS: ${checks} advertising SQL checks (owner isolation, verified founders, stale-review rejection, narrow RPC grants, atomic checkout leases, account deletion guards, fair bounded serving, payment and review gates, webhook dedupe/order/cancellation, event dedupe, and UTC metrics).`);
} finally {
  await db.close();
}
