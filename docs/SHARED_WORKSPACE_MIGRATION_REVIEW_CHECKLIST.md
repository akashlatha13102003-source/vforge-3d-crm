# Shared-workspace migration review checklist

Status: **draft / not approved for production**. This checklist is intended to accompany PR #3 and the security plan.

## Before generating executable migration SQL

- [ ] Capture the complete output of section 8 from the current live database, including every `indexdef`.
- [ ] Re-run preflight immediately before change and reconcile the current baseline of 234 rows (latest audit: 152 NULL `workspace_id`, 82 assigned); produce and review a row-level mapping for every NULL row before backfill. Verify zero NULLs and zero duplicate `(workspace_id, collection, id)` keys only after the approved mapping.
- [ ] Export current policy definitions verbatim, including `qual`, `with_check`, command, and role; do not rely on policy names alone.
- [ ] Inventory all foreign keys referencing `vforge_records(user_id, collection, id)` and all indexes/constraints affected by changing the primary key.
- [ ] Confirm the existing Admin membership row is the intended initial administrator.
- [ ] Choose and test a trusted provisioning path for adding/removing members; no client-side service-role key.
- [ ] Have a staging Supabase project with a separate Admin, Staff, and second workspace.

## Required coordinated changes

- [ ] Add workspace-scoped record identity and the matching upsert conflict target.
- [ ] Make the application load a verified workspace and role after login; fail closed if membership is missing.
- [ ] Scope every record read, save, and delete to the verified workspace.
- [ ] Replace—not merely supplement—the existing permissive user-only record policies.
- [ ] Add policies and least-privilege grants for workspace and membership tables.
- [ ] Preserve the timestamp trigger and every existing row's ID and JSON payload.
- [ ] Ensure settings, wastage, transfers, customers, sales, filaments, products, printers, marketing, and supplies all use the same verified workspace scope.

## Acceptance test matrix

| Scenario | Expected result |
|---|---|
| Admin reads/writes/deletes within own workspace | Allowed |
| Staff reads own workspace | Allowed |
| Staff inserts/updates/deletes | Rejected by RLS, including direct PostgREST |
| User from workspace B reads workspace A | No rows / denied |
| User tampers with workspace ID | Rejected by RLS |
| Membership removed or lookup fails | Access fails closed |
| Existing data after cutover | Same record IDs and payloads |
| Repeated upsert for same workspace/collection/ID | One stable row |
| Browser backup export | Valid JSON containing all ten collections |
| Google Sheets sync | UI distinguishes queued request from confirmed receipt |

## Rollback gates

- Stop the rollout if row counts, keys, or payload hashes differ unexpectedly.
- If the app fails after cutover, disable new writes and restore the previous app build before considering database rollback.
- Restore exact prior policy definitions from the captured snapshot; do not reconstruct them from memory.
- Do not delete or overwrite record payloads as part of rollback.
- Keep the database backup and exports outside the affected project.

No database migration has been run by this checklist.
## Latest read-only database baseline (2026-12-06)

- `vforge_records` contains 234 rows: 82 have a workspace assignment and 152 have NULL `workspace_id`.
- The 152 NULL rows must not be assigned automatically, even though the inspected database currently has one workspace and one owner.
- The current database has one Admin membership, four user-scoped record policies, and no policies or ordinary authenticated grants on the workspace and membership tables.
- A duplicate check returned no duplicate `(workspace_id, collection, id)` groups, but the NULL rows prevent creating/enforcing the target workspace identity.
- Production migration remains blocked until a row-level mapping, backup/hashes, full index/FK inventory, and staging Admin/Staff acceptance tests are reviewed.
