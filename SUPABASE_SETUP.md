# Supabase deployment and migration

The app remains a static Netlify site. Its authenticated API runs as Netlify Functions and forwards the user's Supabase access token to PostgREST; PostgreSQL row-level security is the data boundary. The browser never receives a service-role key. PostgreSQL stores the ledger, parties, soft-delete markers, audit history, and recovery snapshots.

## 1. Configure the Supabase project

The supplied dashboard URL identifies project `wyclqvllzkquqdewweka`. Its API URL is:

```text
https://wyclqvllzkquqdewweka.supabase.co
```

In the Supabase SQL Editor, run `supabase/migrations/20261119000000_ledger.sql`.

In **Authentication → Providers**, enable email/password sign-in and disable public sign-ups. Create or invite the initial admin from the Supabase dashboard. Set the Supabase **Site URL** to the deployed Netlify site so invitation links return to the correct site.

After the user has been created, verify the intended owner's Supabase Auth user ID in **Authentication → Users**. Use that exact UUID in the diagnostic query below. It reads only Auth identity and agency membership/workspace metadata, not customer or ledger data:

```sql
select
  u.id as auth_user_id,
  u.email,
  m.agency_id,
  a.name as agency_name,
  a.created_by as agency_created_by,
  m.role,
  m.active as membership_active,
  count(m.user_id) over (partition by u.id) as total_membership_rows,
  count(m.user_id) filter (where m.active) over (partition by u.id) as active_membership_rows
from auth.users u
left join public.agency_members m on m.user_id = u.id
left join public.agencies a on a.id = m.agency_id
where u.id = 'OWNER_AUTH_USER_UUID'::uuid;
```

In this schema, `agencies` has no active/status column; `agency_members.active` determines access. `agency_members.user_id` is unique, its primary key is `(agency_id, user_id)`, its foreign keys require existing Auth users and agencies, and `role` is constrained to `admin` or `staff`. Therefore, with this migration applied, the backend's “no active agency membership” response means the authenticated UID has no active membership row (or the deployed schema/policies differ). The backend verifies the bearer token with Supabase Auth, then queries `agency_members` using that returned Auth user ID and `active=eq.true`.

If the diagnostic shows that the intended owner needs provisioning, first explain/review these effects, then run the script below in the Supabase SQL Editor after replacing both placeholders. It may create one agency only when the owner has none, and it inserts/reactivates an admin membership only when no membership exists or the single existing membership already points to the owner's agency. It stops rather than reassigning an existing membership to another agency, changing another user's role, or choosing among multiple owner-created agencies. It does not touch ledger or customer tables.

```sql
do $$
declare
  v_admin_id uuid;
  v_expected_email text := lower('OWNER_EMAIL_FROM_AUTH_DASHBOARD');
  v_agency_id uuid;
  v_agency_count integer;
  v_membership_count integer;
  v_existing_agency_id uuid;
begin
  -- Bind the operation to the Auth UUID verified in the dashboard.
  v_admin_id := 'OWNER_AUTH_USER_UUID'::uuid;
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext('agency-admin-provision:' || v_admin_id::text)
  );

  if not exists (
    select 1 from auth.users u
    where u.id = v_admin_id and lower(u.email) = v_expected_email
  ) then
    raise exception 'The supplied Auth user ID and expected email do not identify the same existing Auth user.';
  end if;

  select count(*)
  into v_agency_count
  from public.agencies a
  where a.created_by = v_admin_id;

  if v_agency_count > 1 then
    raise exception 'More than one agency was created by this owner. Resolve the intended workspace manually; no changes were made.';
  elsif v_agency_count = 0 then
    if exists (select 1 from public.agency_members m where m.user_id = v_admin_id) then
      raise exception 'This owner already has a membership in an agency not created by this Auth user. Review it manually; no changes were made.';
    end if;
    insert into public.agencies (name, created_by)
    values ('Srinivasa Agency', v_admin_id)
    returning id into v_agency_id;
  else
    select a.id into v_agency_id
    from public.agencies a
    where a.created_by = v_admin_id;
  end if;

  select count(*)
  into v_membership_count
  from public.agency_members m
  where m.user_id = v_admin_id;

  if v_membership_count = 0 then
    insert into public.agency_members (agency_id, user_id, role, active)
    values (v_agency_id, v_admin_id, 'admin', true);
  else
    select m.agency_id into v_existing_agency_id
    from public.agency_members m
    where m.user_id = v_admin_id;
    if v_membership_count = 1 and v_existing_agency_id = v_agency_id then
      update public.agency_members
      set role = 'admin', active = true
      where user_id = v_admin_id and agency_id = v_agency_id;
    else
      raise exception 'The owner has a membership linked to a different agency or duplicate membership rows. Review manually; no changes were made.';
    end if;
  end if;
end
$$;
```

The script requires the UUID and email to match the intended existing Auth user. It never creates or promotes an account selected only by an arbitrary email. For a staff member, first invite them in Supabase Auth and then assign `role = 'staff'` using the existing agency ID and that invited user's verified Auth UUID; do not use the owner provisioning script for staff.

```sql
insert into public.agency_members (agency_id, user_id, role)
select m.agency_id, u.id, 'staff'
from public.agency_members m
join auth.users admin_user on admin_user.id = m.user_id
join auth.users u on lower(u.email) = lower('STAFF_EMAIL_HERE')
where lower(admin_user.email) = lower('ADMIN_EMAIL_HERE')
  and m.role = 'admin' and m.active
on conflict (user_id) do update set agency_id = excluded.agency_id, role = 'staff', active = true;
```

Only active members of the agency can access ledger rows. Admins can read audit history and restore snapshots. Physical deletes are revoked; app deletes are timestamped and audited.

## 2. Configure Netlify

Set these environment variables for Netlify Functions (not in `index.html`):

For local Netlify CLI development, keep the project-root `.env` file (it is ignored by Git). Netlify CLI loads `.env` automatically. The former `netlify/functions/exactly.env` filename is not an automatic environment-file name.

| Variable | Value |
| --- | --- |
| `SUPABASE_URL` | `https://wyclqvllzkquqdewweka.supabase.co` |
| `SUPABASE_ANON_KEY` | The project's publishable key (`sb_publishable_...`) or legacy anon key |
| `SUPABASE_SERVICE_ROLE_KEY` | The project's service-role key; Netlify Functions only, required for scheduled snapshots |

Never put `SUPABASE_SERVICE_ROLE_KEY` in frontend code, a public build variable, a commit, or a chat message. The config function returns only the URL and publishable/anon key. The ledger API itself verifies the user's token and applies RLS; it does not use a service-role key.

Deploy the folder as the Netlify site root. `netlify.toml` configures the function directory and `/api/*` routes. Netlify's `daily-backup` scheduled function asks PostgreSQL to make a complete per-agency snapshot once per day; snapshots are retained for 90 days. The admin Settings page lists available snapshots and can restore one. The database audit log records those restoration changes.

## 3. Migrate without replacing or deleting source data

Before deploying over the current Netlify site:

1. Open the existing site and sign in to its Firebase account.
2. Allow the existing cloud sync to finish and confirm the cloud count/status. If prompted about local versus cloud data, choose the verified authoritative copy and make a backup first.
3. Use **Save Backup** on the old site and keep the JSON file in a safe location. The old deployment remains a rollback source until Supabase is verified.
4. Deploy this version, sign in with the invited Supabase admin, and use **Load Backup** to restore the JSON into the new database. The importer validates rows and duplicate events before saving; the database enforces event uniqueness.
5. If the current browser also has legacy `localStorage` records, the Settings page offers **Migrate old browser data**. This merges rather than replaces cloud rows and leaves the source browser data untouched. It blocks duplicate legacy events instead of silently discarding them.
6. Confirm the ledger counts and sample party/cylinder history on another signed-in device before retiring the old site or Firebase project.

An unconfigured Firebase cloud dataset cannot be recovered from this source folder alone. Do not delete the old Firebase project or overwrite the old site until its cloud records have been exported and checked.

## 4. Operational checks

After configuration and deployment:

- Sign in as the bootstrapped admin; verify an unassigned account is denied.
- Add a party and transaction, refresh, then sign in on a second device and confirm both are present.
- Edit and return a transaction; confirm the changes survive reload and appear in the audit history.
- Try saving the same party/cylinder/event/date twice; PostgreSQL must reject the duplicate.
- Delete a transaction and confirm it disappears from active views but remains in the audit log; use the existing Undo action to restore it.
- Wait for or invoke the scheduled backup in Netlify, then restore a snapshot in Settings and verify the restored data and audit entries.
- Keep a separate downloaded JSON backup before operational recovery work.

Local `file://` preview cannot reach Netlify Functions. Use Netlify Dev or a deployed Netlify preview to exercise authentication and database workflows.
