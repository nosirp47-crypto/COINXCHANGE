-- Additive sandbox tier benefits. Existing rows and metrics are not backfilled
-- with a guessed plan. A fresh, reconciled subscription event assigns its tier.
alter table coinxchange_private.ad_subscriptions add column tier text
  check (tier is null or tier in ('bronze','silver','gold'));

create function coinxchange_private.ad_sync_subscription_tier(p_event_id text,p_event_created bigint,p_owner_id uuid,p_campaign_id uuid,p_subscription_id text,p_customer_id text,p_price_id text,p_status text,p_current_period_end timestamptz,p_cancel_at_period_end boolean,p_paid_through timestamptz,p_tier text)
returns boolean language plpgsql security definer set search_path='' as $$
declare changed boolean;
begin
  perform coinxchange_private.ad_require_service();
  if p_tier is not null and p_tier not in ('bronze','silver','gold') then
    raise exception using errcode='22023',message='Invalid advertising tier.';
  end if;
  changed := coinxchange_private.ad_sync_subscription(p_event_id,p_event_created,p_owner_id,p_campaign_id,p_subscription_id,p_customer_id,p_price_id,p_status,p_current_period_end,p_cancel_at_period_end,p_paid_through);
  if changed then
    update coinxchange_private.ad_subscriptions
      set tier = case when p_tier is null and p_status in ('canceled','incomplete_expired')
        then tier else p_tier end
      where subscription_id=p_subscription_id and owner_id=p_owner_id and campaign_id=p_campaign_id;
  end if;
  return changed;
end;
$$;

create function public.ad_sync_subscription_tier(p_event_id text,p_event_created bigint,p_owner_id uuid,p_campaign_id uuid,p_subscription_id text,p_customer_id text,p_price_id text,p_status text,p_current_period_end timestamptz,p_cancel_at_period_end boolean,p_paid_through timestamptz,p_tier text)
returns boolean language sql security invoker set search_path='' as $$
  select coinxchange_private.ad_sync_subscription_tier(p_event_id,p_event_created,p_owner_id,p_campaign_id,p_subscription_id,p_customer_id,p_price_id,p_status,p_current_period_end,p_cancel_at_period_end,p_paid_through,p_tier);
$$;
revoke all on function coinxchange_private.ad_sync_subscription_tier(text,bigint,uuid,uuid,text,text,text,text,timestamptz,boolean,timestamptz,text),
  public.ad_sync_subscription_tier(text,bigint,uuid,uuid,text,text,text,text,timestamptz,boolean,timestamptz,text) from public, anon, authenticated;
grant execute on function coinxchange_private.ad_sync_subscription_tier(text,bigint,uuid,uuid,text,text,text,text,timestamptz,boolean,timestamptz,text),
  public.ad_sync_subscription_tier(text,bigint,uuid,uuid,text,text,text,text,timestamptz,boolean,timestamptz,text) to service_role;

create or replace function coinxchange_private.advertiser_dashboard()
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
      'paid_through',subscription.paid_through,'tier',subscription.tier),
    'metrics',case when subscription.tier='bronze'
      then jsonb_set(metrics,'{daily}','[]'::jsonb) else metrics end
  );
end;
$$;

create or replace function coinxchange_private.ad_public_candidates()
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  perform coinxchange_private.ad_require_service();
  return coalesce((select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
    'id',c.id,'business_name',c.business_name,'headline',c.headline,'body',c.body,'destination_url',c.destination_url,'tier',c.tier
  ) order by c.id) from (
    select a.*,s.tier from coinxchange_private.ad_campaigns a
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
