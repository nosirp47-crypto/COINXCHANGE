create table public.community_posts (
id uuid primary key default gen_random_uuid(),
author_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
body text not null check (char_length(btrim(body)) between 1 and 2000),
created_at timestamptz not null default now()
);
create table public.community_replies (
id uuid primary key default gen_random_uuid(),
post_id uuid not null references public.community_posts(id) on delete cascade,
author_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
body text not null check (char_length(btrim(body)) between 1 and 1000),
created_at timestamptz not null default now()
);
create table public.community_likes (
post_id uuid not null references public.community_posts(id) on delete cascade,
author_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
created_at timestamptz not null default now(),
primary key(post_id, author_id)
);
create index community_posts_created_idx on public.community_posts(created_at desc,id);
create index community_posts_author_idx on public.community_posts(author_id);
create index community_replies_post_idx on public.community_replies(post_id,created_at);
create index community_replies_author_idx on public.community_replies(author_id);
create index community_likes_author_idx on public.community_likes(author_id);
alter table public.community_posts enable row level security;
alter table public.community_replies enable row level security;
alter table public.community_likes enable row level security;
revoke all on public.community_posts,public.community_replies,public.community_likes from public,anon,authenticated;
grant select,delete on public.community_posts,public.community_replies,public.community_likes to authenticated;
grant insert(body) on public.community_posts to authenticated;
grant insert(post_id,body) on public.community_replies to authenticated;
grant insert(post_id) on public.community_likes to authenticated;
create policy member_read on public.community_posts for select to authenticated using ((select auth.uid()) is not null and (select auth.jwt()->>'is_anonymous') = 'false');
create policy own_insert on public.community_posts for insert to authenticated with check (author_id=(select auth.uid()) and (select auth.jwt()->>'is_anonymous') = 'false');
create policy own_delete on public.community_posts for delete to authenticated using (author_id=(select auth.uid()) and (select auth.jwt()->>'is_anonymous') = 'false');
create policy member_read on public.community_replies for select to authenticated using ((select auth.uid()) is not null and (select auth.jwt()->>'is_anonymous') = 'false');
create policy own_insert on public.community_replies for insert to authenticated with check (author_id=(select auth.uid()) and (select auth.jwt()->>'is_anonymous') = 'false');
create policy own_delete on public.community_replies for delete to authenticated using (author_id=(select auth.uid()) and (select auth.jwt()->>'is_anonymous') = 'false');
create policy member_read on public.community_likes for select to authenticated using ((select auth.uid()) is not null and (select auth.jwt()->>'is_anonymous') = 'false');
create policy own_insert on public.community_likes for insert to authenticated with check (author_id=(select auth.uid()) and (select auth.jwt()->>'is_anonymous') = 'false');
create policy own_delete on public.community_likes for delete to authenticated using (author_id=(select auth.uid()) and (select auth.jwt()->>'is_anonymous') = 'false');
