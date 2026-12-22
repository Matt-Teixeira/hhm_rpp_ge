# Review handoff: C1-Philips (GE CT verifiers select CT's catalog rows positively)

Please review the change on branch `dev` of `hhm_rpp_ge`: **`git show HEAD`** (the commit titled
"C1-Philips: …"). Write findings to `REVIEW-C1-PHILIPS-CODEX.md`, as **P1 / P2 / P3**, each with a
concrete failure: a catalog state or sequence → a GE stage that fails when it should pass, passes when
it should fail, or behaves differently on today's prod data. Say which findings block the deploy.
One round is planned; it closes once findings converge.

## Why

Philips CV (repo `hhm_rpp_philips`, plan `PLAN-PHILIPS-CV-INSIGHTS.md` **§8.3**, §8.1 row 2) will add
`pcv.*` rows to `insight.metric_catalog` (migration 010, 17 rows) and later `pcv_*` rows to
`insight.finding_catalog`; Philips CT will add `pct.*` / `pct_*`. GE CT's three verifiers counted the
shared catalogs **by exclusion** (`NOT LIKE 'cv.%' AND NOT LIKE 'mri.%'`, `left(…) <> 'cv_' / 'mri_'`),
so the first `pcv.*` row would fail GE CT's verify gate. C1 (GE CV) and C1-MRI added one exclusion
each; this change replaces the exclusions with a positive scope so no further modality needs a CT edit.
It must be **live on prod before 010 is applied**; it can ship alone (no `pcv` rows exist yet).

## What changed

| File | Change |
|---|---|
| `insight/ct_scope.js` (new) | `CT_METRIC_FAMILIES` / `CT_FINDING_FAMILIES`: the first segment of every key in CT's own registries (`rules/ge_ct`, `rules/ge_ct_derived`, `findings/rules`; split on `.` for metrics, `_` for findings). SQL predicates `split_part(<col>, '<sep>', 1) = ANY($n)`. `OTHER_PREFIXES` (`cv mri pcv pct`) is only asserted disjoint in tests, never used to select |
| `insight/verify_facts.js` | `CATALOG_SQL` scoped by `$2` = metric families; exports `PHILIPS_AWARE = true` |
| `insight/derive/verify.js` | `INVARIANTS_SQL` catalog count scoped by `$3`; exports `PHILIPS_AWARE = true` |
| `insight/findings/verify.js` | `CATALOG_SQL` scoped by `$1` = finding families; exports `PHILIPS_AWARE = true` |
| `insight/findings/run.js` | the **log-only** "not in the registry" list scoped to CT's finding families (it listed every `cv_` / `mri_` key) |
| `insight/test/ct_scope.test.js` (was `cv_scope.test.js`) | fake DB applying the verifier's own `split_part … = ANY($n)` with the real parameter, refusing any other catalog filter; GE CV / MRI / Philips CV / Philips CT keys; missing, changed and extra CT-family rows fail |
| `insight/cv/test/cv.test.js`, `insight/mri/test/mri.test.js` | their C1 checks assert the new predicate and that every real CV / MRI row is outside CT's families |

`CV_AWARE` / `MRI_AWARE` stay (GE CV's and GE MRI's `--apply` interlocks read them). The runner check
that refuses 010 unless the three verifiers export `PHILIPS_AWARE = true` (plan §8.2, §8.3) comes with
010, not here.

## Evidence (no prod access was used)

- All 26 test files pass; counts equal to before the change in the 25 existing ones; `ct_scope` 9.
- 10 mutations each fail `ct_scope.test.js`: the old exclusion filters back (3 statements), no scope,
  an empty or wrong family parameter, exact keys instead of families (both registries),
  `PHILIPS_AWARE = false`, a `pcv` family leaking into CT's.
- Local PostgreSQL 14 throwaway cluster, `standard_conforming_strings = off`, the three real statements
  with the real parameters over CT rows + `cv.` / `mri.` / `pcv.` / `pct.` / `cvx.` rows: 39 CT metric
  rows (2 derived), 13 CT finding rows equal to the registry; one extra `tube.*` row → 40.

## Judgement calls (please challenge)

1. **Families, not exact keys.** Exact keys would stop catching a stale CT row (a removed rule's
   `tube.old_metric`). Families keep that. The cost: a row in a family **no** CT rule uses (`cvx.x`,
   `mrix.x`) is no longer CT's to fail on; the old exclusion tests for those now pass by design. Is
   that acceptable, and is any CT family at risk of being used by another writer?
2. **Other readers of the shared catalogs.** I found: `findings/run.js` `COUNTS_SQL` (whole-table count,
   stats only), `load.js` rehearsal `catalog_rows` (stats only), GE CV / MRI `stage.js` rehearsal
   fingerprints and `findings/run.js` `OTHERS_SQL` (non-own rows before vs after their own run, so a
   concurrent catalog write by another writer aborts that run; 010 writes only at migration time).
   Did I miss a path that counts or compares shared catalog rows by exclusion?
3. **Today's prod data.** With only CT, GE CV and GE MRI rows, the new scope must keep exactly what
   C1 / C1-MRI kept (tested in the fake; families listed in `ct_scope.js`). Any key on prod that the
   registries don't predict (e.g. a CT key with an unexpected first segment)?
4. **Parameter binding.** pg-promise formats the JS family arrays as `array['…']`; `= ANY(…)` on
   `split_part(…)`. Any formatting or type issue (empty array, `text` vs `varchar`)?
5. **Deploying C1 alone** before 010 (and while GE CV / MRI stages run): anything order-dependent?

## Rules

- Read-only. No database, Redis or device connection; don't read any `.env`. Edit nothing except
  `REVIEW-C1-PHILIPS-CODEX.md`. No commit.
- If a finding needs a number from prod, write the SQL and why; don't run it.
