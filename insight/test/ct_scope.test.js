"use strict";
// node insight/test/ct_scope.test.js   (no DB needed)
// C1-Philips (hhm_rpp_philips PLAN-PHILIPS-CV-INSIGHTS.md §8.3; replaces cv_scope.test.js of C1 and C1-MRI):
// the three CT verifiers count only CT's rows in the shared catalogs, selected POSITIVELY by CT's own key
// families (insight/ct_scope.js). GE CV (cv. / cv_), GE MRI (mri. / mri_), Philips CV (pcv. / pcv_) and
// Philips CT (pct. / pct_) rows must not change a CT result; a missing, changed or extra CT-family row must
// still fail it.
//
// The fake DB below holds the catalog tables in memory and applies the scope predicate it finds in the
// verifier's own SQL, `split_part(<column>, '<sep>', 1) = ANY($n)`, with PostgreSQL's split_part rules and
// the parameter the verifier really passes. A statement with any other filter on the catalog
// (NOT LIKE, left(), a second predicate) is refused, so a predicate that is missing, or a stale exclusion
// left beside it, fails here.
//
// CT code must not load insight/cv or insight/mri (the isolation tests in cv.test.js and mri.test.js), so
// the other modalities' keys here are copies: GE CV as of 2026-11-10, GE MRI as of 2026-11-16, Philips CV
// from hhm_rpp_philips PLAN-PHILIPS-CV-INSIGHTS-CODES.md, Philips CT from PLAN-PHILIPS-CT-INSIGHTS.md
// (2026-11-30); cv.test.js and mri.test.js check the real GE registries against the CT scope.
const test = require("node:test");
const assert = require("node:assert");
const { rules } = require("../rules/ge_ct");
const { derived_rules, DERIVED_KEYS } = require("../rules/ge_ct_derived");
const { catalog_rows: metric_catalog_rows } = require("../rules/engine");
const { catalog_rows: finding_catalog_rows, finding_rules } = require("../findings/rules");
const scope = require("../ct_scope");
const facts = require("../verify_facts");
const derive_verify = require("../derive/verify");
const findings_verify = require("../findings/verify");
const findings_run = require("../findings/run");

// ------------------------------------------------------------------ fake DB
// PostgreSQL split_part(s, sep, 1): the text before the first sep, or all of s when sep doesn't occur.
const split_part_1 = (s, sep) => { const i = s.indexOf(sep); return i < 0 ? s : s.slice(0, i); };
// the one scope predicate on col in a piece of SQL: { sep, param index }; throws on any other catalog filter
function scope_of(sql, col) {
  const found = [...sql.matchAll(new RegExp(`\\bsplit_part\\(${col}, '([^']*)', 1\\) = ANY\\(\\$(\\d+)\\)`, "g"))];
  assert.strictEqual(found.length, 1, `exactly one scope predicate on ${col}: ${sql.slice(0, 80)}`);
  assert.ok(!/NOT LIKE|\bleft\(|<>/.test(sql.replace(/= ANY\(\$1\)\)::int AS derived/, "")), `no other filter: ${sql.slice(0, 80)}`);
  return { sep: found[0][1], param: Number(found[0][2]) - 1 };
}
const keep = (rows, sql, col, params) => {
  const { sep, param } = scope_of(sql, col);
  return rows.filter((r) => params[param].includes(split_part_1(r[col], sep)));
};

function fake_db({ metric = [], finding = [] }) {
  return {
    async one(sql, p) {
      if (sql === facts.CATALOG_SQL) {
        const rows = keep(metric, sql, "metric_key", p);
        return { n: rows.length, derived: rows.filter((r) => p[0].includes(r.metric_key)).length };
      }
      if (sql === derive_verify.INVARIANTS_SQL) {
        const cat_sql = sql.match(/\(SELECT count\(\*\) FROM insight\.metric_catalog WHERE .*?\)::int AS catalog/s)[0];
        return { offset_breaks: 0, catalog: keep(metric, cat_sql, "metric_key", p).length,
          derived_in_catalog: metric.filter((r) => p[1].includes(r.metric_key)).length };
      }
      throw new Error(`unexpected one(): ${sql.slice(0, 80)}`);
    },
    async any(sql, p) {
      if (sql === findings_verify.CATALOG_SQL) return keep(finding, sql, "finding_key", p);
      if (/insight\.metric_catalog|insight\.finding_catalog/.test(sql)) throw new Error(`unexpected catalog read: ${sql.slice(0, 80)}`);
      return []; // facts, the reconcile SQL, findings SQL, last data day: empty
    },
  };
}

const CT_METRIC = [...metric_catalog_rows(rules), ...metric_catalog_rows(derived_rules)];
const CT_FINDING = finding_catalog_rows();
const metric = (keys) => keys.map((metric_key) => ({ metric_key }));
const finding = (keys, who) => keys.map((finding_key) => ({ finding_key, label: `${who} ${finding_key}`, description: who,
  category: "reliability", default_severity: "medium", rule_version: 1, customer_visible: false }));
const CV_METRIC = metric(["cv.error", "cv.detector_com_error", "cv.positioner_collision", "cv.anticollision_error", "cv.table_encoder_failure",
  "cv.pib_com_loss", "cv.emergency_backout", "cv.dose_export_rejected", "cv.worklist_query_failed"]);
const MRI_METRIC = metric(["mri.error", "mri.scans_ok", "mri.scans_failed", "mri.exam_started", "mri.sw_start", "mri.sw_stop", "mri.tps_reset",
  "mri.tps_reset_failed", "mri.process_death", "mri.prescan_failed", "mri.autoshim_inconclusive", "mri.coil_invalid", "mri.coil_fault",
  "mri.cooling_fault", "mri.rf_amp_fault", "mri.gradient_fault", "mri.receiver_fault", "mri.table_fault", "mri.door_sensor_fault",
  "mri.service_mode", "mri.pm_overdue", "mri.iq_warning", "mri.system_up"]);
// Philips CV: CT shares families with it by name (tube, inventory, error, ...), only under the pcv. prefix
const PCV_METRIC = metric(["pcv.error", "pcv.warning", "pcv.event", "pcv.connectivity", "pcv.remote_link", "pcv.archive_job", "pcv.collision",
  "pcv.generator_fault", "pcv.xray_not_possible", "pcv.temperature", "pcv.startup", "pcv.procedure", "pcv.run", "pcv.exposure_run",
  "pcv.tube_counter", "pcv.power_on_hours", "pcv.inventory"]);
const PCT_METRIC = metric(["pct.error", "pct.event", "pct.inventory", "pct.power_up", "pct.estop", "pct.shot", "pct.shot_not_ok",
  "pct.couch_fault", "pct.slipring_comm", "pct.series_cancel", "pct.daily_cal"]);
const CV_FINDING = finding(["cv_error_storm", "cv_detector_com_errors", "cv_anticollision_burst", "cv_table_encoder_fault", "cv_pib_com_loss"], "GE CV");
const MRI_FINDING = finding(["mri_failed_scans_high", "mri_cooling_fault", "mri_tps_reset_failures", "mri_process_crash_loop", "mri_prescan_failures",
  "mri_coil_fault", "mri_table_fault", "mri_image_quality_warning", "mri_pm_overdue", "mri_error_storm", "mri_unclean_restarts"], "GE MRI");
// hypothetical Philips finding keys (CV-4 / CT findings not yet built), named as CT's would be after the prefix
const PHILIPS_FINDING = finding(["pcv_tube_replaced", "pcv_error_storm", "pcv_env_temperature", "pct_tube_replaced", "pct_process_restart_loop"], "Philips");
const OTHER_METRIC = [...CV_METRIC, ...MRI_METRIC, ...PCV_METRIC, ...PCT_METRIC];
const OTHER_FINDING = [...CV_FINDING, ...MRI_FINDING, ...PHILIPS_FINDING];
const quiet = () => {};

const run_facts = async (m) => (await facts.verify_facts(fake_db({ metric: m }), 100)).ok;
const run_invariants = async (m) => (await derive_verify.check_invariants(fake_db({ metric: m }))).ok;
const run_findings = async (f) => {
  const r = await findings_verify.run_verify(fake_db({ finding: f }), { today: "2026-11-10", rows: [], log: quiet });
  return r.results.find((x) => x.name === "catalog = registry").ok;
};

// ------------------------------------------------------------------ tests
test("fake split_part follows PostgreSQL (field 1: before the first separator, or the whole text)", () => {
  assert.strictEqual(split_part_1("pcv.tube_counter", "."), "pcv");
  assert.strictEqual(split_part_1("tube_rotor_instability", "_"), "tube");
  assert.strictEqual(split_part_1("pcv_tube_replaced", "_"), "pcv");
  assert.strictEqual(split_part_1("tube", "_"), "tube");
  assert.strictEqual(split_part_1("", "."), "");
});

test("CT's families cover every key of its registries, and no other modality's prefix is one of them", () => {
  const mk = [...rules.map((r) => r.key), ...DERIVED_KEYS];
  for (const k of mk) assert.ok(scope.CT_METRIC_FAMILIES.includes(scope.metric_family(k)), `metric family of ${k} is listed`);
  for (const r of finding_rules) assert.ok(scope.CT_FINDING_FAMILIES.includes(scope.finding_family(r.key)), `finding family of ${r.key} is listed`);
  // today every listed family is in use; a retired family stays listed on purpose (P2-1), so this is a snapshot
  assert.deepStrictEqual([...scope.CT_METRIC_FAMILIES], [...new Set(mk.map(scope.metric_family))].sort());
  assert.deepStrictEqual([...scope.CT_FINDING_FAMILIES], [...new Set(finding_rules.map((r) => scope.finding_family(r.key)))].sort());
  for (const p of scope.OTHER_PREFIXES) {
    assert.ok(!scope.CT_METRIC_FAMILIES.includes(p), `metric family ${p}`);
    assert.ok(!scope.CT_FINDING_FAMILIES.includes(p), `finding family ${p}`);
  }
  // every copied foreign key really is outside CT's scope, and every CT row inside it
  assert.ok(OTHER_METRIC.every((r) => !scope.CT_METRIC_FAMILIES.includes(scope.metric_family(r.metric_key))));
  assert.ok(OTHER_FINDING.every((r) => !scope.CT_FINDING_FAMILIES.includes(scope.finding_family(r.finding_key))));
  assert.ok(CT_METRIC.every((r) => scope.CT_METRIC_FAMILIES.includes(scope.metric_family(r.metric_key))));
  assert.ok(CT_FINDING.every((r) => scope.CT_FINDING_FAMILIES.includes(scope.finding_family(r.finding_key))));
  assert.ok(Object.isFrozen(scope.CT_METRIC_FAMILIES) && Object.isFrozen(scope.CT_FINDING_FAMILIES));
});

test("C1 / C1-MRI / C1-Philips: the three CT verifiers declare CV_AWARE, MRI_AWARE and PHILIPS_AWARE", () => {
  for (const m of [facts, derive_verify, findings_verify]) {
    assert.strictEqual(m.CV_AWARE, true);
    assert.strictEqual(m.MRI_AWARE, true);
    assert.strictEqual(m.PHILIPS_AWARE, true);
  }
});

test("the scope, as the SQL text sees it: one positive predicate, no exclusions, no LIKE, no backslash", () => {
  assert.match(facts.CATALOG_SQL, /FROM insight\.metric_catalog\s+WHERE split_part\(metric_key, '\.', 1\) = ANY\(\$2\)$/);
  assert.match(derive_verify.INVARIANTS_SQL,
    /\(SELECT count\(\*\) FROM insight\.metric_catalog WHERE split_part\(metric_key, '\.', 1\) = ANY\(\$3\)\)::int AS catalog/);
  assert.ok(findings_verify.CATALOG_SQL.endsWith("FROM insight.finding_catalog WHERE split_part(finding_key, '_', 1) = ANY($1)"));
  for (const s of [facts.CATALOG_SQL, derive_verify.INVARIANTS_SQL, findings_verify.CATALOG_SQL]) {
    assert.ok(!s.includes("\\") && !/LIKE|left\(/.test(s), s.slice(0, 60));
  }
  assert.deepStrictEqual(keep(OTHER_METRIC, facts.CATALOG_SQL, "metric_key", [[], scope.CT_METRIC_FAMILIES]), []);
  assert.deepStrictEqual(keep(OTHER_FINDING, findings_verify.CATALOG_SQL, "finding_key", [scope.CT_FINDING_FAMILIES]), []);
});

test("verify_facts: CT catalog passes with any mix of GE CV / GE MRI / Philips rows; a wrong CT catalog fails", async () => {
  assert.strictEqual(await run_facts(CT_METRIC), true);
  for (const other of [CV_METRIC, MRI_METRIC, PCV_METRIC, PCT_METRIC, OTHER_METRIC]) assert.strictEqual(await run_facts([...CT_METRIC, ...other]), true);
  assert.strictEqual(await run_facts([...CT_METRIC.slice(1), ...OTHER_METRIC]), false, "a CT row missing, with every other modality's rows");
  assert.strictEqual(await run_facts([...CT_METRIC, { metric_key: "tube.extra_metric" }, ...PCV_METRIC]), false, "an extra CT-family row");
  assert.strictEqual(await run_facts([...CT_METRIC, { metric_key: "inventory.stale" }, ...PCV_METRIC]), false, "pcv.inventory is not CT's, inventory.* is");
  // before derive has run: per-row rules only, still exact
  const per_row = CT_METRIC.filter((r) => !DERIVED_KEYS.includes(r.metric_key));
  assert.strictEqual(await run_facts([...per_row, ...OTHER_METRIC]), true);
  assert.strictEqual(await run_facts([...per_row.slice(1), CT_METRIC.find((r) => r.metric_key === DERIVED_KEYS[0]), ...OTHER_METRIC]), false, "one derived row only");
  // the trade-off of positive selection (ct_scope.js): a row in a family no modality uses is no longer CT's to fail on
  assert.strictEqual(await run_facts([...CT_METRIC, { metric_key: "cvx.not_cv" }]), true);
});

test("verify-derive invariants: CT catalog passes with any mix of other rows; a wrong CT catalog fails", async () => {
  assert.strictEqual(await run_invariants(CT_METRIC), true);
  assert.strictEqual(await run_invariants([...CT_METRIC, ...OTHER_METRIC]), true);
  assert.strictEqual(await run_invariants([...CT_METRIC.slice(1), ...OTHER_METRIC]), false, "a CT row missing");
  assert.strictEqual(await run_invariants([...CT_METRIC, { metric_key: "tube.extra_metric" }, ...OTHER_METRIC]), false, "an extra CT-family row");
  assert.strictEqual(await run_invariants([...CT_METRIC.filter((r) => r.metric_key !== DERIVED_KEYS[0]), ...OTHER_METRIC]), false, "a derived row missing");
  const out = await derive_verify.check_invariants(fake_db({ metric: [...CT_METRIC, ...OTHER_METRIC] }));
  assert.match(out.lines[1], new RegExp(`catalog rows: ${CT_METRIC.length} \\(expected ${CT_METRIC.length}:`));
});

test("verify-findings catalog = registry: passes with any mix of other rows; a wrong CT row fails", async () => {
  assert.strictEqual(await run_findings(CT_FINDING), true);
  for (const other of [CV_FINDING, MRI_FINDING, PHILIPS_FINDING, OTHER_FINDING]) assert.strictEqual(await run_findings([...CT_FINDING, ...other]), true);
  assert.strictEqual(await run_findings([...CT_FINDING.slice(1), ...OTHER_FINDING]), false, "a CT row missing");
  const relabel = CT_FINDING.map((r, i) => (i === 0 ? { ...r, label: `${r.label} (changed)` } : r));
  assert.strictEqual(await run_findings([...relabel, ...OTHER_FINDING]), false, "a CT row differs");
  assert.strictEqual(await run_findings([...CT_FINDING, { ...CT_FINDING[0], finding_key: "tube_extra_finding" }, ...OTHER_FINDING]), false, "an extra CT-family row");
});

test("unchanged where it mattered: on CT + GE CV + GE MRI rows the scope keeps exactly what C1 / C1-MRI kept; Philips rows are what it fixes", () => {
  const old_metric = (k) => !k.startsWith("cv.") && !k.startsWith("mri."); // C1 / C1-MRI: NOT LIKE 'cv.%' AND NOT LIKE 'mri.%'
  const old_finding = (k) => k.slice(0, 3) !== "cv_" && k.slice(0, 4) !== "mri_";
  const ge = [...CT_METRIC, ...CV_METRIC, ...MRI_METRIC];
  const ge_f = [...CT_FINDING, ...CV_FINDING, ...MRI_FINDING];
  assert.deepStrictEqual(keep(ge, facts.CATALOG_SQL, "metric_key", [[], scope.CT_METRIC_FAMILIES]), ge.filter((r) => old_metric(r.metric_key)));
  assert.deepStrictEqual(keep(ge_f, findings_verify.CATALOG_SQL, "finding_key", [scope.CT_FINDING_FAMILIES]), ge_f.filter((r) => old_finding(r.finding_key)));
  // the old filters counted every Philips row as CT: the first pcv.* catalog row would have failed CT's verify gate
  assert.strictEqual([...CT_METRIC, ...PCV_METRIC].filter((r) => old_metric(r.metric_key)).length, CT_METRIC.length + PCV_METRIC.length);
  assert.strictEqual([...CT_FINDING, ...PHILIPS_FINDING].filter((r) => old_finding(r.finding_key)).length, CT_FINDING.length + PHILIPS_FINDING.length);
});

test("review C1-PHILIPS P2-1: retiring the last rule of a family keeps its family, so the stale catalog row still fails the check", () => {
  // inventory.product is CT's only inventory.* metric; air_calibration_overdue its only air_* finding
  assert.deepStrictEqual(rules.map((r) => r.key).filter((k) => k.startsWith("inventory.")), ["inventory.product"]);
  assert.deepStrictEqual(finding_rules.map((r) => r.key).filter((k) => k.startsWith("air_")), ["air_calibration_overdue"]);
  const ct_scope_src = require("node:fs").readFileSync(require.resolve("../ct_scope"), "utf8");
  assert.ok(!/require\(/.test(ct_scope_src), "the families don't follow the registries");
  // the rule retired, its catalog row left behind: the scope still counts it (39), the registry now expects 38
  const stale_metric = keep(CT_METRIC, facts.CATALOG_SQL, "metric_key", [[], scope.CT_METRIC_FAMILIES]);
  assert.ok(stale_metric.some((r) => r.metric_key === "inventory.product"));
  assert.strictEqual(stale_metric.length, CT_METRIC.length);
  assert.notStrictEqual(stale_metric.length, CT_METRIC.length - 1);
  const stale_finding = keep(CT_FINDING, findings_verify.CATALOG_SQL, "finding_key", [scope.CT_FINDING_FAMILIES]);
  assert.ok(stale_finding.some((r) => r.finding_key === "air_calibration_overdue"));
});

test("CT findings' log-only 'not in the registry' list is scoped to CT's families too", () => {
  const src = require("node:fs").readFileSync(require.resolve("../findings/run"), "utf8");
  assert.ok(src.includes("WHERE ${finding_scope(\"$2\")} AND finding_key <> ALL($1)"));
  assert.ok(src.includes("[finding_rules.map((r) => r.key), CT_FINDING_FAMILIES]"));
  assert.ok(typeof findings_run.JOB === "string" || findings_run.JOB !== undefined);
});
