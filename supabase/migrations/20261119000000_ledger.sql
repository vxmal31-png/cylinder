create extension if not exists pgcrypto;

create table if not exists public.agencies (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  created_by uuid not null references auth.users(id),
  created_at timestamptz not null default now()
);

create table if not exists public.agency_members (
  agency_id uuid not null references public.agencies(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null check (role in ('admin', 'staff')),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  primary key (agency_id, user_id),
  unique (user_id)
);

create table if not exists public.agency_parties (
  id uuid primary key default gen_random_uuid(),
  agency_id uuid not null references public.agencies(id),
  name text not null check (length(btrim(name)) between 1 and 200),
  normalized_name text generated always as (lower(btrim(name))) stored,
  deleted_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (agency_id, normalized_name)
);

create or replace function public.ledger_is_valid_date(p_date text)
returns boolean
language plpgsql
immutable
set search_path = ''
as $$
begin
  if p_date is null then
    return true;
  end if;
  if p_date !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
    return false;
  end if;
  perform pg_catalog.make_date(
    substring(p_date, 1, 4)::integer,
    substring(p_date, 6, 2)::integer,
    substring(p_date, 9, 2)::integer
  );
  return true;
exception
  when datetime_field_overflow then return false;
end;
$$;

create table if not exists public.ledger_transactions (
  agency_id uuid not null references public.agencies(id),
  id text not null check (length(id) between 1 and 180),
  payload jsonb not null check (jsonb_typeof(payload) = 'object'),
  party_name text generated always as (btrim(coalesce(payload->>'party', ''))) stored,
  cylinder_number text generated always as (upper(btrim(coalesce(payload->>'cylinder', '')))) stored,
  full_issue_date text generated always as (nullif(payload->>'fullDate', '')) stored,
  empty_return_date text generated always as (nullif(payload->>'emptyDate', '')) stored,
  deleted_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (agency_id, id),
  constraint ledger_transaction_party_required check (party_name <> ''),
  constraint ledger_transaction_cylinder_required check (cylinder_number <> ''),
  constraint ledger_transaction_event_required check (full_issue_date is not null or empty_return_date is not null),
  constraint ledger_transaction_full_date_valid check (public.ledger_is_valid_date(full_issue_date)),
  constraint ledger_transaction_empty_date_valid check (public.ledger_is_valid_date(empty_return_date)),
  constraint ledger_transaction_return_after_issue check (
    full_issue_date is null or empty_return_date is null or empty_return_date >= full_issue_date
  )
);

create unique index if not exists ledger_no_duplicate_full_events
  on public.ledger_transactions (agency_id, lower(btrim(party_name)), cylinder_number, full_issue_date)
  where deleted_at is null and full_issue_date is not null;

create unique index if not exists ledger_no_duplicate_empty_events
  on public.ledger_transactions (agency_id, lower(btrim(party_name)), cylinder_number, empty_return_date)
  where deleted_at is null and empty_return_date is not null;

create index if not exists ledger_transactions_active_issue_date
  on public.ledger_transactions (agency_id, full_issue_date desc)
  where deleted_at is null;

create table if not exists public.ledger_audit_log (
  id bigint generated always as identity primary key,
  agency_id uuid not null references public.agencies(id),
  table_name text not null,
  record_key text not null,
  operation text not null check (operation in ('INSERT', 'UPDATE', 'DELETE')),
  actor_id uuid references auth.users(id),
  before_data jsonb,
  after_data jsonb,
  occurred_at timestamptz not null default now()
);

create index if not exists ledger_audit_log_agency_time
  on public.ledger_audit_log (agency_id, occurred_at desc);

create table if not exists public.ledger_backup_snapshots (
  id uuid primary key default gen_random_uuid(),
  agency_id uuid not null references public.agencies(id),
  backup_date date not null,
  created_at timestamptz not null default now(),
  payload jsonb not null,
  transaction_count integer not null,
  party_count integer not null,
  unique (agency_id, backup_date)
);

create or replace function public.audit_ledger_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_agency_id uuid;
  v_key text;
  v_operation text;
begin
  v_operation := tg_op;
  if tg_op = 'DELETE' then
    v_agency_id := old.agency_id;
    v_key := case when tg_table_name = 'agency_parties'
      then coalesce(to_jsonb(old)->>'normalized_name', '')
      else coalesce(to_jsonb(old)->>'id', '') end;
    insert into public.ledger_audit_log (agency_id, table_name, record_key, operation, actor_id, before_data)
    values (v_agency_id, tg_table_name, v_key, tg_op, auth.uid(), to_jsonb(old));
    return old;
  end if;

  new.updated_at := clock_timestamp();
  v_agency_id := new.agency_id;
  v_key := case when tg_table_name = 'agency_parties'
    then lower(btrim(new.name))
    else coalesce(to_jsonb(new)->>'id', '') end;
  if tg_op = 'UPDATE' and old.deleted_at is null and new.deleted_at is not null then
    v_operation := 'DELETE';
  end if;
  insert into public.ledger_audit_log (agency_id, table_name, record_key, operation, actor_id, before_data, after_data)
  values (
    v_agency_id,
    tg_table_name,
    v_key,
    v_operation,
    auth.uid(),
    case when tg_op = 'UPDATE' then to_jsonb(old) else null end,
    to_jsonb(new)
  );
  return new;
end;
$$;

drop trigger if exists audit_agency_parties on public.agency_parties;
create trigger audit_agency_parties
  before insert or update on public.agency_parties
  for each row execute function public.audit_ledger_change();

drop trigger if exists audit_ledger_transactions on public.ledger_transactions;
create trigger audit_ledger_transactions
  before insert or update on public.ledger_transactions
  for each row execute function public.audit_ledger_change();

create or replace function public.ledger_save(
  p_records jsonb default '[]'::jsonb,
  p_party_names text[] default '{}',
  p_deleted_record_ids text[] default '{}',
  p_deleted_party_names text[] default '{}',
  p_expected_versions jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_agency_id uuid;
  v_records_changed integer := 0;
  v_parties_changed integer := 0;
  v_deleted_records integer := 0;
  v_deleted_parties integer := 0;
  v_item jsonb;
  v_record_id text;
  v_expected_updated_at timestamptz;
  v_current_updated_at timestamptz;
  v_current_deleted_at timestamptz;
begin
  select m.agency_id into v_agency_id
  from public.agency_members m
  where m.user_id = auth.uid() and m.active
  limit 1;

  if v_agency_id is null then
    raise exception 'This account is not an active member of an agency.';
  end if;
  if jsonb_typeof(coalesce(p_records, '[]'::jsonb)) <> 'array' then
    raise exception 'Transaction records must be an array.';
  end if;
  if jsonb_array_length(coalesce(p_records, '[]'::jsonb)) > 5000 then
    raise exception 'Too many records in one save request.';
  end if;

  for v_item in select value from jsonb_array_elements(coalesce(p_records, '[]'::jsonb)) loop
    v_record_id := v_item->>'id';
    v_expected_updated_at := nullif(p_expected_versions->>v_record_id, '')::timestamptz;
    select t.updated_at, t.deleted_at into v_current_updated_at, v_current_deleted_at
    from public.ledger_transactions t
    where t.agency_id = v_agency_id and t.id = v_record_id
    for update;
    if v_expected_updated_at is null and found and v_current_deleted_at is null then
      raise exception 'A transaction with ID % already exists. Refresh the ledger before saving.', v_record_id;
    elsif v_expected_updated_at is not null and
      (not found or v_current_deleted_at is not null or v_current_updated_at is distinct from v_expected_updated_at) then
      raise exception 'Transaction % changed on another device. Refresh the ledger and retry.', v_record_id;
    end if;
  end loop;

  foreach v_record_id in array coalesce(p_deleted_record_ids, '{}') loop
    v_expected_updated_at := nullif(p_expected_versions->>v_record_id, '')::timestamptz;
    select t.updated_at into v_current_updated_at
    from public.ledger_transactions t
    where t.agency_id = v_agency_id and t.id = v_record_id and t.deleted_at is null
    for update;
    if not found or (v_expected_updated_at is not null and v_current_updated_at is distinct from v_expected_updated_at) then
      raise exception 'Transaction % changed on another device. Refresh the ledger before deleting.', v_record_id;
    end if;
  end loop;

  insert into public.agency_parties (agency_id, name)
  select v_agency_id, btrim(name)
  from unnest(coalesce(p_party_names, '{}')) as input(name)
  where length(btrim(name)) between 1 and 200
  on conflict (agency_id, normalized_name)
  do update set name = excluded.name, deleted_at = null, updated_at = now();
  get diagnostics v_parties_changed = row_count;

  insert into public.ledger_transactions (agency_id, id, payload, deleted_at)
  select v_agency_id, item->>'id', item, null
  from jsonb_array_elements(coalesce(p_records, '[]'::jsonb)) as input(item)
  where jsonb_typeof(item) = 'object'
    and length(coalesce(item->>'id', '')) between 1 and 180
  on conflict (agency_id, id)
  do update set payload = excluded.payload, deleted_at = null, updated_at = now();
  get diagnostics v_records_changed = row_count;

  update public.ledger_transactions
  set deleted_at = now(), updated_at = now()
  where agency_id = v_agency_id
    and id = any(coalesce(p_deleted_record_ids, '{}'))
    and deleted_at is null;
  get diagnostics v_deleted_records = row_count;

  update public.agency_parties
  set deleted_at = now(), updated_at = now()
  where agency_id = v_agency_id
    and lower(normalized_name) = any(
      select lower(btrim(name)) from unnest(coalesce(p_deleted_party_names, '{}')) as removed(name)
    )
    and deleted_at is null;
  get diagnostics v_deleted_parties = row_count;

  return jsonb_build_object(
    'records_upserted', v_records_changed,
    'parties_upserted', v_parties_changed,
    'records_soft_deleted', v_deleted_records,
    'parties_soft_deleted', v_deleted_parties
  );
end;
$$;

create or replace function public.restore_ledger_backup(p_backup_id uuid)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_agency_id uuid;
  v_role text;
  v_snapshot jsonb;
  v_transactions integer := 0;
  v_parties integer := 0;
begin
  select m.agency_id, m.role into v_agency_id, v_role
  from public.agency_members m
  where m.user_id = auth.uid() and m.active
  limit 1;
  if v_agency_id is null or v_role <> 'admin' then
    raise exception 'Only an active agency administrator can restore a backup.';
  end if;

  select b.payload into v_snapshot
  from public.ledger_backup_snapshots b
  where b.id = p_backup_id and b.agency_id = v_agency_id;
  if v_snapshot is null then
    raise exception 'The selected recovery snapshot was not found.';
  end if;

  update public.ledger_transactions
  set deleted_at = now(), updated_at = now()
  where agency_id = v_agency_id and deleted_at is null;

  insert into public.ledger_transactions (agency_id, id, payload, deleted_at)
  select v_agency_id, item->>'id', item->'payload', nullif(item->>'deleted_at', '')::timestamptz
  from jsonb_array_elements(coalesce(v_snapshot->'transactions', '[]'::jsonb)) as input(item)
  on conflict (agency_id, id)
  do update set payload = excluded.payload, deleted_at = excluded.deleted_at, updated_at = now();
  get diagnostics v_transactions = row_count;

  update public.agency_parties
  set deleted_at = now(), updated_at = now()
  where agency_id = v_agency_id and deleted_at is null;

  insert into public.agency_parties (id, agency_id, name, deleted_at)
  select (item->>'id')::uuid, v_agency_id, item->>'name', nullif(item->>'deleted_at', '')::timestamptz
  from jsonb_array_elements(coalesce(v_snapshot->'parties', '[]'::jsonb)) as input(item)
  on conflict (id)
  do update set name = excluded.name, deleted_at = excluded.deleted_at, updated_at = now();
  get diagnostics v_parties = row_count;

  return jsonb_build_object('transactions_restored', v_transactions, 'parties_restored', v_parties);
end;
$$;

alter table public.agencies enable row level security;
alter table public.agency_members enable row level security;
alter table public.agency_parties enable row level security;
alter table public.ledger_transactions enable row level security;
alter table public.ledger_audit_log enable row level security;
alter table public.ledger_backup_snapshots enable row level security;

drop policy if exists agency_members_read_self on public.agency_members;
create policy agency_members_read_self on public.agency_members
  for select to authenticated using (user_id = auth.uid());

drop policy if exists agencies_read_member on public.agencies;
create policy agencies_read_member on public.agencies
  for select to authenticated using (
    exists (
      select 1 from public.agency_members m
      where m.agency_id = agencies.id and m.user_id = auth.uid() and m.active
    )
  );

drop policy if exists agency_parties_member_access on public.agency_parties;
create policy agency_parties_member_access on public.agency_parties
  for all to authenticated
  using (exists (
    select 1 from public.agency_members m
    where m.agency_id = agency_parties.agency_id and m.user_id = auth.uid() and m.active
  ))
  with check (exists (
    select 1 from public.agency_members m
    where m.agency_id = agency_parties.agency_id and m.user_id = auth.uid() and m.active
  ));

drop policy if exists ledger_transactions_member_access on public.ledger_transactions;
create policy ledger_transactions_member_access on public.ledger_transactions
  for all to authenticated
  using (exists (
    select 1 from public.agency_members m
    where m.agency_id = ledger_transactions.agency_id and m.user_id = auth.uid() and m.active
  ))
  with check (exists (
    select 1 from public.agency_members m
    where m.agency_id = ledger_transactions.agency_id and m.user_id = auth.uid() and m.active
  ));

drop policy if exists ledger_audit_admin_read on public.ledger_audit_log;
create policy ledger_audit_admin_read on public.ledger_audit_log
  for select to authenticated using (
    exists (
      select 1 from public.agency_members m
      where m.agency_id = ledger_audit_log.agency_id
        and m.user_id = auth.uid() and m.active and m.role = 'admin'
    )
  );

drop policy if exists ledger_backups_admin_read on public.ledger_backup_snapshots;
create policy ledger_backups_admin_read on public.ledger_backup_snapshots
  for select to authenticated using (
    exists (
      select 1 from public.agency_members m
      where m.agency_id = ledger_backup_snapshots.agency_id
        and m.user_id = auth.uid() and m.active and m.role = 'admin'
    )
  );

grant usage on schema public to authenticated, service_role;
revoke all on public.agencies, public.agency_members, public.agency_parties,
  public.ledger_transactions, public.ledger_audit_log, public.ledger_backup_snapshots
  from public, anon;
grant select on public.agencies, public.agency_members, public.agency_parties,
  public.ledger_transactions, public.ledger_audit_log, public.ledger_backup_snapshots
  to authenticated;
grant insert, update on public.agency_parties, public.ledger_transactions to authenticated;
revoke delete on public.agencies, public.agency_members, public.agency_parties,
  public.ledger_transactions, public.ledger_audit_log, public.ledger_backup_snapshots
  from anon, authenticated;
revoke all on function public.ledger_save(jsonb, text[], text[], text[], jsonb) from public, anon;
grant execute on function public.ledger_save(jsonb, text[], text[], text[], jsonb) to authenticated;
revoke all on function public.restore_ledger_backup(uuid) from public, anon;
grant execute on function public.restore_ledger_backup(uuid) to authenticated;

create or replace function public.create_daily_ledger_backup()
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  agency_row record;
  v_snapshot jsonb;
  v_tx_count integer;
  v_party_count integer;
begin
  for agency_row in select id from public.agencies loop
    select jsonb_build_object(
      'transactions', coalesce((
        select jsonb_agg(jsonb_build_object('id', t.id, 'payload', t.payload, 'deleted_at', t.deleted_at))
        from public.ledger_transactions t where t.agency_id = agency_row.id
      ), '[]'::jsonb),
      'parties', coalesce((
        select jsonb_agg(jsonb_build_object('id', p.id, 'name', p.name, 'deleted_at', p.deleted_at))
        from public.agency_parties p where p.agency_id = agency_row.id
      ), '[]'::jsonb)
    ) into v_snapshot;
    select count(*) into v_tx_count from public.ledger_transactions where agency_id = agency_row.id;
    select count(*) into v_party_count from public.agency_parties where agency_id = agency_row.id;
    insert into public.ledger_backup_snapshots (agency_id, backup_date, payload, transaction_count, party_count)
    values (agency_row.id, (now() at time zone 'utc')::date, v_snapshot, v_tx_count, v_party_count)
    on conflict (agency_id, backup_date)
    do update set payload = excluded.payload, transaction_count = excluded.transaction_count,
      party_count = excluded.party_count, created_at = now();
  end loop;
  delete from public.ledger_backup_snapshots where created_at < now() - interval '90 days';
end;
$$;

revoke all on function public.create_daily_ledger_backup() from public, anon, authenticated;
grant execute on function public.create_daily_ledger_backup() to service_role;

comment on table public.ledger_transactions is
  'Append-preserving ledger records. Deletion is represented by deleted_at; physical deletion is revoked.';
comment on table public.ledger_audit_log is
  'Append-only row-level audit trail maintained by database triggers.';
comment on table public.ledger_backup_snapshots is
  'Daily complete snapshots for disaster recovery; accessible to admins and the scheduled backend only.';
