"use strict";
// node --test migrations/test   (no DB needed)
// 012: Philips CV-4 findings (hhm_rpp_philips PLAN-PHILIPS-CV-INSIGHTS.md §12, Q68-Q86 AGREED 2026-12-22): the 8
// pcv_* insight.finding_catalog rows and api.philips_cv_findings_v (Q82). No table, column or grant. The rows are
// the Philips registry's; when the Philips checkout is present, they are compared with it here too.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { scanSql } = require("../lib/sqlscan");

const dir = path.join(__dirname, "..");
const read = (f) => fs.readFileSync(path.join(dir, f), "utf8");
const UP = read("012_philips_cv_findings.sql");
const DOWN = read("012_philips_cv_findings.down.sql");
const flat = (s) => s.replace(/\s+/g, " ");
const code_of = (src) => src.replace(/--.*$/gm, "").replace(/'(?:[^']|'')*'/g, "''");

const KEYS = ["pcv_error_storm", "pcv_warning_storm", "pcv_xray_not_possible", "pcv_tube_generator_fault", "pcv_mains_power_fault",
  "pcv_ippc_disk_failures", "pcv_archive_failures", "pcv_tube_changed"];
const COLS = ["finding_key", "label", "description", "category", "default_severity", "rule_version", "customer_visible"];

// the VALUES tuples of the one INSERT, parsed (strings with '' escapes, numbers, booleans)
function catalog_rows(src) {
  const ins = src.match(/^INSERT INTO insight\.finding_catalog \(([^)]*)\) VALUES\n([\s\S]*?);$/m);
  assert.ok(ins, "one INSERT into insight.finding_catalog");
  assert.deepStrictEqual(ins[1].split(", "), COLS);
  return ins[2].split(/\),\n/).map((t) => {
    const vals = [...t.replace(/^\s*\(/, "").replace(/\)$/, "").matchAll(/'((?:[^']|'')*)'|(\d+)|(true|false)/g)]
      .map((m) => (m[1] !== undefined ? m[1].replace(/''/g, "'") : m[2] !== undefined ? Number(m[2]) : m[3] === "true"));
    assert.strictEqual(vals.length, COLS.length, t.slice(0, 60));
    return Object.fromEntries(COLS.map((c, i) => [c, vals[i]]));
  });
}

test("012: one INSERT of pcv_* catalog rows, one view, one comment; nothing else", () => {
  const up = scanSql(UP, { filename: "012_philips_cv_findings.sql" });
  assert.deepStrictEqual(up.errors, []);
  assert.deepStrictEqual(up.freshCreates.map((c) => c.name), ["api.philips_cv_findings_v"]);
  assert.deepStrictEqual(up.drops, []);
  const heads = up.statements.map((s) => flat(s.sql).slice(0, 60));
  assert.strictEqual(heads.length, 3);
  assert.match(heads[0], /^INSERT INTO insight\.finding_catalog \(/);
  assert.match(heads[1], /^CREATE VIEW api\.philips_cv_findings_v AS /);
  assert.match(heads[2], /^COMMENT ON VIEW api\.philips_cv_findings_v IS /);
  const code = code_of(UP);
  assert.doesNotMatch(code, /\b(GRANT|REVOKE|UPDATE|DELETE|TRUNCATE|ALTER|DROP)\b/);
  assert.doesNotMatch(code, /\bCREATE (OR REPLACE |MATERIALIZED )?(TABLE|FUNCTION|INDEX|SEQUENCE|TRIGGER)\b|\bCREATE OR REPLACE\b/);
  assert.doesNotMatch(code, /\binsight\.(metric_catalog|job_state|philips_cv_\w+|ge_\w+)\b/, "no other insight object");
});

test("012 catalog rows: the 8 agreed keys, internal, the shared vocabularies", () => {
  const rows = catalog_rows(UP);
  assert.deepStrictEqual(rows.map((r) => r.finding_key), KEYS);
  for (const r of rows) {
    assert.match(r.finding_key, /^pcv_[a-z][a-z0-9_]*$/);
    assert.strictEqual(r.customer_visible, false, r.finding_key);
    assert.strictEqual(r.rule_version, 1, r.finding_key);
    assert.ok(["utilization", "tube", "reliability", "compliance", "environment", "inventory"].includes(r.category), r.finding_key);
    assert.ok(["info", "low", "medium", "high"].includes(r.default_severity), r.finding_key);
    assert.ok(r.label.startsWith("Philips CV ") && r.description.length > 40, r.finding_key);
  }
  const by = Object.fromEntries(rows.map((r) => [r.finding_key, r]));
  assert.deepStrictEqual([by.pcv_mains_power_fault.category, by.pcv_mains_power_fault.default_severity], ["environment", "low"]);
  assert.deepStrictEqual([by.pcv_tube_changed.category, by.pcv_tube_changed.default_severity], ["tube", "info"]);
  assert.strictEqual(by.pcv_archive_failures.default_severity, "low");
  // GE CT selects its own key families (insight/ct_scope.js): pcv is not one of them
  const { CT_FINDING_FAMILIES, OTHER_PREFIXES } = require("../../insight/ct_scope");
  assert.ok(OTHER_PREFIXES.includes("pcv") && !CT_FINDING_FAMILIES.includes("pcv"));
});

test("012 catalog rows = the Philips registry (hhm_rpp_philips findings/rules.js), when that checkout is here", (t) => {
  // the sibling checkout (~/apps/hhm_rpp_philips), HHM_RPP_PHILIPS_DIR, or the pre-docker ~/hep3 layout
  const REL = "insight/philips_cv/findings/rules.js";
  const reg = [process.env.HHM_RPP_PHILIPS_DIR, path.resolve(__dirname, "../../../hhm_rpp_philips"), path.join(os.homedir(), "hep3/hhm_rpp_philips")]
    .filter(Boolean).map((d) => path.join(d, REL)).find((f) => fs.existsSync(f));
  if (!reg) return t.skip("hhm_rpp_philips checkout with the Philips CV registry not found");
  assert.deepStrictEqual(catalog_rows(UP), require(reg).pcv_catalog_rows());
});

test("012 view: source philips_cv only, catalog labels, GE's findings columns", () => {
  const body = flat(UP.match(/^CREATE VIEW api\.philips_cv_findings_v AS\n([\s\S]*?);$/m)[1]).trim();
  assert.strictEqual(body, "SELECT f.system_id, f.finding_key, c.label, c.category, c.description, c.customer_visible, f.source, f.status, f.severity, "
    + "f.opened_at, f.resolved_at, f.data_through, f.window_start, f.window_end, f.observed, f.baseline, f.evidence, f.rule_version, f.last_evaluated "
    + "FROM insight.findings f JOIN insight.finding_catalog c ON c.finding_key = f.finding_key WHERE f.source = 'philips_cv'");
  assert.match(UP, /device wall-clock times written as UTC/, "the comment says the instants are wall clock (Q85)");
});

test("012 down: drops the view, deletes the philips_cv findings, then exactly the 8 catalog rows; no CASCADE", () => {
  const down = scanSql(DOWN, { filename: "012_philips_cv_findings.down.sql" });
  assert.deepStrictEqual(down.errors, []);
  assert.deepStrictEqual(down.netDrops.map((d) => d.name), ["api.philips_cv_findings_v"]);
  const lines = DOWN.split("\n").filter((l) => l && !l.startsWith("--"));
  assert.deepStrictEqual(lines.slice(0, 2), ["DROP VIEW api.philips_cv_findings_v;", "DELETE FROM insight.findings WHERE source = 'philips_cv';"]);
  const keys = lines[2].match(/^DELETE FROM insight\.finding_catalog WHERE finding_key IN \((.*)\);$/)[1].split(", ").map((k) => k.replace(/'/g, ""));
  assert.deepStrictEqual(keys, KEYS);
  assert.strictEqual(lines.length, 3);
  assert.doesNotMatch(code_of(DOWN), /\bCASCADE\b|\bTABLE\b|\b(INSERT|UPDATE|TRUNCATE|GRANT|REVOKE)\b/);
});

test("001-011 are unchanged: 010 and 011 as applied on prod (insight.schema_migrations, read 2026-12-22); 012 is the only new one", () => {
  const sha = (f) => crypto.createHash("sha256").update(read(f), "utf8").digest("hex");
  assert.strictEqual(sha("011_philips_cv_viewer_views.sql"), "9204e26f7092c98d2fc111580a06b33d6bc9fb793f93f32135a43a1b424a39a8");
  assert.strictEqual(sha("011_philips_cv_viewer_views.down.sql"), "77caee3045bf23f948e32c3a7e366575de9be67ad60c00dcd12cfacc04140afe");
  assert.strictEqual(sha("010_philips_cv_schema.sql"), "fe7b0e224d28c0628d5d7abede1693c87b74e3e99ffa0325b8adc7b344155e00");
  const versions = fs.readdirSync(dir).filter((f) => /^\d{3}_.*\.sql$/.test(f) && !f.endsWith(".down.sql")).map((f) => f.slice(0, 3)).sort();
  assert.deepStrictEqual(versions, ["001", "002", "003", "004", "005", "006", "007", "008", "009", "010", "011", "012"], "012 is the only new migration");
});
