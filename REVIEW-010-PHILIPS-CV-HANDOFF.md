# Review handoff: migration 010 (Philips CV schema) and the runner's C1-Philips gate

Please review the commit on branch `dev` of `hhm_rpp_ge` titled **"Migration 010: Philips CV schema
…"** (`git log --oneline -3`; review it with `git show <that commit>`; if `HEAD` is a different commit,
say so and stop). Write findings to `REVIEW-010-PHILIPS-CV-CODEX.md`, as **P1 / P2 / P3**, each with a
concrete failure: a statement, catalog state or sequence → a refused or wrong apply, an object or row
the design doesn't allow, a broken GE stage, exposed PHI, or a down that doesn't restore. Say which
findings block applying 010 on prod. One round; it closes when findings converge.

## The design it implements

`hhm_rpp_philips` `PLAN-PHILIPS-CV-INSIGHTS.md`:
- **§8.2** (the tables, the catalog rows, the grants, the tests and rehearsal expected),
- **§8.4** as revised in **§8.10** (Q36–Q38: views, statuses `exact / resolved / added / split / edge`,
  rebuild per system-day, frozen days, memo reports), which the tables must be able to hold,
- **§8.3** (C1-Philips first; already on prod as `70b541f`) and **§8.6** (no text column).
The design was reviewed in two rounds (`REVIEW-CV12-DESIGN-CODEX.md`, `-2.md` in that repo); please
review the **migration against the design**, not the design again, except where the migration shows a
design choice can't work.

## What changed

| File | What |
|---|---|
| `migrations/010_philips_cv_schema.sql` | `insight.philips_cv_facts` (+ sequence, 1 index, 32 monthly partitions 2026-05 … 2028-12 on `host_local`, no default), `philips_cv_exports`, `philips_cv_export_spans` (+ index; FK to exports), `philips_cv_days`, `philips_cv_daily` (+ index), `philips_cv_codes`; **INSERT of the 17 `pcv.*` rows into `insight.metric_catalog`**; grants to `insight_writer` |
| `migrations/010_philips_cv_schema.down.sql` | revokes, drops the six tables (spans before exports), then `DELETE` of exactly the 17 keys |
| `migrations/lib/philips_gate.js`, `migrations/run.js` | `up` refuses version 10 unless `insight/verify_facts`, `insight/derive/verify`, `insight/findings/verify` **in the runner's own checkout** export `PHILIPS_AWARE === true` (a module that fails to load counts as not aware). Called right after the plan is printed, before any expected-state check |
| `migrations/test/m010.test.js` | 8 tests (objects, the 17 rows typed from the codes plan, partitions, keys, no text column, grants, down, 001–009 checksums = prod's `insight.schema_migrations` read 2026-11-30, the gate both ways and its place in `run.js`) |
| `migrations/test/m009.test.js` | its "only new migration" list limited to versions ≤ 009 |

## Evidence

- All 27 GE test files pass.
- Rehearsal: local PostgreSQL 14 throwaway cluster (prod is 16), the real runner, stub `log.*` / `alert.*`
  tables built from prod's column metadata, role `insight_writer`. Script and log:
  `~/philips_cv_evidence/cv12/m010/rehearse.sh`, `rehearse.log`. 001–009 `--apply`; **`up` from a
  worktree at `1a659ef` (pre-C1) carrying this runner and 010 → refused** by the gate; `roundtrip`
  (+145, down restored 519 catalog objects exactly); `up` dry run and `--apply` (+145 -0 ~0, no locks on
  protected relations); 25 behaviour checks as `insight_writer`; `down --to 9 --apply` (−145; 0 `pcv.*`
  rows, 0 relations).

## Judgement calls (please challenge)

1. **Catalog category (Q39, AGREED by the owner 2026-11-30).** 001's CHECK on
   `metric_catalog.category` doesn't allow the viewer groups (§8.2 said "category = group"); the rows use
   GE's vocabulary (faults `reliability`, use `utilization`, temperature `environment`, counters `tube`,
   identity `inventory`) and the group moves to `philips_cv_codes.viewer_group`. Any consumer that
   would mis-handle these categories (GE viewer code reading `metric_catalog` by category)?
2. **Rows written by a migration** (Q26) into a table `insight_writer` can also write (003 grants DML
   on `metric_catalog`; GE CV / MRI upsert their own rows). Anything in GE code that deletes or rewrites
   catalog rows outside its own prefix?
3. **The facts key and partitioning.** Unique `(system_id, host_local, event_hash, occurrence,
   metric_key, dim)`, PK `(id, host_local)`; rebuild per system-day deletes and inserts by diff (§8.4
   Q37). Can the rebuild (DELETE + INSERT in one transaction, possibly across a month boundary) hit a
   constraint the design doesn't expect? Is `host_local timestamp` without zone right for a DST
   fall-back hour (the same wall-clock second twice)?
4. **The gate** reads modules from the runner's own checkout. Is that the code that runs the GE CT
   stage on prod (`/home/prod/hhm_rpp_ge`, same checkout, cron)? Can the gate be passed while the
   running stage is older?
5. **Down:** dropping `philips_cv_facts` with data, then deleting catalog rows: any FK or lock problem
   with GE stages running concurrently (`ACCESS EXCLUSIVE` on new tables only?).
6. **PHI (§8.6):** no description, memo, message or attrs column; `code_key`, `dim`, `label` hold codes,
   fixed words, allow-listed names and hashes by the extract's rules. Is any column able to carry free
   text the design doesn't intend?

## Rules

- Read-only. No database, Redis or device connection; don't read any `.env`. Edit nothing except
  `REVIEW-010-PHILIPS-CV-CODEX.md`. No commit.
- If a finding needs a number from prod, write the SQL and why; don't run it.
- PHI: don't open `~/philips_cv_evidence/src/` or `out/db_*.json`.
