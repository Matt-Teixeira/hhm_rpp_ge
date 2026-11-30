# C1-Philips review

Reviewed branch `dev` in `hhm_rpp_ge`, following
`REVIEW-C1-PHILIPS-HANDOFF.md`.

**Target mismatch:** the requested `HEAD` is
`e970c1b863d3ec0e43473ebc37aabc26724cf062`,
“gzip_n_save: await the log.saved_files insert, bounded; MRI-5b deploy record”.
It is not the C1-Philips commit described in the handoff. The C1 implementation
is present as staged, unstaged and untracked working-tree changes. Accordingly,
the HEAD finding and the provisional working-tree assessment are distinguished
below. This is not approval of an unidentified C1 commit.

No database, Redis or device connection was made, and no `.env` file was read.
Only this review file was written; no commit or index change.

## P1

### P1-1 — The requested commit does not deliver C1-Philips

**Location:** requested commit HEAD; committed `insight/verify_facts.js`,
`insight/derive/verify.js`, `insight/findings/verify.js`.
**Blocks deploy: yes, deploying this HEAD as C1 before migration 010.**

`git show HEAD` changes the gzip helper, its tests and MRI documentation. Neither
`insight/ct_scope.js` nor `insight/test/ct_scope.test.js` exists in that commit.
The committed CT verifier still uses
`metric_key NOT LIKE 'cv.%' AND metric_key NOT LIKE 'mri.%'`; the C1 predicates
and `PHILIPS_AWARE` exports exist only in the working tree.

Concrete sequence: deploy this HEAD as the prerequisite C1 release, then apply
010's 17 `pcv.*` catalog rows. Those rows pass the committed exclusion filter.
With the measured 39 CT catalog rows, the CT verifiers count **56 instead of
39**. The catalog checks, including the CT stage rehearsal's verify gates,
fail although the CT catalog itself is correct. A future 010 runner enforcing
`PHILIPS_AWARE` would instead refuse the migration, because this HEAD lacks it.

Identify and review the actual C1 commit before deploying it as that prerequisite.
No issue is asserted here about deploying the gzip change for its original purpose.

## P2

### P2-1 — Registry-derived ownership forgets a family when its last rule is retired

**Location:** prepared, uncommitted `insight/ct_scope.js:21–22`; consumers in
`verify_facts.js`, `derive/verify.js`, `findings/verify.js` and
`findings/run.js`. **Blocks the current C1 deploy: no.** Resolve before retiring
the last rule of a CT family, or explicitly accept the narrower stale-row check.

Families preserve stale-row detection only while another current rule keeps the
family in the scope. For example, `inventory.product` is currently the sole CT
metric in the `inventory` family. Retire that rule without deleting its catalog
row. The new registry has 38 metrics, the family list drops `inventory`, and
the unchanged 39-row catalog is filtered down to 38. **The metric catalog
verification passes despite the stale CT-owned row.** The old exclusion filter
would still count 39 and fail against the new expected 38.

The same gap affects findings: remove the sole `air_calibration_overdue` rule,
leave its catalog row, and `air` disappears from the finding-family list.
Catalog equality and the newly scoped “not in the registry” diagnostic both
stop seeing that stale CT row, even with no stored findings for that key.

This differs from deliberately ignoring an unowned `cvx.*` row: a retired
`inventory.*` or `air_*` row was owned by CT. Retain explicit ownership of
retired families until catalog cleanup is complete, or require a checked cleanup
step when a family loses its last rule. Add a retirement test; the current
`tube.extra_metric` test retains other tube rules and cannot expose this case.

A pure in-memory check confirmed the metric sequence: 39 unchanged catalog rows,
38 new expected rows, 38 selected rows, and the stale inventory row excluded.
Today's unchanged registries retain all their families, so this does not prevent
shipping the prepared C1 change once its commit is identified and reviewed.

## P3

None.

## Five judgement calls

1. **Families versus exact keys.** The positive family predicate excludes the
   four named foreign namespaces and preserves extra-row detection within current
   CT families. P2-1 limits the claim about retired rules. The inspected GE CV/MRI
   registries and Philips plans use their own prefixes; no current writer
   collision was found. Ignoring wholly unowned families is the stated ownership
   tradeoff, not a finding by itself.

2. **Other catalog readers.** The search found no additional live catalog
   equality gate needing a Philips exclusion. CT loader/CLI/findings counts are
   statistics; GE CV/MRI verifiers select their own namespaces. Correct the
   handoff's concurrency description: the CV/MRI **stage** fingerprints execute
   only in rehearsal, within `REPEATABLE READ`, so concurrent foreign commits
   do not become visible between their checks. The normal live stages do not
   execute those fingerprints. CV's standalone findings rehearsal does have a
   foreign-row comparison without that isolation, but this C1 change performs
   no new catalog writes and does not introduce that concurrency behavior.

3. **Today's production catalog.** The existing read-only evidence
   `~/philips_cv_evidence/out/60_cv12_design_facts.tsv` records 18 CT metric
   families whose individual counts match the current registry exactly:
   39 CT metrics, plus nine GE CV and 23 GE MRI metrics. That snapshot supports
   equivalent metric selection at its measurement time. It does not establish
   current production state or provide all finding-catalog keys. Use the SQL
   below for the missing comparison; no production result is invented.

4. **Parameter binding.** Formatting the real statements with the installed
   pg-promise and their real argument arrays left no unbound parameters:
   facts uses family argument $2, derive $3, findings $1. Nonempty arrays become
   `array['…']`; an empty array formats as `'{}'`, whose array type is
   inferred from the text left operand of `ANY`. The families contain plain
   ASCII literals; there is no LIKE/backslash dependency. No binding failure
   was found. No PostgreSQL session was opened for this review.

5. **Deploying C1 alone.** Apart from P1-1's missing committed artifact, the
   prepared change adds read predicates and exports, and narrows a log-only
   query. It adds no catalog DML or migration. Existing `CV_AWARE` /
   `MRI_AWARE` exports remain true. No ordering dependency with concurrently
   running live GE CV/MRI stages was found; 010 still requires C1 first.

## Validation and limits

The three relevant working-tree suites passed **51/51 tests**, including the nine
CT-scope tests. Before loading them, the harness replaced dotenv's loader with
a no-op and blocked environment-file reads, network connections and filesystem
mutation methods. One dotenv call was suppressed. The harness and formatting/
retirement probes ran from stdin and created no files.

These results cover the prepared files, not a C1 commit at HEAD. The unrelated
gzip commit was inspected to establish the target mismatch, not subjected to a
separate gzip review. No mutation suite or local PostgreSQL rehearsal was rerun.

## SQL for the owner's session — not run

Compare the old and proposed selectors on the actual shared catalogs. Returned
keys are catalog keys, not source log text. Any row returned changes selection;
inspect its ownership before asserting production equivalence.

```sql
WITH families AS (
  SELECT ARRAY[
    'calibration','compliance','das','env','error','exam','inventory','ipc',
    'op','prep','process','scan','service','storage','system','tube','ui','xfer'
  ]::text[] metric,
  ARRAY[
    'abort','air','env','powered','prep','process','safe','tube','warmup'
  ]::text[] finding
), comparison AS (
  SELECT 'metric'::text kind, metric_key key,
         metric_key NOT LIKE 'cv.%'
           AND metric_key NOT LIKE 'mri.%' AS old_selected,
         split_part(metric_key, '.', 1) = ANY(families.metric) AS new_selected
  FROM insight.metric_catalog CROSS JOIN families
  UNION ALL
  SELECT 'finding', finding_key,
         left(finding_key, 3) <> 'cv_'
           AND left(finding_key, 4) <> 'mri_',
         split_part(finding_key, '_', 1) = ANY(families.finding)
  FROM insight.finding_catalog CROSS JOIN families
)
SELECT kind, key, old_selected, new_selected
FROM comparison
WHERE old_selected IS DISTINCT FROM new_selected
ORDER BY kind, key;
```
