import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

const db = new PGlite();
const owner = 'a0000000-0000-4000-8000-000000000001';
const member = 'a0000000-0000-4000-8000-000000000002';
try {
  await db.exec(`
    create role anon;
    create role authenticated;
    create schema auth;
    create table auth.users (id uuid primary key);
    insert into auth.users values ('${owner}'), ('${member}');
    create function auth.jwt() returns jsonb language sql stable
      as $$ select current_setting('request.jwt.claims')::jsonb $$;
    create function auth.uid() returns uuid language sql stable
      as $$ select (auth.jwt()->>'sub')::uuid $$;
    grant usage on schema auth to authenticated;
  `);
  await db.exec(await readFile(new URL('../supabase/migrations/20261201004720_shared_community_foundation.sql', import.meta.url), 'utf8'));
  async function memberClaims(id, anonymous = false) {
    await db.query("select set_config('request.jwt.claims',$1,false)", [JSON.stringify({ sub: id, is_anonymous: anonymous })]);
  }
  await db.exec('set role authenticated');
  await memberClaims(owner);
  const { rows: [{ id }] } = await db.query("insert into public.community_posts(body) values ('Test post') returning id");
  await memberClaims(member);
  assert.equal((await db.query('select body from public.community_posts where id=$1', [id])).rows[0].body, 'Test post');
  await db.query("insert into public.community_replies(post_id,body) values ($1,'Test reply')", [id]);
  await db.query('insert into public.community_likes(post_id) values ($1)', [id]);
  await assert.rejects(db.query('insert into public.community_likes(post_id) values ($1)', [id]), { code: '23505' });
  await assert.rejects(db.query('insert into public.community_posts(author_id,body) values ($1,$2)', [owner, 'Forged post']), { code: '42501' });
  assert.equal((await db.query('delete from public.community_posts where id=$1', [id])).affectedRows, 0);
  await memberClaims(owner);
  assert.equal((await db.query('select body from public.community_replies where post_id=$1', [id])).rows[0].body, 'Test reply');
  assert.equal((await db.query('select post_id from public.community_likes where post_id=$1', [id])).rows.length, 1);
  assert.equal((await db.query('delete from public.community_likes where post_id=$1', [id])).affectedRows, 0);
  assert.equal((await db.query('delete from public.community_replies where post_id=$1', [id])).affectedRows, 0);
  await memberClaims(member, true);
  assert.equal((await db.query('select id from public.community_posts')).rows.length, 0);
  await assert.rejects(db.query("insert into public.community_posts(body) values ('Anonymous')"), { code: '42501' });
  await db.exec('set role anon');
  await assert.rejects(db.query('select id from public.community_posts'), { code: '42501' });
  await db.exec('set role authenticated');
  await memberClaims(owner);
  assert.equal((await db.query('delete from public.community_posts where id=$1', [id])).affectedRows, 1);
  assert.equal((await db.query('select id from public.community_replies where post_id=$1', [id])).rows.length, 0);
  assert.equal((await db.query('select post_id from public.community_likes where post_id=$1', [id])).rows.length, 0);
  console.log('PASS: Shared Community permissions and lifecycle, with fixtures in local PGlite only.');
} finally {
  await db.close();
}
