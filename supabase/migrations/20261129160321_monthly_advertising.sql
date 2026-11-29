-- One reviewed text advertisement per verified member. Billing and approximate,
-- nonbillable metrics are private and are changed only by trusted Edge handlers.
begin;

create table coinxchange_private.ad_campaigns (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null unique references auth.users(id) on delete cascade,
  business_name text not null check (char_length(business_name) between 1 and 80),
  headline text not null check (char_length(headline) between 1 and 100),
  body text not null check (char_length(body) between 1 and 240),
  destination_url text not null check (
    char_length(destination_url) between 1 and 2048
    and destination_url ~* '^https://[^[:space:]/?#@]+([/?#][^[:space:]]*)?$'
  ),
  review_status text not null default 'pending'
    check (review_status in ('pending', 'approved', 'rejected')),
  review_note text check (char_length(review_note) <= 1000),
  reviewed_at timestamptz,
  creative_revision bigint not null default 1 check (creative_revision >= 1),
  is_paused boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table coinxchange_private.ad_customers (
  owner_id uuid primary key references auth.users(id) on delete cascade,
  customer_id text unique check (char_length(customer_id) between 1 and 255),
  current_subscription_id text,
  checkout_nonce text,
  checkout_locked_until timestamptz,
  created_at timestamptz not null default now(),
  check ((checkout_nonce is null) = (checkout_locked_until is null))
);

-- Keep subscription history: a late event for a superseded or canceled
-- subscription must never restore delivery or replace the current subscription.
create table coinxchange_private.ad_subscriptions (
  subscription_id text primary key check (char_length(subscription_id) between 1 and 255),
  owner_id uuid not null references auth.users(id) on delete cascade,
  campaign_id uuid not null references coinxchange_private.ad_campaigns(id) on delete cascade,
  customer_id text not null references coinxchange_private.ad_customers(customer_id) on delete cascade,
  price_id text not null check (char_length(price_id) between 1 and 255),
  status text not null check (status in (
    'incomplete', 'incomplete_expired', 'trialing', 'active',
    'past_due', 'canceled', 'unpaid', 'paused'
  )),
  current_period_end timestamptz,
  cancel_at_period_end boolean not null default false,
  paid_through timestamptz,
  last_event_created bigint not null check (last_event_created >= 0),
  is_superseded boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index ad_subscriptions_owner_idx on coinxchange_private.ad_subscriptions(owner_id);
create index ad_subscriptions_campaign_idx on coinxchange_private.ad_subscriptions(campaign_id);
create index ad_subscriptions_customer_idx on coinxchange_private.ad_subscriptions(customer_id);
alter table coinxchange_private.ad_customers add constraint ad_current_subscription_fk
  foreign key (current_subscription_id) references coinxchange_private.ad_subscriptions(subscription_id)
  on delete set null;

create table coinxchange_private.ad_billing_events (
  event_id text primary key check (char_length(event_id) between 1 and 255),
  event_created bigint not null check (event_created >= 0),
  owner_id uuid not null references auth.users(id) on delete cascade,
  processed_at timestamptz not null default now()
);
create index ad_billing_events_owner_idx on coinxchange_private.ad_billing_events(owner_id);

-- A render nonce can produce one impression and one click. No IP address,
-- browser identifier, cookie, referrer, or visitor identity is retained.
create table coinxchange_private.ad_event_nonces (
  campaign_id uuid not null references coinxchange_private.ad_campaigns(id) on delete cascade,
  nonce text not null check (char_length(nonce) between 1 and 128),
  kind text not null check (kind in ('impression', 'click')),
  recorded_at timestamptz not null default now(),
  primary key (campaign_id, nonce, kind)
);
create index ad_event_nonces_retention_idx on coinxchange_private.ad_event_nonces(recorded_at);
create table coinxchange_private.ad_daily_metrics (
  campaign_id uuid not null references coinxchange_private.ad_campaigns(id) on delete cascade,
  day date not null,
  impressions bigint not null default 0 check (impressions >= 0),
  clicks bigint not null default 0 check (clicks >= 0),
  primary key (campaign_id, day)
);

alter table coinxchange_private.ad_campaigns enable row level security;
alter table coinxchange_private.ad_customers enable row level security;
alter table coinxchange_private.ad_subscriptions enable row level security;
alter table coinxchange_private.ad_billing_events enable row level security;
alter table coinxchange_private.ad_event_nonces enable row level security;
alter table coinxchange_private.ad_daily_metrics enable row level security;
revoke all on coinxchange_private.ad_campaigns, coinxchange_private.ad_customers,
  coinxchange_private.ad_subscriptions, coinxchange_private.ad_billing_events,
  coinxchange_private.ad_event_nonces, coinxchange_private.ad_daily_metrics
  from public, anon, authenticated, service_role;

create function coinxchange_private.ad_require_member()
returns uuid language plpgsql stable security definer set search_path = '' as $$
declare caller uuid := (select auth.uid());
begin
  if pg_catalog.current_setting('role', true) is distinct from 'authenticated'
     or caller is null or not exists (
       select 1 from auth.users u where u.id = caller
       and u.deleted_at is null and u.is_anonymous is not true
       and u.email_confirmed_at is not null
     ) then
    raise exception using errcode = '42501', message = 'A verified member account is required.';
  end if;
  return caller;
end;
$$;

create function coinxchange_private.ad_require_founder()
returns uuid language plpgsql stable security definer set search_path = '' as $$
declare caller uuid := coinxchange_private.ad_require_member();
begin
  if not exists (select 1 from coinxchange_private.founder_members f where f.user_id = caller) then
    raise exception using errcode = '42501', message = 'Founder access is required.';
  end if;
  return caller;
end;
$$;

create function coinxchange_private.ad_require_service()
returns void language plpgsql stable security definer set search_path = '' as $$
begin
  -- current_user becomes the function owner inside SECURITY DEFINER. The role
  -- GUC retains PostgREST's actual SET LOCAL ROLE; JWT JSON alone is not trusted.
  if pg_catalog.current_setting('role', true) is distinct from 'service_role' then
    raise exception using errcode = '42501', message = 'The advertising service role is required.';
  end if;
end;
$$;

create function coinxchange_private.ad_require_billable_owner(p_owner_id uuid)
returns void language plpgsql stable security definer set search_path = '' as $$
begin
  if p_owner_id is null or not exists (
    select 1 from auth.users u where u.id = p_owner_id and u.deleted_at is null
    and u.is_anonymous is not true and u.email_confirmed_at is not null
  ) then
    raise exception using errcode = '22023', message = 'A verified advertiser is required.';
  end if;
end;
$$;

create function coinxchange_private.ad_campaign_json(p_campaign coinxchange_private.ad_campaigns)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select case when p_campaign.id is null then null else pg_catalog.to_jsonb(p_campaign) end;
$$;

create function coinxchange_private.save_ad_campaign(
  p_business_name text, p_headline text, p_body text, p_destination_url text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  caller uuid := coinxchange_private.ad_require_member();
  saved coinxchange_private.ad_campaigns;
  clean_name text := pg_catalog.btrim(p_business_name);
  clean_headline text := pg_catalog.btrim(p_headline);
  clean_body text := pg_catalog.btrim(p_body);
  clean_url text := pg_catalog.btrim(p_destination_url);
begin
  if clean_name is null or char_length(clean_name) not between 1 and 80
    or clean_headline is null or char_length(clean_headline) not between 1 and 100
    or clean_body is null or char_length(clean_body) not between 1 and 240
    or clean_url is null or char_length(clean_url) not between 1 and 2048
    or clean_url !~* '^https://[^[:space:]/?#@]+([/?#][^[:space:]]*)?$' then
    raise exception using errcode = '22023', message = 'Enter valid advertisement text and an HTTPS destination.';
  end if;
  insert into coinxchange_private.ad_campaigns as old
    (owner_id, business_name, headline, body, destination_url)
  values (caller, clean_name, clean_headline, clean_body, clean_url)
  on conflict (owner_id) do update set
    business_name = excluded.business_name, headline = excluded.headline,
    body = excluded.body, destination_url = excluded.destination_url,
    creative_revision = case when (old.business_name,old.headline,old.body,old.destination_url)
      is distinct from (excluded.business_name,excluded.headline,excluded.body,excluded.destination_url)
      then old.creative_revision+1 else old.creative_revision end,
    review_status = case when (old.business_name,old.headline,old.body,old.destination_url)
      is distinct from (excluded.business_name,excluded.headline,excluded.body,excluded.destination_url)
      then 'pending' else old.review_status end,
    review_note = case when (old.business_name,old.headline,old.body,old.destination_url)
      is distinct from (excluded.business_name,excluded.headline,excluded.body,excluded.destination_url)
      then null else old.review_note end,
    reviewed_at = case when (old.business_name,old.headline,old.body,old.destination_url)
      is distinct from (excluded.business_name,excluded.headline,excluded.body,excluded.destination_url)
      then null else old.reviewed_at end,
    updated_at = case when (old.business_name,old.headline,old.body,old.destination_url)
      is distinct from (excluded.business_name,excluded.headline,excluded.body,excluded.destination_url)
      then pg_catalog.statement_timestamp() else old.updated_at end
  returning * into saved;
  return coinxchange_private.ad_campaign_json(saved);
end;
$$;

create function coinxchange_private.set_ad_paused(p_paused boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare caller uuid := coinxchange_private.ad_require_member(); saved coinxchange_private.ad_campaigns;
begin
  if p_paused is null then raise exception using errcode='22023', message='Choose whether to pause the advertisement.'; end if;
  update coinxchange_private.ad_campaigns set is_paused=p_paused,
    updated_at=case when is_paused is distinct from p_paused then pg_catalog.statement_timestamp() else updated_at end
    where owner_id=caller returning * into saved;
  if not found then raise exception using errcode='P0002', message='Create an advertisement first.'; end if;
  return coinxchange_private.ad_campaign_json(saved);
end;
$$;

create function coinxchange_private.advertiser_dashboard()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  caller uuid := coinxchange_private.ad_require_member();
  campaign coinxchange_private.ad_campaigns;
  subscription coinxchange_private.ad_subscriptions;
  today date := (pg_catalog.statement_timestamp() at time zone 'UTC')::date;
  metrics jsonb;
begin
  select * into campaign from coinxchange_private.ad_campaigns where owner_id=caller;
  select s.* into subscription from coinxchange_private.ad_customers c
    join coinxchange_private.ad_subscriptions s on s.subscription_id=c.current_subscription_id
    where c.owner_id=caller and s.owner_id=caller and s.campaign_id=campaign.id;
  select pg_catalog.jsonb_build_object(
    'impressions',coalesce(sum(d.impressions),0),'clicks',coalesce(sum(d.clicks),0),
    'daily',pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'day',today-29+n, 'impressions',coalesce(d.impressions,0),'clicks',coalesce(d.clicks,0)
    ) order by n)
  ) into metrics from pg_catalog.generate_series(0,29) n
    left join coinxchange_private.ad_daily_metrics d on d.campaign_id=campaign.id and d.day=today-29+n;
  return pg_catalog.jsonb_build_object(
    'campaign',coinxchange_private.ad_campaign_json(campaign),
    'billing',pg_catalog.jsonb_build_object('status',coalesce(subscription.status,'not_started'),
      'current_period_end',subscription.current_period_end,'cancel_at_period_end',coalesce(subscription.cancel_at_period_end,false),
      'paid_through',subscription.paid_through),
    'metrics',metrics
  );
end;
$$;

create function coinxchange_private.ad_review_queue()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform coinxchange_private.ad_require_founder();
  return coalesce((select pg_catalog.jsonb_agg(coinxchange_private.ad_campaign_json(c)
      order by (c.review_status='pending') desc,c.updated_at desc,c.id)
    from (select * from coinxchange_private.ad_campaigns
      order by (review_status='pending') desc,updated_at desc,id limit 100) c),'[]'::jsonb);
end;
$$;

create function coinxchange_private.review_ad_campaign(
  p_campaign_id uuid,p_decision text,p_review_note text,p_expected_creative_revision bigint
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare saved coinxchange_private.ad_campaigns; note text := nullif(pg_catalog.btrim(p_review_note),'');
begin
  perform coinxchange_private.ad_require_founder();
  if p_decision is null or p_decision not in ('approved','rejected') or char_length(note)>1000 then
    raise exception using errcode='22023',message='Choose approved or rejected and a review note of at most 1000 characters.';
  end if;
  if p_expected_creative_revision is null or p_expected_creative_revision<1 then
    raise exception using errcode='22023',message='The reviewed creative revision is required.';
  end if;
  select * into saved from coinxchange_private.ad_campaigns where id=p_campaign_id for update;
  if not found then raise exception using errcode='P0002',message='Advertisement not found.'; end if;
  if saved.creative_revision<>p_expected_creative_revision then
    raise exception using errcode='40001',message='Advertisement changed. Reload and review the latest creative.';
  end if;
  update coinxchange_private.ad_campaigns set review_status=p_decision,review_note=note,
    reviewed_at=pg_catalog.statement_timestamp(),updated_at=pg_catalog.statement_timestamp()
    where id=p_campaign_id returning * into saved;
  if not found then raise exception using errcode='P0002',message='Advertisement not found.'; end if;
  return coinxchange_private.ad_campaign_json(saved);
end;
$$;

create function coinxchange_private.ad_billing_context(p_owner_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare campaign coinxchange_private.ad_campaigns; customer coinxchange_private.ad_customers; subscription coinxchange_private.ad_subscriptions;
begin
  perform coinxchange_private.ad_require_service();
  perform coinxchange_private.ad_require_billable_owner(p_owner_id);
  select * into campaign from coinxchange_private.ad_campaigns where owner_id=p_owner_id;
  select * into customer from coinxchange_private.ad_customers where owner_id=p_owner_id;
  select * into subscription from coinxchange_private.ad_subscriptions where subscription_id=customer.current_subscription_id;
  return pg_catalog.jsonb_build_object('campaign',coinxchange_private.ad_campaign_json(campaign),
    'customer_id',customer.customer_id,'subscription_id',subscription.subscription_id,
    'status',coalesce(subscription.status,'not_started'),'paid_through',subscription.paid_through);
end;
$$;

create function coinxchange_private.ad_set_customer(p_owner_id uuid,p_customer_id text)
returns text language plpgsql security definer set search_path = '' as $$
declare existing coinxchange_private.ad_customers;
begin
  perform coinxchange_private.ad_require_service();
  perform coinxchange_private.ad_require_billable_owner(p_owner_id);
  if p_customer_id is null or char_length(p_customer_id) not between 1 and 255 or p_customer_id ~ '[[:space:]]' then
    raise exception using errcode='22023',message='A valid billing customer is required.';
  end if;
  insert into coinxchange_private.ad_customers(owner_id) values(p_owner_id) on conflict do nothing;
  select * into existing from coinxchange_private.ad_customers where owner_id=p_owner_id for update;
  if existing.customer_id is not null and existing.customer_id<>p_customer_id then
    raise exception using errcode='22023',message='The advertiser already has a different billing customer.';
  end if;
  update coinxchange_private.ad_customers set customer_id=p_customer_id where owner_id=p_owner_id;
  return p_customer_id;
end;
$$;

create function coinxchange_private.ad_checkout_lock(p_owner_id uuid,p_nonce text,p_release boolean default false)
returns boolean language plpgsql security definer set search_path = '' as $$
declare customer coinxchange_private.ad_customers; checked_at timestamptz;
begin
  perform coinxchange_private.ad_require_service();
  -- The same owner lease serializes Checkout and fresh webhook retrieval. A
  -- cancellation must still synchronize after email verification is revoked.
  -- Lock the auth row first so deletion cannot race a newly acquired lease.
  perform 1 from auth.users where id=p_owner_id for share;
  if not found then raise exception using errcode='22023',message='An existing advertiser account is required.'; end if;
  if p_nonce is null or char_length(p_nonce) not between 1 and 128 or p_release is null then
    raise exception using errcode='22023',message='A valid checkout nonce is required.';
  end if;
  insert into coinxchange_private.ad_customers(owner_id) values(p_owner_id) on conflict do nothing;
  select * into customer from coinxchange_private.ad_customers where owner_id=p_owner_id for update;
  checked_at := pg_catalog.clock_timestamp();
  if p_release then
    if customer.checkout_nonce is distinct from p_nonce then return false; end if;
    update coinxchange_private.ad_customers set checkout_nonce=null,checkout_locked_until=null where owner_id=p_owner_id;
    return true;
  end if;
  if customer.checkout_locked_until>checked_at and customer.checkout_nonce is distinct from p_nonce then return false; end if;
  update coinxchange_private.ad_customers set checkout_nonce=p_nonce,checkout_locked_until=checked_at+interval '60 seconds' where owner_id=p_owner_id;
  return true;
end;
$$;

create function coinxchange_private.ad_sync_subscription(
  p_event_id text,p_event_created bigint,p_owner_id uuid,p_campaign_id uuid,
  p_subscription_id text,p_customer_id text,p_price_id text,p_status text,
  p_current_period_end timestamptz,p_cancel_at_period_end boolean,p_paid_through timestamptz
)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  campaign coinxchange_private.ad_campaigns;
  customer coinxchange_private.ad_customers;
  previous coinxchange_private.ad_subscriptions;
  current_subscription coinxchange_private.ad_subscriptions;
  inserted_event text;
  make_current boolean;
begin
  perform coinxchange_private.ad_require_service();
  if p_event_id is null or char_length(p_event_id) not between 1 and 255
    or p_event_created is null or p_event_created<0
    or p_subscription_id is null or char_length(p_subscription_id) not between 1 and 255
    or p_customer_id is null or char_length(p_customer_id) not between 1 and 255
    or p_price_id is null or char_length(p_price_id) not between 1 and 255
    or p_status is null or p_status not in ('incomplete','incomplete_expired','trialing','active','past_due','canceled','unpaid','paused')
    or p_cancel_at_period_end is null
    or (p_current_period_end is not null and not pg_catalog.isfinite(p_current_period_end))
    or (p_paid_through is not null and not pg_catalog.isfinite(p_paid_through)) then
    raise exception using errcode='22023',message='Invalid subscription event.';
  end if;
  -- Match the deletion/lease lock order: owner first, campaign, then customer.
  perform 1 from auth.users where id=p_owner_id for share;
  if not found then raise exception using errcode='22023',message='An existing advertiser account is required.'; end if;
  select * into campaign from coinxchange_private.ad_campaigns where id=p_campaign_id for update;
  if campaign.id is null or campaign.owner_id is distinct from p_owner_id then
    raise exception using errcode='22023',message='Subscription campaign ownership does not match.';
  end if;
  select * into customer from coinxchange_private.ad_customers where owner_id=p_owner_id for update;
  if customer.customer_id is distinct from p_customer_id then
    raise exception using errcode='22023',message='Subscription customer does not match.';
  end if;
  insert into coinxchange_private.ad_billing_events(event_id,event_created,owner_id)
    values(p_event_id,p_event_created,p_owner_id) on conflict do nothing returning event_id into inserted_event;
  if inserted_event is null then return false; end if;
  select * into previous from coinxchange_private.ad_subscriptions where subscription_id=p_subscription_id for update;
  if previous.subscription_id is not null then
    if previous.owner_id is distinct from p_owner_id or previous.campaign_id is distinct from p_campaign_id
      or previous.customer_id is distinct from p_customer_id then
      raise exception using errcode='22023',message='Subscription ownership cannot change.';
    end if;
    if p_event_created<previous.last_event_created then return false; end if;
    if previous.status in ('canceled','incomplete_expired') and p_status<>previous.status then return false; end if;
  end if;
  select * into current_subscription from coinxchange_private.ad_subscriptions
    where subscription_id=customer.current_subscription_id for update;
  if customer.current_subscription_id is not null and customer.current_subscription_id<>p_subscription_id
    and current_subscription.status not in ('canceled','incomplete_expired')
    and not coalesce(previous.is_superseded,false) then
    -- Do not consume this event: a cancellation webhook may be in flight. The
    -- exception rolls back its dedupe insert so Stripe can safely retry it.
    raise exception using errcode='55000',message='The previous subscription must finish synchronizing before its replacement.';
  end if;
  make_current := customer.current_subscription_id is null or customer.current_subscription_id=p_subscription_id
    or (current_subscription.status in ('canceled','incomplete_expired')
      and p_event_created>=current_subscription.last_event_created and coalesce(previous.is_superseded,false)=false);
  insert into coinxchange_private.ad_subscriptions as old
    (subscription_id,owner_id,campaign_id,customer_id,price_id,status,current_period_end,cancel_at_period_end,paid_through,last_event_created)
    values(p_subscription_id,p_owner_id,p_campaign_id,p_customer_id,p_price_id,p_status,p_current_period_end,p_cancel_at_period_end,p_paid_through,p_event_created)
  on conflict(subscription_id) do update set price_id=excluded.price_id,status=excluded.status,
    current_period_end=coalesce(excluded.current_period_end,old.current_period_end),
    cancel_at_period_end=excluded.cancel_at_period_end,
    paid_through=greatest(old.paid_through,excluded.paid_through),
    last_event_created=excluded.last_event_created,updated_at=pg_catalog.statement_timestamp();
  if make_current then
    if customer.current_subscription_id is not null and customer.current_subscription_id<>p_subscription_id then
      update coinxchange_private.ad_subscriptions set is_superseded=true where subscription_id=customer.current_subscription_id;
    end if;
    update coinxchange_private.ad_customers set current_subscription_id=p_subscription_id where owner_id=p_owner_id;
  end if;
  return true;
end;
$$;

create function coinxchange_private.ad_public_candidates()
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  perform coinxchange_private.ad_require_service();
  return coalesce((select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
    'id',c.id,'business_name',c.business_name,'headline',c.headline,'body',c.body,'destination_url',c.destination_url
  ) order by c.id) from (
    select a.* from coinxchange_private.ad_campaigns a
    join coinxchange_private.ad_customers customer on customer.owner_id=a.owner_id
    join coinxchange_private.ad_subscriptions s on s.subscription_id=customer.current_subscription_id
      and s.owner_id=a.owner_id and s.campaign_id=a.id
    join auth.users u on u.id=a.owner_id
    where a.review_status='approved' and not a.is_paused and s.status='active'
      and s.paid_through>pg_catalog.statement_timestamp() and not s.is_superseded
      and u.deleted_at is null and u.is_anonymous is not true and u.email_confirmed_at is not null
    -- The initial inventory is small; sample before bounding the response so
    -- every eligible campaign can be served, regardless of its UUID ordering.
    order by pg_catalog.random() limit 20
  ) c),'[]'::jsonb);
end;
$$;

create function coinxchange_private.ad_guard_account_deletion()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  -- Hard and soft deletion hold the auth row lock. Checkout and subscription
  -- sync acquire a share lock first, making these checks atomic with both.
  -- A Checkout session can remain payable after the 60-second lease expires or
  -- is released, including before a subscription exists. Keep every customer
  -- link until an operator has expired all open Checkout sessions in Stripe,
  -- confirmed that all subscriptions are terminal, and removed this private
  -- billing link. There is deliberately no client RPC to bypass that cleanup.
  -- Cancellation and webhook synchronization remain available throughout.
  if exists (select 1 from coinxchange_private.ad_customers c where c.owner_id=old.id) then
    raise exception using errcode='55000',message='Advertising billing cleanup is required before account deletion. Contact an operator to expire open Checkout sessions and confirm all subscriptions have ended.';
  end if;
  if exists (select 1 from coinxchange_private.ad_subscriptions s where s.owner_id=old.id
      and s.status not in ('canceled','incomplete_expired')) then
    raise exception using errcode='55000',message='Cancel advertising billing and synchronize the cancellation before deleting this account.';
  end if;
  if tg_op='UPDATE' then return new; end if;
  return old;
end;
$$;
create trigger ad_guard_account_deletion before delete on auth.users
for each row execute function coinxchange_private.ad_guard_account_deletion();
create trigger ad_guard_account_soft_deletion before update of deleted_at on auth.users
for each row when (old.deleted_at is null and new.deleted_at is not null)
execute function coinxchange_private.ad_guard_account_deletion();

create function coinxchange_private.ad_record_event(p_campaign_id uuid,p_nonce text,p_kind text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare campaign coinxchange_private.ad_campaigns; inserted_nonce text; today date := (pg_catalog.statement_timestamp() at time zone 'UTC')::date;
begin
  perform coinxchange_private.ad_require_service();
  if p_nonce is null or char_length(p_nonce) not between 1 and 128 or p_kind is null or p_kind not in ('impression','click') then
    raise exception using errcode='22023',message='Invalid advertisement event.';
  end if;
  select * into campaign from coinxchange_private.ad_campaigns where id=p_campaign_id for share;
  if campaign.id is null or campaign.review_status<>'approved' or campaign.is_paused then return false; end if;
  if not exists (
    select 1 from coinxchange_private.ad_customers c
    join coinxchange_private.ad_subscriptions s on s.subscription_id=c.current_subscription_id
    join auth.users u on u.id=c.owner_id
    where c.owner_id=campaign.owner_id and s.owner_id=c.owner_id and s.campaign_id=campaign.id
      and s.status='active' and s.paid_through>pg_catalog.statement_timestamp() and not s.is_superseded
      and u.deleted_at is null and u.is_anonymous is not true and u.email_confirmed_at is not null
  ) then return false; end if;
  -- Edge tokens expire within 15 minutes. Retain dedupe entries for a full day;
  -- cleanup never makes a still-valid token count twice.
  delete from coinxchange_private.ad_event_nonces where campaign_id=p_campaign_id
    and recorded_at<pg_catalog.statement_timestamp()-interval '1 day';
  insert into coinxchange_private.ad_event_nonces(campaign_id,nonce,kind)
    values(p_campaign_id,p_nonce,p_kind) on conflict do nothing returning nonce into inserted_nonce;
  if inserted_nonce is null then return false; end if;
  insert into coinxchange_private.ad_daily_metrics as old(campaign_id,day,impressions,clicks)
    values(p_campaign_id,today,case when p_kind='impression' then 1 else 0 end,case when p_kind='click' then 1 else 0 end)
  on conflict(campaign_id,day) do update set impressions=old.impressions+excluded.impressions,clicks=old.clicks+excluded.clicks;
  return true;
end;
$$;

-- PostgREST exposes only invoker wrappers. Every implementation rechecks its
-- caller before using elevated privileges; private helper functions have no
-- client execute grants.
create function public.advertiser_dashboard() returns jsonb language sql stable security invoker set search_path='' as $$ select coinxchange_private.advertiser_dashboard(); $$;
create function public.save_ad_campaign(p_business_name text,p_headline text,p_body text,p_destination_url text) returns jsonb language sql security invoker set search_path='' as $$ select coinxchange_private.save_ad_campaign(p_business_name,p_headline,p_body,p_destination_url); $$;
create function public.set_ad_paused(p_paused boolean) returns jsonb language sql security invoker set search_path='' as $$ select coinxchange_private.set_ad_paused(p_paused); $$;
create function public.ad_review_queue() returns jsonb language sql stable security invoker set search_path='' as $$ select coinxchange_private.ad_review_queue(); $$;
create function public.review_ad_campaign(p_campaign_id uuid,p_decision text,p_review_note text,p_expected_creative_revision bigint) returns jsonb language sql security invoker set search_path='' as $$ select coinxchange_private.review_ad_campaign(p_campaign_id,p_decision,p_review_note,p_expected_creative_revision); $$;
create function public.ad_billing_context(p_owner_id uuid) returns jsonb language sql stable security invoker set search_path='' as $$ select coinxchange_private.ad_billing_context(p_owner_id); $$;
create function public.ad_set_customer(p_owner_id uuid,p_customer_id text) returns text language sql security invoker set search_path='' as $$ select coinxchange_private.ad_set_customer(p_owner_id,p_customer_id); $$;
create function public.ad_checkout_lock(p_owner_id uuid,p_nonce text,p_release boolean default false) returns boolean language sql security invoker set search_path='' as $$ select coinxchange_private.ad_checkout_lock(p_owner_id,p_nonce,p_release); $$;
create function public.ad_sync_subscription(p_event_id text,p_event_created bigint,p_owner_id uuid,p_campaign_id uuid,p_subscription_id text,p_customer_id text,p_price_id text,p_status text,p_current_period_end timestamptz,p_cancel_at_period_end boolean,p_paid_through timestamptz) returns boolean language sql security invoker set search_path='' as $$ select coinxchange_private.ad_sync_subscription(p_event_id,p_event_created,p_owner_id,p_campaign_id,p_subscription_id,p_customer_id,p_price_id,p_status,p_current_period_end,p_cancel_at_period_end,p_paid_through); $$;
create function public.ad_public_candidates() returns jsonb language sql security invoker set search_path='' as $$ select coinxchange_private.ad_public_candidates(); $$;
create function public.ad_record_event(p_campaign_id uuid,p_nonce text,p_kind text) returns boolean language sql security invoker set search_path='' as $$ select coinxchange_private.ad_record_event(p_campaign_id,p_nonce,p_kind); $$;

do $$
declare f record;
begin
  for f in select p.oid::regprocedure as signature from pg_catalog.pg_proc p
    join pg_catalog.pg_namespace n on n.oid=p.pronamespace
    where n.nspname in ('public','coinxchange_private') and p.proname in (
      'ad_require_member','ad_require_founder','ad_require_service','ad_require_billable_owner','ad_campaign_json','ad_guard_account_deletion',
      'advertiser_dashboard','save_ad_campaign','set_ad_paused','ad_review_queue','review_ad_campaign',
      'ad_billing_context','ad_set_customer','ad_checkout_lock','ad_sync_subscription','ad_public_candidates','ad_record_event'
    )
  loop
    execute pg_catalog.format('revoke all on function %s from public, anon, authenticated, service_role',f.signature);
  end loop;
end;
$$;
grant usage on schema coinxchange_private to authenticated,service_role;
grant execute on function coinxchange_private.advertiser_dashboard(),coinxchange_private.save_ad_campaign(text,text,text,text),
  coinxchange_private.set_ad_paused(boolean),coinxchange_private.ad_review_queue(),coinxchange_private.review_ad_campaign(uuid,text,text,bigint),
  public.advertiser_dashboard(),public.save_ad_campaign(text,text,text,text),public.set_ad_paused(boolean),
  public.ad_review_queue(),public.review_ad_campaign(uuid,text,text,bigint) to authenticated;
grant execute on function coinxchange_private.ad_billing_context(uuid),coinxchange_private.ad_set_customer(uuid,text),
  coinxchange_private.ad_checkout_lock(uuid,text,boolean),coinxchange_private.ad_sync_subscription(text,bigint,uuid,uuid,text,text,text,text,timestamptz,boolean,timestamptz),
  coinxchange_private.ad_public_candidates(),coinxchange_private.ad_record_event(uuid,text,text),
  public.ad_billing_context(uuid),public.ad_set_customer(uuid,text),public.ad_checkout_lock(uuid,text,boolean),
  public.ad_sync_subscription(text,bigint,uuid,uuid,text,text,text,text,timestamptz,boolean,timestamptz),
  public.ad_public_candidates(),public.ad_record_event(uuid,text,text) to service_role;

comment on table coinxchange_private.ad_daily_metrics is 'Approximate anonymous advertising metrics; not used for billing. Counts can be affected by blockers and replay limits.';
comment on function public.set_ad_paused(boolean) is 'Pauses advertisement delivery only; does not cancel or change the subscription.';
comment on function public.ad_sync_subscription(text,bigint,uuid,uuid,text,text,text,text,timestamptz,boolean,timestamptz) is 'Trusted webhook contract. A paid-through date is supplied only after verified payment evidence; null preserves it only on the same subscription.';
commit;
