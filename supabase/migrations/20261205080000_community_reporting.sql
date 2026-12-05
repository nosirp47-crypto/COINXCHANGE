
begin;
create schema if not exists coinxchange_private;
create table coinxchange_private.community_reviewers (
  user_id uuid primary key references auth.users(id) on delete cascade
);
create table coinxchange_private.community_reports (
  id uuid primary key default gen_random_uuid(),
  reporter_id uuid references auth.users(id) on delete set null,
  target_kind text not null check (target_kind in ('post','reply')),
  target_id uuid not null,
  post_id uuid not null,
  reason text not null check (reason in ('spam','abuse','misleading','other')),
  created_at timestamptz not null default now(),
  reviewed_at timestamptz,
  reviewer_id uuid references auth.users(id) on delete set null,
  outcome text check (outcome in ('kept','removed','already_removed')),
  unique (reporter_id,target_kind,target_id)
);
alter table coinxchange_private.community_reviewers enable row level security;
alter table coinxchange_private.community_reports enable row level security;
revoke all on coinxchange_private.community_reviewers, coinxchange_private.community_reports from public, anon, authenticated;
create index community_report_queue on coinxchange_private.community_reports (created_at,id) where reviewed_at is null;
create index community_report_rate on coinxchange_private.community_reports (reporter_id,created_at);
create or replace function public.community_submit_report(p_kind text,p_target uuid,p_reason text)
returns boolean language plpgsql security definer set search_path='' as $$
declare
  member uuid := auth.uid();
  parent_id uuid;
begin
  if member is null or (auth.jwt()->>'is_anonymous') is distinct from 'false' then
    raise exception 'Sign in to make a report.' using errcode='42501';
  end if;
  if p_kind is null or p_kind not in ('post','reply') or p_target is null
     or p_reason is null or p_reason not in ('spam','abuse','misleading','other') then
    raise exception 'Invalid report.' using errcode='22023';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(member::text, 12423));
  if exists (select 1 from coinxchange_private.community_reports
    where reporter_id=member and target_kind=p_kind and target_id=p_target) then return true; end if;
  if (select count(*) from coinxchange_private.community_reports where reporter_id=member
      and created_at > pg_catalog.now() - interval '1 hour') >= 10 then
    raise exception 'Report limit reached.' using errcode='22023';
  end if;
  if p_kind='post' then
    select id into parent_id from public.community_posts where id=p_target;
  else
    select post_id into parent_id from public.community_replies where id=p_target;
  end if;
  if parent_id is null then raise exception 'This item is no longer available.' using errcode='22023'; end if;
  insert into coinxchange_private.community_reports(reporter_id,target_kind,target_id,post_id,reason)
    values(member,p_kind,p_target,parent_id,p_reason);
  return true;
end;
$$;
create or replace function public.community_report_queue()
returns jsonb language plpgsql security definer stable set search_path='' as $$
begin
  if auth.uid() is null or (auth.jwt()->>'is_anonymous') is distinct from 'false'
    or not exists (select 1 from coinxchange_private.community_reviewers where user_id=auth.uid()) then
    raise exception 'Reviewer access required.' using errcode='42501';
  end if;
  return coalesce((select pg_catalog.jsonb_agg(pg_catalog.to_jsonb(q) order by q.created_at,q.id) from (
    select r.id,r.target_kind,r.reason,r.created_at,p.body as post_body,
      case when r.target_kind='reply' then a.body else p.body end as target_body
    from coinxchange_private.community_reports r
    left join public.community_posts p on p.id=r.post_id
    left join public.community_replies a on r.target_kind='reply' and a.id=r.target_id and a.post_id=r.post_id
    where r.reviewed_at is null order by r.created_at,r.id limit 50
  ) q),'[]'::jsonb);
end;
$$;
create or replace function public.community_resolve_report(p_report uuid,p_action text)
returns text language plpgsql security definer set search_path='' as $$
declare r coinxchange_private.community_reports%rowtype;
declare decision text;
begin
  if auth.uid() is null or (auth.jwt()->>'is_anonymous') is distinct from 'false'
    or not exists (select 1 from coinxchange_private.community_reviewers where user_id=auth.uid()) then
    raise exception 'Reviewer access required.' using errcode='42501';
  end if;
  if p_action is null or p_action not in ('keep','remove') then
    raise exception 'Invalid review action.' using errcode='22023';
  end if;
  select * into r from coinxchange_private.community_reports where id=p_report for update;
  if not found then raise exception 'Unknown report.' using errcode='22023'; end if;
  if r.reviewed_at is not null then return r.outcome; end if;
  if p_action='keep' then
    decision := 'kept';
  else
    if r.target_kind='reply' then
      delete from public.community_replies where id=r.target_id and post_id=r.post_id;
    else
      delete from public.community_posts where id=r.target_id and id=r.post_id;
    end if;
    decision := case when found then 'removed' else 'already_removed' end;
  end if;
  update coinxchange_private.community_reports set reviewed_at=pg_catalog.now(),
    reviewer_id=auth.uid(),outcome=decision where id=r.id;
  return decision;
end;
$$;
revoke all on function public.community_submit_report(text,uuid,text), public.community_report_queue(),
  public.community_resolve_report(uuid,text) from public, anon, authenticated;
grant execute on function public.community_submit_report(text,uuid,text), public.community_report_queue(),
  public.community_resolve_report(uuid,text) to authenticated;
commit;
