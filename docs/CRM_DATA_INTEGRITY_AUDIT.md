# VFORGE 3D CRM audit findings

Status: **in progress — read-only audit plus draft fixes; not a production certification**.
Audit snapshot: 2026-12-06.

## Scope reviewed so far

- Browser CRM logic for filament purchases, product recipes, production quantities, sales, Marketing, wastage, consumables, and backup validation.
- Supabase record schema, RLS, grants, workspace membership, trigger function metadata, and current row distribution (read-only).
- Google Sheets Apps Script receipt handling, rollback, report protection, Sync Log maintenance, and archive maintenance.
- Regression workflow results for the draft changes listed below.

## Confirmed findings and candidate fixes

| Priority | Finding | Current action / status |
|---|---|---|
| High | Editing a product recipe after production could rewrite historical filament usage because the stock ledger derived past consumption from the current recipe. | Draft PR #116 blocks recipe changes after recorded production. CI passed. |
| High | Reducing recorded production could restore filament/consumable stock that may already have been consumed. | Draft PR #118 blocks reductions that lower the quantity accounted as consumed. CI passed. |
| High | Consumable recipe quantities were treated as per-piece costs but were deducted only once from stock per product record. | Draft PR #117 scales stock usage by the greater of production and sold/marketed demand. CI passed. |
| High | Shared-workspace rollout is blocked by 152 of 234 `vforge_records` rows having NULL `workspace_id`. | Draft PR #119 updates the migration plan/checklist; no automatic mapping or database update. |
| High | Inventory sufficiency checks run in the browser against fetched snapshots; separate writes are not one database transaction. Concurrent clients can pass the same stale stock check and over-consume inventory. | Architecture risk remains open. A server-side transactional stock operation / movement ledger and concurrency tests are required before multi-user inventory writes are trusted. |
| High | Workspace access is not implemented end-to-end: the current adapter remains user-scoped, while workspace/member tables have no RLS policies and no ordinary authenticated grants in the inspected snapshot. | Shared-workspace adapter and RLS cutover remain blocked pending explicit row mapping, staging Admin/Staff tests, and coordinated migration. |
| Medium | Backup preview previously replaced a present malformed Marketing field with an empty array, hiding the invalid field from validation. | Draft PR #120 normalizes only a missing Marketing property and preserves malformed present values for validation. CI passed. |
| Medium | VFORGE sheet-protection removal failures were silently ignored. | Draft PR #115 attempts every VFORGE protection removal and reports failures. CI passed. |
| Medium | JSONP receipt polling could stall when a script loaded an HTML error/login page without invoking the callback. | Draft PR #114 adds a load watchdog and retry. CI passed. |

## Current Supabase baseline (read-only)

- Project status: ACTIVE_HEALTHY; region `ap-south-1`; PostgreSQL 17.6.1.
- `vforge_records`: 234 rows; 82 have a workspace ID; 152 have NULL `workspace_id`.
- One observed workspace, one membership with role `admin`, and one record owner in the inspected snapshot.
- Four permissive authenticated policies on `vforge_records` are scoped by `auth.uid() = user_id`; they are not workspace-role policies.
- `vforge_workspaces` and `vforge_workspace_members` have RLS enabled but no policies in the inspected snapshot; no ordinary authenticated grants were found on those tables.
- Current record primary key: `(user_id, collection, id)`. Final shared-workspace identity must be workspace-scoped or equivalent after reviewing dependencies.
- `public.vforge_set_updated_at()` is a non-SECURITY-DEFINER trigger function that sets `NEW.updated_at = now()`; Security Advisor flags mutable `search_path`.
- Security Advisor also reports leaked-password protection disabled.

## Additional concurrency risks

- **Supabase refresh-token rotation could race inside one CRM tab.** Multiple collection subscriptions may receive 401 responses together and independently refresh the same rotating token. Draft PR #122 adds an in-page single-flight refresh promise, resets it on success/failure, and adds concurrency regression tests. CI passed. This does not coordinate refreshes across separate browser tabs; cross-tab session coordination remains a separate review item.


- **Browser-local mode is not multi-tab transactional.** `makeLocalBackend()` loads complete collection arrays into each tab's memory and writes the whole array back to `localStorage`. There is no cross-tab revision check or storage-event reconciliation in this adapter. Two tabs with stale snapshots can overwrite one another's collection changes. Treat local mode as single-tab only until it is moved to a transactional store or given a verified cross-tab locking/version strategy.
- The client-side stock checks described above are also subject to stale snapshots and concurrent writes. A refresh before save reduces ordinary staleness but does not make the check atomic.
## Product history deletion and recipe safeguards

- **Duplicate product lines in one invoice could understate the pre-save stock warning.** Draft PR #126 aggregates quantities by product and combines recipe grams before warning about extra production and filament shortages. CI passed. This is a warning-accuracy improvement, not transactional stock enforcement.


- **Recipe edits could change historical usage when sales or Marketing existed before production was logged.** Draft PR #124 extends recipe immutability to production, sales, and Marketing demand. CI passed.
- **Deleting a produced or referenced product could remove the recipe needed to calculate historical filament and consumable usage.** Draft PR #125 blocks deletion when production exists or sales, Marketing, or branch transfers reference the product; unused unreferenced products remain deletable. CI passed.
## Backup validation

- **Recipe history also needed protection when sales or Marketing existed before production was logged.** Draft PR #124 extends the recipe immutability guard to production, sales, and Marketing demand, with regression coverage for zero-production records. CI status is pending.


- **Backup records without stable IDs were previously accepted by the read-only preview.** Draft PR #123 requires every record in each exported collection to have a non-empty string ID and keeps duplicate IDs as explicit warnings. The preview remains read-only; no restore/import path is introduced. CI passed.
## Google Sheets hardening status

- **A 60-second browser timeout was treated like a definitive failure even though the UI warned that Apps Script might still be processing.** The auto-sync retry path could therefore submit another full report while the earlier execution was still active. This branch shares one in-flight request across callers, extends receipt polling to five minutes, and suppresses automatic retries/queued follow-up syncs after an ambiguous timeout. It does not establish why a live Apps Script execution exceeds 60 seconds; production execution logs and Sync Log evidence are still required.

- Draft PRs #111–#113 address receipt commit ordering, best-effort receipt cleanup, and archive protection after partial failures.
- Draft PR #114 addresses JSONP receipt polling fallback.
- Draft PR #115 makes protection-removal errors visible.
- These are code-level changes only. Apps Script deployment and live Google Sheets behavior have not been changed or certified.

## Release and verification boundaries

- All changes remain in draft pull requests. None of these audit changes have been merged or deployed.
- No production Apps Script, Google Sheets, Supabase schema, RLS policy, grant, or record data has been changed.
- CI passing verifies the repository regression workflow for the relevant commit; it does not prove production deployment behavior.
- The audit is not complete. Remaining work includes broader frontend workflow review, concurrency-safe stock design, end-to-end backup/restore acceptance, staging workspace Admin/Staff tests, and production-observation planning.

## Required before a production release

1. Review and approve a row-level mapping for all 152 NULL workspace IDs; preserve row IDs and JSON payload hashes.
2. Take and verify an external backup, capture full index and foreign-key definitions, and rehearse rollback.
3. Implement transactional server-side stock checks/movements with idempotency and concurrency tests before enabling multiple staff to mutate shared inventory.
4. Complete workspace-aware adapter, membership provisioning, grants, and replacement RLS policies in staging with separate Admin/Staff accounts and two workspaces.
5. Validate Google Sheets Apps Script changes in a non-production deployment and verify receipt polling, rollback, report protection, and archive recovery.
6. Review Auth leaked-password protection and remediate the mutable function `search_path` warning.
7. Run full regression and acceptance matrices, then obtain explicit approval before merging or deploying.

