-- ניהול לקוחות: טבלאות, הרשאות ואחסון קבצים.
-- כל ההרשאות נאכפות כאן, במסד הנתונים, ולא בדפדפן.

create schema if not exists private;
grant usage on schema private to authenticated, service_role;

-- אנשים. user_id ריק עד שהאדם פותח את קישור ההזמנה וקובע סיסמה.
create table public.members (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid unique references auth.users(id) on delete set null,
  email      text not null unique check (email = lower(email) and email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  name       text not null default '' check (length(name) <= 120),
  role       text not null check (role in ('owner','admin','all','limited')),
  can_edit   boolean not null default false,
  created_at timestamptz not null default now()
);
create unique index members_one_owner on public.members (role) where role = 'owner';

create table public.clients (
  id                 uuid primary key default gen_random_uuid(),
  name               text not null check (length(btrim(name)) between 1 and 200),
  occupation         text not null default '' check (length(occupation) <= 200),
  joined_on          date,
  strategy_meeting_on date,
  strategy_url       text check (strategy_url ~* '^https?://'),
  strategy_file_path text,
  strategy_file_name text,
  creative_meeting_on date,
  creative_url       text check (creative_url ~* '^https?://'),
  creative_file_path text,
  creative_file_name text,
  creative_status    text not null default 'pending' check (creative_status in ('pending','approved','rejected')),
  shoot_on           date,
  editing_deadline   date,
  videos_url         text check (videos_url ~* '^https?://'),
  landing_url        text check (landing_url ~* '^https?://'),
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  -- קובץ של לקוח חייב לשבת בתיקייה של אותו לקוח
  check (strategy_file_path like id::text || '/%'),
  check (creative_file_path like id::text || '/%')
);

create table public.client_access (
  client_id uuid not null references public.clients(id) on delete cascade,
  member_id uuid not null references public.members(id) on delete cascade,
  primary key (client_id, member_id)
);
create index client_access_member on public.client_access (member_id);

-- קישורי הזמנה וקביעת סיסמה מחדש. נשמר רק גיבוב של הקוד.
create table public.invites (
  token_hash text primary key,
  member_id  uuid not null references public.members(id) on delete cascade,
  expires_at timestamptz not null default now() + interval '7 days',
  used_at    timestamptz
);

-- מפתחות קריאה לבוט. נשמר רק גיבוב של המפתח.
create table public.bot_keys (
  id           uuid primary key default gen_random_uuid(),
  name         text not null check (length(btrim(name)) between 1 and 80),
  key_hash     text not null unique,
  key_hint     text not null,
  created_at   timestamptz not null default now(),
  last_used_at timestamptz
);

-- פונקציות הרשאה --------------------------------------------------------

create function private.my_role() returns text
language sql stable security definer set search_path = '' as $$
  select role from public.members where user_id = auth.uid()
$$;

create function private.is_admin() returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce(private.my_role() in ('owner','admin'), false)
$$;

create function private.can_see(cid text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.members m
    where m.user_id = auth.uid()
      and (m.role in ('owner','admin','all')
           or exists (select 1 from public.client_access a
                      where a.member_id = m.id and a.client_id::text = cid)))
$$;

create function private.can_edit(cid text) returns boolean
language sql stable security definer set search_path = '' as $$
  select private.can_see(cid) and exists (
    select 1 from public.members m
    where m.user_id = auth.uid() and (m.role in ('owner','admin') or m.can_edit))
$$;

create function private.can_create() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.members m
    where m.user_id = auth.uid()
      and (m.role in ('owner','admin') or (m.role = 'all' and m.can_edit)))
$$;

revoke all on all functions in schema private from public, anon;
grant execute on all functions in schema private to authenticated, service_role;

create function private.touch() returns trigger language plpgsql set search_path = '' as $$
begin new.updated_at := now(); return new; end $$;
create trigger clients_touch before update on public.clients
  for each row execute function private.touch();

-- הרשאות לשורות ---------------------------------------------------------

alter table public.members       enable row level security;
alter table public.clients       enable row level security;
alter table public.client_access enable row level security;
alter table public.invites       enable row level security;
alter table public.bot_keys      enable row level security;

revoke all on public.members, public.clients, public.client_access, public.invites, public.bot_keys from anon, authenticated;
grant select on public.members, public.client_access to authenticated;
grant insert, delete on public.client_access to authenticated;
grant select, insert, delete on public.clients to authenticated;
grant update (name, occupation, joined_on, strategy_meeting_on, strategy_url, strategy_file_path,
  strategy_file_name, creative_meeting_on, creative_url, creative_file_path, creative_file_name,
  creative_status, shoot_on, editing_deadline, videos_url, landing_url) on public.clients to authenticated;
grant select (id, name, key_hint, created_at, last_used_at) on public.bot_keys to authenticated;
grant all on public.members, public.clients, public.client_access, public.invites, public.bot_keys to service_role;

create policy members_read on public.members for select to authenticated
  using (user_id = (select auth.uid()) or (select private.is_admin()));

create policy clients_read   on public.clients for select to authenticated using (private.can_see(id::text));
create policy clients_insert on public.clients for insert to authenticated with check ((select private.can_create()));
create policy clients_update on public.clients for update to authenticated
  using (private.can_edit(id::text)) with check (private.can_edit(id::text));
create policy clients_delete on public.clients for delete to authenticated using ((select private.is_admin()));

create policy access_read   on public.client_access for select to authenticated using ((select private.is_admin()));
create policy access_insert on public.client_access for insert to authenticated with check ((select private.is_admin()));
create policy access_delete on public.client_access for delete to authenticated using ((select private.is_admin()));

create policy bot_keys_read on public.bot_keys for select to authenticated using ((select private.is_admin()));

-- פעולות שרק פונקציית השרת מריצה ----------------------------------------

create function public.transfer_ownership(from_member uuid, to_member uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.members where id = to_member and user_id is not null and id <> from_member) then
    raise exception 'target not active';
  end if;
  update public.members set role = 'admin' where id = from_member and role = 'owner';
  if not found then raise exception 'not owner'; end if;
  update public.members set role = 'owner', can_edit = true where id = to_member;
end $$;

create function public.auth_user_by_email(addr text) returns uuid
language sql stable security definer set search_path = '' as $$
  select id from auth.users where lower(email) = lower(addr) limit 1
$$;

revoke all on function public.transfer_ownership(uuid, uuid) from public, anon, authenticated;
revoke all on function public.auth_user_by_email(text) from public, anon, authenticated;
grant execute on function public.transfer_ownership(uuid, uuid) to service_role;
grant execute on function public.auth_user_by_email(text) to service_role;

-- קבצים -----------------------------------------------------------------

insert into storage.buckets (id, name, public, file_size_limit)
values ('client-files', 'client-files', false, 52428800);

create policy files_read on storage.objects for select to authenticated
  using (bucket_id = 'client-files' and private.can_see(split_part(name, '/', 1)));
create policy files_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'client-files' and private.can_edit(split_part(name, '/', 1)));
create policy files_delete on storage.objects for delete to authenticated
  using (bucket_id = 'client-files' and private.can_edit(split_part(name, '/', 1)));
