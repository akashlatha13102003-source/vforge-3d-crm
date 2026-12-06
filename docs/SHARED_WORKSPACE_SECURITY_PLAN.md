# Shared-workspace security implementation plan (review only)

Status: design notes; **not a migration script and not approved for production**.

## Current verified constraints

- The app's Supabase adapter reads records filtered by `collection` but not by `workspace_id`.
- Writes include `user_id`, `collection`, `id`, `data`, and `updated_at`, but omit `workspace_id`.
- Deletes filter by `collection` and `id`, not workspace.
- Existing `vforge_records` primary key is `(user_id, collection, id)`. Shared records therefore cannot safely be implemented by only adding a workspace filter.
- Existing user-scoped RLS policies are permissive policies. PostgreSQL combines permissive policies with OR, so adding a workspace policy without replacing/restricting the old policies would not enforce staff read-only access.
- The live database has not been changed by this branch.

## Required behavior

1. Members can only read rows belonging to a workspace where they are an active member.
2. Admins can insert, update, and delete records for their workspace.
3. Staff can select records for their workspace but cannot mutate records, including through direct PostgREST calls.
4. A member of one workspace cannot infer or access records in another workspace.
5. All 234 currently observed record rows must be preserved. The latest read-only audit found 152 rows with NULL `workspace_id`; do not backfill or reassign them without a reviewed, explicit mapping.
6. No Supabase service-role key is shipped to the browser.

## Recommended migration sequence

### A. Preflight and backup
- Take a fresh database backup and export all three existing tables.
- Record counts, workspace membership, each record's `user_id`, `workspace_id`, `collection`, `id`, and primary-key values.
- Abort if any existing row has no resolvable workspace, if duplicate target keys exist, or if membership/owner mapping is ambiguous.
- Keep the previous application build and rollback SQL ready.

### B. Additive schema change first
- Add any needed indexes and constraints without dropping the current primary key or policies yet.
- Decide the canonical shared-record identity before changing keys. Preferred target is a unique identity based on `(workspace_id, collection, id)`, but changing the primary key must be coordinated with all existing foreign keys and application assumptions.
- Backfill `workspace_id` from each row's existing workspace value or a reviewed, explicit mapping. Never guess a workspace from email or silently assign rows.
- Validate counts and key uniqueness after backfill.

### C. Role-aware app adapter
- After login, load membership rows for the authenticated user and resolve one explicit active workspace and role.
- Do not default to Admin if membership lookup fails; fail closed.
- Include `workspace_id` in every select, insert/upsert, update, and delete operation.
- Do not rely on client-side role checks as the security boundary; these are UX only. RLS must enforce authorization.
- Do not auto-import local browser data on connect. Any import needs preview, conflict reporting, explicit confirmation, and a prior backup.

### D. Replace RLS policies atomically
- Inventory exact policy names and commands from the live database immediately before migration.
- In one reviewed migration, remove/replace the old user-scoped permissive policies that would otherwise OR with the new rules.
- Use membership checks tied to `auth.uid()` and the row's `workspace_id`.
- SELECT: workspace member.
- INSERT: workspace Admin and authenticated user's membership; validate both `workspace_id` and any audit/user fields.
- UPDATE: Admin in the same workspace, with both USING and WITH CHECK.
- DELETE: Admin in the same workspace.
- Apply equivalent workspace-membership protection to workspace and membership tables; only an authorized workspace Admin/owner may manage membership.
- Avoid recursive RLS by using a carefully reviewed security-definer membership helper with a fixed `search_path`, minimal grants, and no user-controlled dynamic SQL, or another verified non-recursive pattern.
- Keep helper functions and grants least-privileged.

### E. Acceptance tests before release
Use separate real Admin and Staff accounts plus two workspaces. Run both app-level tests and direct PostgREST requests with each user's JWT.

| Test | Expected |
|---|---|
| Admin reads own workspace | Allowed |
| Staff reads own workspace | Allowed |
| Staff insert/update/delete record | Rejected by database |
| Admin writes in own workspace | Allowed |
| Member reads another workspace | No rows / denied |
| Member writes another workspace | Rejected |
| Existing records after backfill | Same count and IDs; payloads unchanged |
| Concurrent saves for same shared ID | One stable row; no duplicate |
| Refresh/reconnect | Same workspace and role resolved |
| Membership missing or lookup error | Fail closed; no elevated access |

Also test all ten collections (customers, filaments, marketing, printers, products, sales, settings, supplies, transfers, and wastage), and verify that delete/update behavior remains correct.

### F. Rollout and rollback
- Apply additive schema/backfill only after backup and preflight pass.
- Deploy the role-aware app only after RLS is ready, preferably with a coordinated cutover window.
- Re-run count/key checks and Admin/Staff direct REST tests.
- Keep rollback steps available. Do not drop legacy columns, keys, or backups during the initial release.
- Mark the release ready only after the acceptance matrix is recorded as passing.

## Why this file does not include executable SQL

The live policy names/definitions, all dependent constraints, and a safe membership provisioning path have not been verified through a live database connection. A generic script that guesses policy names or changes the primary key could lock out users or damage access. This plan is intentionally non-executable until those facts are inspected and the migration is reviewed.

## Current release state

The candidate app and Sheets script are in a draft PR. This plan does not change the live site, Supabase database, or Google Sheets deployment.


## Current live read-only Supabase audit (2026-12-06)

These findings are from a read-only inspection of the connected production project. No schema, data, policy, grant, or function changes were made.

### Record and workspace counts

- Supabase project is ACTIVE_HEALTHY in Mumbai (`ap-south-1`), PostgreSQL 17.6.1.
- `vforge_records`: 234 rows, one distinct `user_id`, one workspace with ID `1876c832-42d5-43bf-ab6e-e9c3de10a16a`, and 152 rows with `workspace_id IS NULL`.
- The single observed record owner is user ID `20ec8472-cf47-4b20-82ac-39811042ace4`; the workspace has one membership with role `admin`.
- Current distribution:

| Collection | Rows | NULL workspace_id | Assigned workspace_id |
|---|---:|---:|---:|
| customers | 11 | 11 | 0 |
| filaments | 80 | 5 | 75 |
| marketing | 7 | 7 | 0 |
| printers | 6 | 0 | 6 |
| products | 51 | 51 | 0 |
| sales | 14 | 14 | 0 |
| settings | 1 | 0 | 1 |
| supplies | 2 | 2 | 0 |
| transfers | 60 | 60 | 0 |
| wastage | 2 | 2 | 0 |
| **Total** | **234** | **152** | **82** |

- A duplicate check for `(workspace_id, collection, id)` returned no duplicate groups in the inspected snapshot. This does not make the NULL rows eligible for a workspace unique key.
- `vforge_records` columns include `id text NOT NULL`, `user_id uuid NOT NULL`, `collection text NOT NULL`, `data jsonb NOT NULL`, timestamps, and nullable `workspace_id uuid`.
- Current primary key is `(user_id, collection, id)`. `user_id` references `auth.users(id) ON DELETE CASCADE`; `workspace_id` references `vforge_workspaces(id) ON DELETE RESTRICT`.
- `vforge_workspace_members` primary key is `(workspace_id, user_id)` and includes role, created_at, and created_by.

### RLS, grants, and trigger findings

- RLS is enabled (not FORCE) on `vforge_records`, `vforge_workspaces`, and `vforge_workspace_members`.
- `vforge_records` has four permissive authenticated policies, scoped only by `auth.uid() = user_id` for SELECT, INSERT, UPDATE, and DELETE. These are user-scoped, not workspace-role policies.
- No policies were returned for `vforge_workspaces` or `vforge_workspace_members`.
- `authenticated` has SELECT, INSERT, UPDATE, and DELETE grants on `vforge_records`; no ordinary authenticated grants were found on the workspace or membership tables. `service_role` has limited grants.
- One BEFORE UPDATE trigger, `vforge_records_updated_at`, calls `public.vforge_set_updated_at()`.
- `vforge_set_updated_at()` only assigns `NEW.updated_at = now()` and returns `NEW`; it is not SECURITY DEFINER. The Security Advisor flagged its mutable `search_path`.
- The Security Advisor also reports leaked-password protection disabled.

### Migration implications

- **The 152 NULL `workspace_id` values are a hard migration blocker.** The fact that the database currently shows one workspace and one record owner is not authorization to assign every NULL row to that workspace.
- The distribution shows that all 11 customers, all 7 marketing records, all 51 products, all 14 sales, both supplies, all 60 transfers, and both wastage records currently have NULL workspace IDs. Five filament rows are also NULL.
- Produce a row-level dry-run mapping report with counts and payload hashes. Require explicit review of each proposed mapping before any UPDATE.
- Do not set `workspace_id NOT NULL`, create a workspace-scoped unique key, change the primary key, or replace RLS policies until the NULL rows, FK dependencies, index definitions, and role/bootstrap design are resolved.
- Workspace and membership RLS/grants must be coordinated with a matching app adapter. The current app does not load a verified workspace or role.
- No production database changes have been made.

### Required next verification

1. Capture a fresh backup/export and hashes immediately before any proposed migration.
2. Generate a row-level mapping report for the 152 NULL rows; do not infer mappings from the single existing owner/workspace.
3. Re-run duplicate checks after an approved mapping and inspect all index definitions and FK dependencies.
4. Resolve the mutable `search_path` warning with a reviewed function migration (fixed safe `search_path` and schema-qualified references), and review the Auth leaked-password protection setting.
5. Stage the full Admin/Staff/two-workspace policy and adapter acceptance matrix before production planning.

## Proposed migration blueprint (design only; not executable SQL)

### Target record model

- Keep `vforge_records.user_id` as a required audit/last-writer identity for compatibility, but do not use it as the shared-record uniqueness key.
- Introduce a reviewed unique constraint/index on `(workspace_id, collection, id)` only after verifying no NULL workspace IDs and no duplicates (the latest audit found 152 NULL workspace IDs, so this remains blocked until an explicit mapping is reviewed and applied).
- Change the application adapter in the same release to read by explicit `workspace_id`, upsert on `workspace_id,collection,id`, and scope deletes by `workspace_id,collection,id`.
- Keep the existing primary key `(user_id,collection,id)` only as a temporary compatibility measure during the additive stage. A workspace-scoped unique index may support an interim upsert only after the NULL backfill is approved, but it does not make the final schema fully workspace-safe. Before general multi-workspace release, replace the primary key with `(workspace_id,collection,id)` or implement an equivalent workspace-scoped identity after checking every dependent foreign key and application assumption.
- Ensure all existing records retain their IDs and JSON payloads. Do not rewrite or regenerate IDs.

### Membership and authorization model

- Resolve an explicit active workspace and membership role after authentication. If membership lookup fails or returns no membership, fail closed; never default to Admin.
- SELECT on records: user must be a member of the row's workspace.
- INSERT: member must be Admin for `workspace_id`; `user_id` must equal `auth.uid()` unless a separately documented audit model is approved.
- UPDATE: Admin membership must be valid for the existing row and for the resulting row (`USING` and `WITH CHECK`); keep the workspace identity immutable during ordinary updates.
- DELETE: Admin membership in the row's workspace.
- Workspace table: member can read their own workspace; only an Admin may update workspace metadata. Workspace creation must be an explicit trusted bootstrap action.
- Membership table: members can read membership information needed for their own workspace; only an authorized Admin can add/remove/change members. A newly invited Staff member must not be able to self-promote.
- RLS on `vforge_workspaces` and `vforge_workspace_members` currently has zero policies in the supplied snapshot. Add a reviewed access model for both; do not assume browser access works today.
- Avoid RLS recursion by using a narrowly scoped membership-check helper if required. Any `SECURITY DEFINER` helper must use a fixed `search_path`, schema-qualified references, least-privilege execution grants, and no dynamic SQL. Its behavior and grants must be tested with real JWTs.
- The existing `vforge_set_updated_at()` trigger only sets `NEW.updated_at = now()`; preserve it.

### Safe release phases

1. **Snapshot and stop conditions:** take a fresh backup/export; record all row keys and payload hashes. Abort on changed counts, NULL workspace IDs, duplicate workspace keys, unexpected owner/workspace pairs, or unreviewed dependent foreign keys.
2. **Additive database phase:** add a unique workspace-record index concurrently where supported (or in a maintenance window if the migration runner requires a transaction); do not drop the current primary key. Add/verify only required grants and helper function after review.
3. **Policy phase:** in one reviewed transaction, replace the four existing permissive user-only policies on `vforge_records` with the workspace-member/Admin rules, and add policies for workspace and membership tables. Verify exact current policy names immediately before applying; do not use guessed names.
4. **App phase:** deploy a role-aware adapter that resolves membership, scopes every operation to workspace, uses the workspace conflict target, and fails closed. The app must not claim role security until database RLS is in place.
5. **Verification:** test with separate Admin and Staff JWTs and two workspaces using both the UI and direct PostgREST calls. Confirm Staff write/delete requests are rejected, cross-workspace reads return no rows, Admin operations work, and all 234 existing rows remain unchanged.
6. **Rollback:** stop writes and restore the previous app build first if app behavior fails. Revert only the new policies/helper/grants/index after confirming the rollback does not expose data; restore prior policy definitions exactly from the captured snapshot. Never restore by deleting or replacing record payloads. Keep the original database backup outside the project.

### Release blockers that remain

- The complete index output was partially clipped in the screenshot; names are visible but full index definitions are not all legible. Export/copy the index query result before deciding whether a new unique index is required.
- The current app's live deployment has not been tested against the target workspace schema.
- There are no confirmed separate Admin and Staff test accounts/two-workspace test fixtures.
- Browser backup download and end-to-end Google Sheets receipt remain unverified.
- This blueprint is not executable SQL and has not changed the live database.


## Application adapter compatibility audit (2026-12-06)

Inspection of the current release-branch `index.html` confirms the browser Supabase adapter is not yet workspace-aware:
- `rows(col)` filters by the current `user_id` and `collection`, not by `workspace_id`.
- `save(col,id,data)` writes only `user_id, collection, id, data, updated_at` and uses conflict target `user_id,collection,id`; it does not supply `workspace_id`.
- `remove(col,id)` filters by `user_id,collection,id`, not by workspace.
- The app has no verified membership/role resolution in this adapter.
- The existing `makeDbBackend(db)` is a separate Firestore-style backend and does not implement Supabase workspace membership.

**Decision:** do not apply a workspace RLS migration to this app version alone. A database-only change would be mismatched with the browser adapter: writes would omit the workspace ID and reads/deletes would remain user-scoped. The app adapter and SQL policies must be delivered as a coordinated release, with a fallback path and acceptance tests. Until then, keep PR #3 draft and do not merge/deploy.


## Application adapter contract for the next implementation pass

The browser adapter should not be switched to workspace mode until the database policy/helper layer is deployed and verified in a staging project. The implementation contract is:

1. On successful authentication, call a single reviewed workspace bootstrap/read operation that returns the user's allowed workspace ID and role. Never trust a workspace ID or role supplied by localStorage or a form without checking membership in the database.
2. Keep workspace context in memory only for the current session; refresh membership on session refresh and fail closed if membership is revoked or cannot be verified.
3. Route every collection read through `workspace_id=eq.<verified workspace>` and `collection=eq.<collection>`; rely on RLS as the security boundary.
4. On every save, send `workspace_id`, `user_id=auth.uid()`, `collection`, `id`, `data`, and `updated_at`; use `on_conflict=workspace_id,collection,id` only after the matching unique constraint exists.
5. On every delete, filter by verified `workspace_id`, collection, and ID; RLS must independently reject Staff deletes.
6. Do not perform a silent first-login import or automatic migration. The 234 current records have one observed owner, but 152 have no workspace assignment. Keep all payloads and IDs unchanged; only assign workspaces through an approved mapping.
7. If the membership/bootstrap endpoint fails, show a clear access error and do not fall back to user-only reads/writes under the new policy set.

### Required test matrix before enabling the adapter

- Admin can read, insert, update, and delete within the assigned workspace.
- Staff can read within the assigned workspace; insert, update, and delete are rejected both in UI and by direct PostgREST calls.
- A user from workspace B cannot read, mutate, or delete workspace A records, even if they guess record IDs.
- Workspace ID tampering in browser requests is rejected by RLS.
- Revoked membership stops access after the documented refresh/re-auth interval.
- Existing owner sees the same 234 record IDs and equivalent JSON payloads after rollout, after all NULL workspace IDs have been resolved through an approved mapping.
- Save/delete/refresh and 10-second polling behave correctly after changing the conflict target.
- Backup export still contains all ten application collections and can be opened as valid JSON.
- Sheets sync UI continues to describe request-queued versus receipt-confirmed states accurately.

This contract intentionally does not specify final executable policy SQL yet. The safe bootstrap design depends on how the first Admin and future Staff memberships will be provisioned without exposing privileged credentials in the browser.


## Bootstrap decision and key schema constraint

### Recommended bootstrap approach (pending approval and staging validation)

Use the existing verified workspace membership row as the initial Admin membership; do not create a public signup path that grants Admin. For future members, provision membership through an authenticated, server-side Supabase Edge Function (or another trusted server-side admin workflow) that verifies the caller is an Admin of the target workspace before inserting/updating membership. Never put a service-role key in the browser. The existing Admin should invite Staff through that trusted workflow; direct client writes to `vforge_workspace_members` must not be allowed for role changes.

A narrowly scoped SQL membership helper may be used by RLS to avoid recursive membership-table policies. If implemented as `SECURITY DEFINER`, it must have a fixed safe `search_path`, fully qualified table references, no dynamic SQL, minimal execution grants, and explicit tests for anon/authenticated/Admin/Staff/no-membership cases. The helper must not itself allow a caller to choose or self-assign a role.

### Important primary-key finding

The existing primary key `(user_id, collection, id)` is incompatible with a fully general multi-workspace model: the same user could legitimately create the same `collection/id` in two different workspaces, but the current key would collide. A unique index on `(workspace_id, collection, id)` alone does not remove that cross-workspace collision risk. The final migration should therefore plan to replace the primary key with `(workspace_id, collection, id)` (after validating all rows, nullability, dependent foreign keys, and app writes) or adopt an equivalent workspace-scoped identity design. Do not leave the existing PK in place and describe the schema as fully workspace-safe.

### Migration order adjustment

1. Keep the app and live DB unchanged while the adapter is built behind an explicit feature flag / non-production configuration.
2. In a staging Supabase project, create the reviewed helper and policies and test Admin/Staff JWTs before production.
3. Make `workspace_id` required only after confirming the live null count is zero immediately before migration.
4. Create/verify the workspace-scoped uniqueness, migrate primary key in a reviewed transaction/maintenance window, and check all FK dependencies before dropping the old PK.
5. Deploy the matching app adapter and database migration as a coordinated release, with the old app not pointed at the new policy set.
6. Run the acceptance matrix and compare all existing record IDs and payloads before enabling production traffic.

This recommendation is a design decision, not an applied migration. It needs staging validation and review of the complete index definitions/dependencies before executable SQL is finalized.
