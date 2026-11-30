-- PixelMorph US-34, stage 1: workplaces for remote collaboration.
-- Run after schema.sql. Safe to run twice. Decisions: docs/colaboracao-us34.md.
--
-- A workplace holds shared projects. Each project is a base (the project as it was moved in or
-- created) plus a linear chain of steps. A step names its parent; the unique index below lets
-- only one step follow any parent, so of two steps sent on the same head, the second is refused
-- and that client rolls back to the server's chain.

create table if not exists public.workplaces (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  name text not null check (char_length(name) between 1 and 80),
  created_at timestamptz not null default now(),
  archived_at timestamptz
);
-- One active workplace per owner.
create unique index if not exists workplaces_one_active
  on public.workplaces (owner_id) where archived_at is null;

create table if not exists public.workplace_members (
  workplace_id uuid not null references public.workplaces(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null check (role in ('owner', 'editor', 'viewer')),
  display_name text not null,
  joined_at timestamptz not null default now(),
  last_seen_at timestamptz,
  primary key (workplace_id, user_id)
);

create table if not exists public.workplace_invites (
  token text primary key
    default replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', ''),
  workplace_id uuid not null references public.workplaces(id) on delete cascade,
  role text not null default 'editor' check (role in ('editor', 'viewer')),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '7 days',
  revoked_at timestamptz
);

create table if not exists public.workplace_projects (
  workplace_id uuid not null references public.workplaces(id) on delete cascade,
  project_id text not null,
  name text not null,
  base jsonb not null,                       -- the project the steps apply on top of
  files jsonb not null default '[]'::jsonb,  -- base media on the media server
  format int not null,                       -- step format; an app with another one only views
  created_by uuid not null default auth.uid() references auth.users(id),
  created_at timestamptz not null default now(),
  primary key (workplace_id, project_id),
  check (octet_length(base::text) < 10000000)
);

create table if not exists public.workplace_steps (
  id uuid primary key default gen_random_uuid(),
  workplace_id uuid not null,
  project_id text not null,
  parent_id uuid,                            -- null only for a project's first step
  seq bigint generated always as identity,
  author_id uuid not null default auth.uid() references auth.users(id),
  op jsonb not null,
  files jsonb not null default '[]'::jsonb,  -- media this step adds, uploaded before the step
  app_version text not null,
  created_at timestamptz not null default now(),
  unique (id, workplace_id, project_id),
  foreign key (workplace_id, project_id)
    references public.workplace_projects (workplace_id, project_id) on delete cascade,
  foreign key (parent_id, workplace_id, project_id)
    references public.workplace_steps (id, workplace_id, project_id) on delete cascade,
  check (octet_length(op::text) < 2000000)
);
create unique index if not exists workplace_steps_one_child
  on public.workplace_steps (workplace_id, project_id, parent_id) nulls not distinct;

-- Helpers. Security definer so policies can ask about membership without recursing into RLS.

create or replace function public.workplace_role(wp uuid) returns text
language sql stable security definer set search_path = public as $$
  select role from public.workplace_members where workplace_id = wp and user_id = auth.uid()
$$;

create or replace function public.my_display_name() returns text
language sql stable security definer set search_path = public, auth as $$
  select coalesce(
    nullif(u.raw_user_meta_data ->> 'full_name', ''),
    nullif(u.raw_user_meta_data ->> 'name', ''),
    split_part(u.email, '@', 1))
  from auth.users u where u.id = auth.uid()
$$;

-- An archived workplace takes no new projects or steps.
create or replace function public.workplace_open(wp uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.workplaces where id = wp and archived_at is null)
$$;

-- At most 4 archived workplaces per owner.
create or replace function public.workplaces_archive_limit() returns trigger
language plpgsql as $$
begin
  if new.archived_at is not null and (
    select count(*) from public.workplaces
    where owner_id = new.owner_id and archived_at is not null and id <> new.id
  ) >= 4 then
    raise exception 'workplace_archive_limit';
  end if;
  return new;
end $$;

drop trigger if exists workplaces_archive_limit on public.workplaces;
create trigger workplaces_archive_limit
  before insert or update of archived_at on public.workplaces
  for each row execute function public.workplaces_archive_limit();

-- The creator becomes the owner member.
create or replace function public.workplaces_add_owner() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.workplace_members (workplace_id, user_id, role, display_name)
  values (new.id, new.owner_id, 'owner', coalesce(public.my_display_name(), 'Dono'));
  return new;
end $$;

drop trigger if exists workplaces_add_owner on public.workplaces;
create trigger workplaces_add_owner
  after insert on public.workplaces
  for each row execute function public.workplaces_add_owner();

-- Joining goes through this function only: it checks the invite and the 5-member limit.
create or replace function public.accept_workplace_invite(invite text) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  inv public.workplace_invites;
begin
  if auth.uid() is null then raise exception 'not_signed_in'; end if;
  select * into inv from public.workplace_invites where token = invite;
  if not found or inv.revoked_at is not null or inv.expires_at < now() then
    raise exception 'invite_invalid';
  end if;
  -- Locks the workplace so two people joining at once cannot pass the limit together.
  perform 1 from public.workplaces where id = inv.workplace_id and archived_at is null for update;
  if not found then raise exception 'invite_invalid'; end if;
  if exists (select 1 from public.workplace_members
             where workplace_id = inv.workplace_id and user_id = auth.uid()) then
    return inv.workplace_id;
  end if;
  if (select count(*) from public.workplace_members where workplace_id = inv.workplace_id) >= 5 then
    raise exception 'workplace_full';
  end if;
  insert into public.workplace_members (workplace_id, user_id, role, display_name)
  values (inv.workplace_id, auth.uid(), inv.role, coalesce(public.my_display_name(), 'Membro'));
  return inv.workplace_id;
end $$;

-- The app's periodic ping. Null means this user is no longer a member.
create or replace function public.workplace_ping(wp uuid) returns timestamptz
language sql security definer set search_path = public as $$
  update public.workplace_members set last_seen_at = now()
  where workplace_id = wp and user_id = auth.uid()
  returning last_seen_at
$$;

-- Row level security.

alter table public.workplaces enable row level security;
alter table public.workplace_members enable row level security;
alter table public.workplace_invites enable row level security;
alter table public.workplace_projects enable row level security;
alter table public.workplace_steps enable row level security;

drop policy if exists "workplaces_select_member" on public.workplaces;
create policy "workplaces_select_member" on public.workplaces
  for select to authenticated using (public.workplace_role(id) is not null);

drop policy if exists "workplaces_insert_own" on public.workplaces;
create policy "workplaces_insert_own" on public.workplaces
  for insert to authenticated with check (owner_id = auth.uid());

drop policy if exists "workplaces_update_owner" on public.workplaces;
create policy "workplaces_update_owner" on public.workplaces
  for update to authenticated
  using (owner_id = auth.uid()) with check (owner_id = auth.uid());

drop policy if exists "workplaces_delete_owner" on public.workplaces;
create policy "workplaces_delete_owner" on public.workplaces
  for delete to authenticated using (owner_id = auth.uid());

drop policy if exists "members_select_member" on public.workplace_members;
create policy "members_select_member" on public.workplace_members
  for select to authenticated using (public.workplace_role(workplace_id) is not null);

-- The owner changes roles of the others; nobody can make another owner.
drop policy if exists "members_update_owner" on public.workplace_members;
create policy "members_update_owner" on public.workplace_members
  for update to authenticated
  using (public.workplace_role(workplace_id) = 'owner' and user_id <> auth.uid())
  with check (role in ('editor', 'viewer'));

-- The owner removes others; a member may leave. The owner archives instead of leaving.
drop policy if exists "members_delete" on public.workplace_members;
create policy "members_delete" on public.workplace_members
  for delete to authenticated using (
    role <> 'owner' and (user_id = auth.uid() or public.workplace_role(workplace_id) = 'owner'));

drop policy if exists "invites_owner" on public.workplace_invites;
create policy "invites_owner" on public.workplace_invites
  for all to authenticated
  using (public.workplace_role(workplace_id) = 'owner')
  with check (public.workplace_role(workplace_id) = 'owner');

drop policy if exists "projects_select_member" on public.workplace_projects;
create policy "projects_select_member" on public.workplace_projects
  for select to authenticated using (public.workplace_role(workplace_id) is not null);

drop policy if exists "projects_insert_editor" on public.workplace_projects;
create policy "projects_insert_editor" on public.workplace_projects
  for insert to authenticated with check (
    created_by = auth.uid() and public.workplace_role(workplace_id) in ('owner', 'editor')
    and public.workplace_open(workplace_id));

drop policy if exists "projects_delete_owner" on public.workplace_projects;
create policy "projects_delete_owner" on public.workplace_projects
  for delete to authenticated using (public.workplace_role(workplace_id) = 'owner');

drop policy if exists "steps_select_member" on public.workplace_steps;
create policy "steps_select_member" on public.workplace_steps
  for select to authenticated using (public.workplace_role(workplace_id) is not null);

drop policy if exists "steps_insert_editor" on public.workplace_steps;
create policy "steps_insert_editor" on public.workplace_steps
  for insert to authenticated with check (
    author_id = auth.uid() and public.workplace_role(workplace_id) in ('owner', 'editor')
    and public.workplace_open(workplace_id));

-- Privileges. Supabase grants everything on new tables and functions by default, so start from none.

revoke all on public.workplaces, public.workplace_members, public.workplace_invites,
  public.workplace_projects, public.workplace_steps from anon, authenticated;

grant select, insert, delete on public.workplaces to authenticated;
grant update (name, archived_at) on public.workplaces to authenticated;
grant select, delete on public.workplace_members to authenticated;
grant update (role) on public.workplace_members to authenticated;
grant select, insert on public.workplace_invites to authenticated;
grant update (revoked_at) on public.workplace_invites to authenticated;
grant select, insert, delete on public.workplace_projects to authenticated;
grant select, insert on public.workplace_steps to authenticated;  -- steps are never changed

revoke all on function public.workplace_role(uuid), public.workplace_open(uuid), public.my_display_name(),
  public.workplaces_archive_limit(), public.workplaces_add_owner(),
  public.accept_workplace_invite(text), public.workplace_ping(uuid) from public, anon;
grant execute on function public.workplace_role(uuid), public.workplace_open(uuid), public.my_display_name(),
  public.accept_workplace_invite(text), public.workplace_ping(uuid) to authenticated;

-- Live steps: clients subscribe to inserts (RLS still decides who receives them).
do $$
begin
  if not exists (select 1 from pg_publication_tables
                 where pubname = 'supabase_realtime' and schemaname = 'public'
                   and tablename = 'workplace_steps') then
    alter publication supabase_realtime add table public.workplace_steps;
  end if;
end $$;
