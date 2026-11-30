-- PixelMorph US-35: community review (scores and comments), voice comments, and a server-side
-- signature on every public post. Run after workplaces.sql (it uses my_display_name). Safe to
-- run twice.
--
-- Pictures and voice comments are stored here, small (the app sends a 1280 px JPEG, a 480 px
-- thumb and voice comments up to 60 s), so the community works without the owner's PC.

create extension if not exists pgcrypto with schema extensions;

-- The signing key lives outside the API's schema: no client can read it.
create schema if not exists private;
revoke all on schema private from public, anon, authenticated;
create table if not exists private.signing_key (
  id int primary key default 1 check (id = 1),
  secret bytea not null default extensions.gen_random_bytes(32)
);
insert into private.signing_key (id) values (1) on conflict do nothing;

create table if not exists public.community_posts (
  id uuid primary key default gen_random_uuid(),
  author_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  author_name text not null default '',
  title text not null check (char_length(title) between 1 and 120),
  thumb text not null check (octet_length(thumb) < 400000),   -- base64 JPEG, 480 px
  width int not null check (width > 0),
  height int not null check (height > 0),
  adjustments jsonb not null default '{}'::jsonb check (octet_length(adjustments::text) < 20000),
  created_at timestamptz not null default now(),
  signature text not null default ''
);

create table if not exists public.community_images (
  post_id uuid primary key references public.community_posts(id) on delete cascade,
  image text not null check (octet_length(image) < 3000000)    -- base64 JPEG, 1280 px
);

create table if not exists public.community_reviews (
  post_id uuid not null references public.community_posts(id) on delete cascade,
  author_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  author_name text not null default '',
  score int not null check (score between 1 and 5),
  comment text not null default '' check (char_length(comment) <= 1000),
  created_at timestamptz not null default now(),
  primary key (post_id, author_id)
);

create table if not exists public.community_voice (
  id uuid primary key default gen_random_uuid(),
  post_id uuid not null references public.community_posts(id) on delete cascade,
  author_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  author_name text not null default '',
  audio text not null check (octet_length(audio) < 1500000),     -- base64 m4a, up to 60 s
  duration_ms int not null check (duration_ms between 1 and 60000),
  created_at timestamptz not null default now()
);

-- The signature covers who, when, what title and which picture. Computed here, with a key no
-- client can read, so nobody can sign as someone else; posts cannot be changed afterwards.
create or replace function public.community_signature(p public.community_posts, image text)
returns text language sql stable security definer set search_path = public, private, extensions as $$
  select encode(extensions.hmac(
    convert_to(concat_ws('|', p.id, p.author_id, p.author_name, p.title,
      to_char(p.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'),
      encode(extensions.digest(p.thumb, 'sha256'), 'hex'),
      encode(extensions.digest(coalesce(image, ''), 'sha256'), 'hex')), 'UTF8'),
    (select secret from private.signing_key where id = 1), 'sha256'), 'hex')
$$;

-- Who and when come from the server, never from the app.
create or replace function public.community_stamp() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  new.author_id := auth.uid();
  new.author_name := coalesce(public.my_display_name(), 'Membro');
  new.created_at := now();
  return new;
end $$;

drop trigger if exists community_posts_stamp on public.community_posts;
create trigger community_posts_stamp before insert on public.community_posts
  for each row execute function public.community_stamp();
drop trigger if exists community_reviews_stamp on public.community_reviews;
create trigger community_reviews_stamp before insert or update on public.community_reviews
  for each row execute function public.community_stamp();
drop trigger if exists community_voice_stamp on public.community_voice;
create trigger community_voice_stamp before insert on public.community_voice
  for each row execute function public.community_stamp();

-- The picture arrives after its post: signing happens then, once, by the post's author.
create or replace function public.community_sign() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  p public.community_posts;
begin
  select * into p from public.community_posts where id = new.post_id for update;
  if not found or p.author_id <> auth.uid() or p.signature <> '' then
    raise exception 'community_image_refused';
  end if;
  update public.community_posts set signature = public.community_signature(p, new.image)
  where id = p.id;
  return new;
end $$;

drop trigger if exists community_images_sign on public.community_images;
create trigger community_images_sign after insert on public.community_images
  for each row execute function public.community_sign();

-- Anyone signed in can check a post: true when nothing about it changed since it was signed.
create or replace function public.verify_community_post(post uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select p.signature <> '' and p.signature = public.community_signature(p, i.image)
  from public.community_posts p join public.community_images i on i.post_id = p.id
  where p.id = post
$$;

alter table public.community_posts enable row level security;
alter table public.community_images enable row level security;
alter table public.community_reviews enable row level security;
alter table public.community_voice enable row level security;

drop policy if exists "posts_read" on public.community_posts;
create policy "posts_read" on public.community_posts for select to authenticated using (true);
drop policy if exists "posts_insert_own" on public.community_posts;
create policy "posts_insert_own" on public.community_posts for insert to authenticated
  with check (true); -- the trigger sets the author
drop policy if exists "posts_delete_own" on public.community_posts;
create policy "posts_delete_own" on public.community_posts for delete to authenticated
  using (author_id = auth.uid());

drop policy if exists "images_read" on public.community_images;
create policy "images_read" on public.community_images for select to authenticated using (true);
drop policy if exists "images_insert_author" on public.community_images;
create policy "images_insert_author" on public.community_images for insert to authenticated
  with check (exists (select 1 from public.community_posts p
                      where p.id = post_id and p.author_id = auth.uid()));

drop policy if exists "reviews_read" on public.community_reviews;
create policy "reviews_read" on public.community_reviews for select to authenticated using (true);
-- One review per person per post, never on one's own post.
drop policy if exists "reviews_write_own" on public.community_reviews;
create policy "reviews_write_own" on public.community_reviews for insert to authenticated
  with check (not exists (select 1 from public.community_posts p
                          where p.id = post_id and p.author_id = auth.uid()));
drop policy if exists "reviews_update_own" on public.community_reviews;
create policy "reviews_update_own" on public.community_reviews for update to authenticated
  using (author_id = auth.uid()) with check (author_id = auth.uid());
drop policy if exists "reviews_delete_own" on public.community_reviews;
create policy "reviews_delete_own" on public.community_reviews for delete to authenticated
  using (author_id = auth.uid());

drop policy if exists "voice_read" on public.community_voice;
create policy "voice_read" on public.community_voice for select to authenticated using (true);
drop policy if exists "voice_insert" on public.community_voice;
create policy "voice_insert" on public.community_voice for insert to authenticated with check (true);
drop policy if exists "voice_delete_own" on public.community_voice;
create policy "voice_delete_own" on public.community_voice for delete to authenticated
  using (author_id = auth.uid());

revoke all on public.community_posts, public.community_images, public.community_reviews,
  public.community_voice from anon, authenticated;
grant select, insert, delete on public.community_posts to authenticated;
grant select, insert on public.community_images to authenticated;
grant select, insert, delete on public.community_reviews to authenticated;
grant update (score, comment) on public.community_reviews to authenticated;
grant select, insert, delete on public.community_voice to authenticated;

revoke all on function public.community_signature(public.community_posts, text),
  public.community_stamp(), public.community_sign(), public.verify_community_post(uuid)
  from public, anon, authenticated;
grant execute on function public.verify_community_post(uuid) to authenticated;
