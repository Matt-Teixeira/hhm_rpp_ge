"use strict";
// node --test migrations/test   (no DB needed)
// 013: Philips MRI schema (hhm_rpp_philips PLAN-PHILIPS-MRI-INSIGHTS.md §8; Q1-Q25 AGREED 2026-12-28). New insight
// objects only, plus the 16 pmr.* metric_catalog rows (as Philips CV Q26).
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { scanSql } = require("../lib/sqlscan");
const ct_scope = require("../../insight/ct_scope");

const dir = path.join(__dirname, "..");
const read = (f) => fs.readFileSync(path.join(dir, f), "utf8");
const UP = read("013_philips_mri_schema.sql");
const DOWN = read("013_philips_mri_schema.down.sql");
const flat = (s) => s.replace(/\s+/g, " ");
const code_of = (src) => src.replace(/--.*$/gm, "").replace(/'(?:[^']|'')*'/g, "''"); // comments and string literals out

const MONTHS = [];
for (let y = 2026, m = 7; y < 2029; m === 12 ? (y++, m = 1) : m++) MONTHS.push([y, m]);
const pad = (m) => String(m).padStart(2, "0");
const next = ([y, m]) => (m === 12 ? [y + 1, 1] : [y, m + 1]);

const TABLES = ["insight.philips_mri_facts", "insight.philips_mri_captures", "insight.philips_mri_tallies", "insight.philips_mri_magnet_facts",
  "insight.philips_mri_daily", "insight.philips_mri_families"];
const CREATED = ["insight.philips_mri_facts_id_seq", "insight.philips_mri_facts", "insight.philips_mri_facts_sys_metric_local_idx",
  "insight.philips_mri_facts_sys_capture_idx", ...MONTHS.map(([y, m]) => `insight.philips_mri_facts_${y}_${pad(m)}`),
  "insight.philips_mri_captures", "insight.philips_mri_captures_sys_lo_idx", "insight.philips_mri_tallies", "insight.philips_mri_tallies_sys_day_idx",
  "insight.philips_mri_magnet_facts", "insight.philips_mri_magnet_facts_sys_local_idx", "insight.philips_mri_daily",
  "insight.philips_mri_daily_metric_day_idx", "insight.philips_mri_families"];
// the v1 metrics of hhm_rpp_philips PLAN-PHILIPS-MRI-INSIGHTS-CODES.md §1 (15) plus pmr.trace (Q20), typed here, not generated
const PMR_KEYS = ["pmr.error", "pmr.warning", "pmr.fatal", "pmr.spectrometer", "pmr.hw", "pmr.coil", "pmr.physio", "pmr.connectivity",
  "pmr.magnet_event", "pmr.magnet_selftest", "pmr.scan", "pmr.scan_aborted", "pmr.image", "pmr.trace", "pmr.gradient_load", "pmr.gradient_temp"];
const FACT_KEYS = ["pmr.error", "pmr.warning", "pmr.fatal", "pmr.scan", "pmr.scan_aborted", "pmr.gradient_temp", "pmr.gradient_load",
  "pmr.spectrometer", "pmr.hw", "pmr.coil", "pmr.physio", "pmr.connectivity"];

function catalog_rows(src) {
  const ins = src.match(/INSERT INTO insight\.metric_catalog \(([^)]*)\) VALUES\s*([\s\S]*?);\s*$/m);
  assert.ok(ins, "one INSERT into insight.metric_catalog");
  const cols = ins[1].split(",").map((s) => s.trim());
  return [...ins[2].matchAll(/\(\s*((?:'(?:[^']|'')*'|NULL|true|false|\d+)(?:\s*,\s*(?:'(?:[^']|'')*'|NULL|true|false|\d+))*)\s*\)/g)].map((m) => {
    const vals = [...m[1].matchAll(/'((?:[^']|'')*)'|(NULL|true|false|\d+)/g)].map((v) => (v[1] !== undefined ? v[1].replace(/''/g, "'")
      : v[2] === "NULL" ? null : v[2] === "true" ? true : v[2] === "false" ? false : Number(v[2])));
    assert.strictEqual(vals.length, cols.length, m[1].slice(0, 60));
    return Object.fromEntries(cols.map((c, i) => [c, vals[i]]));
  });
}

test("013 creates exactly its new Philips MRI objects (no drop, no re-create, nothing outside insight.philips_mri_*)", () => {
  const up = scanSql(UP, { filename: "013_philips_mri_schema.sql" });
  assert.deepStrictEqual(up.errors, []);
  assert.strictEqual(CREATED.length, 43);
  assert.deepStrictEqual(up.freshCreates.map((c) => c.name).sort(), [...CREATED].sort());
  assert.deepStrictEqual(up.creates.map((c) => c.name).sort(), [...CREATED].sort(), "nothing re-created");
  assert.deepStrictEqual(up.drops, []);
  for (const s of up.statements) {
    const head = flat(s.sql);
    if (/^ALTER /i.test(head)) assert.match(head, /^ALTER SEQUENCE insight\.philips_mri_facts_id_seq OWNED BY insight\.philips_mri_facts\.id$/);
    if (/^(GRANT|REVOKE) /i.test(head)) {
      assert.doesNotMatch(head.replace(/insight\.philips_mri_\w+/g, ""), /insight\.|api\./, head);
      assert.match(head, / TO insight_writer$/, head);
    }
    if (/^COMMENT ON /i.test(head)) assert.match(head, /^COMMENT ON (TABLE|COLUMN) insight\.philips_mri_/);
    if (/^CREATE /i.test(head)) assert.match(head, /^CREATE (SEQUENCE|TABLE|INDEX \w+ ON) insight\.philips_mri_/, head);
    if (/^INSERT /i.test(head)) assert.match(head, /^INSERT INTO insight\.metric_catalog \(/, head);
  }
  const code = code_of(UP);
  assert.doesNotMatch(code, /\bge_ct_|\bge_cv_|\bge_mri_|\bphilips_cv_|\blog\.|\bmag\.|\bpublic\.|\balert\.|\bapi\./,
    "never names a GE, Philips CV, log, mag, public, alert or api object");
  const no_grants = code.replace(/^(GRANT|REVOKE)\b[^;]*;/gm, "");
  assert.doesNotMatch(no_grants, /\bCREATE (OR REPLACE )?(VIEW|FUNCTION)\b|\bUPDATE\b|\bDELETE\b|\bTRUNCATE\b/, "no views, functions, updates or deletes");
  for (const t of ["finding_catalog", "findings", "job_state", "system_capabilities"]) assert.doesNotMatch(code, new RegExp(String.raw`\binsight\.${t}\b`), t);
  for (const m of code.matchAll(/[^\n]*\binsight\.metric_catalog\b[^\n]*/g)) {
    assert.match(m[0], /REFERENCES insight\.metric_catalog \(metric_key\)|^INSERT INTO insight\.metric_catalog \(/, m[0]);
  }
});

test("013 writes exactly the 16 pmr.* catalog rows: the codes plan's keys, internal, metric_catalog's vocabularies", () => {
  const rows = catalog_rows(UP);
  assert.deepStrictEqual(rows.map((r) => r.metric_key), PMR_KEYS);
  const CATS = ["utilization", "tube", "reliability", "compliance", "environment", "inventory"]; // 001's CHECK
  const KINDS = ["event", "gauge", "counter", "text"];
  for (const r of rows) {
    assert.match(r.metric_key, /^pmr\.[a-z0-9_]+$/);
    assert.match(r.metric_key, /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/, "001's key CHECK");
    assert.ok(CATS.includes(r.category), `${r.metric_key} category ${r.category}`);
    assert.ok(KINDS.includes(r.value_kind), `${r.metric_key} value_kind ${r.value_kind}`);
    assert.strictEqual(r.customer_visible, false, r.metric_key);
    assert.strictEqual(r.rule_version, 1, r.metric_key);
    assert.ok(r.label && r.description, r.metric_key);
    assert.doesNotMatch(r.description, /patient|accession|birth|\b\d{6,}\b/i, r.metric_key);
  }
  const by = Object.fromEntries(rows.map((r) => [r.metric_key, r]));
  assert.deepStrictEqual([by["pmr.gradient_temp"].value_kind, by["pmr.gradient_temp"].unit, by["pmr.gradient_temp"].category], ["gauge", "°C", "environment"]);
  assert.deepStrictEqual([by["pmr.gradient_load"].value_kind, by["pmr.gradient_load"].unit, by["pmr.gradient_load"].category], ["gauge", "%", "utilization"]);
  assert.deepStrictEqual(rows.filter((r) => r.model_specific).map((r) => r.metric_key), ["pmr.gradient_load", "pmr.gradient_temp"]);
  assert.deepStrictEqual(rows.filter((r) => r.unit !== null).map((r) => r.metric_key), ["pmr.gradient_load", "pmr.gradient_temp"]);
  assert.deepStrictEqual(rows.filter((r) => r.category === "utilization").map((r) => r.metric_key),
    ["pmr.scan", "pmr.scan_aborted", "pmr.image", "pmr.trace", "pmr.gradient_load"]);
});

test("pmr is outside GE CT's key families, so CT's positive catalog scope never counts a pmr.* row", () => {
  assert.ok(!ct_scope.CT_METRIC_FAMILIES.includes("pmr"));
  assert.ok(!ct_scope.CT_FINDING_FAMILIES.includes("pmr"));
  assert.ok(ct_scope.OTHER_PREFIXES.includes("pmr"), "pmr is a known other prefix (asserted disjoint by ct_scope.test.js)");
  for (const k of PMR_KEYS) assert.ok(!ct_scope.CT_METRIC_FAMILIES.includes(ct_scope.metric_family(k)), k);
});

test("013 facts: monthly partitions on the device wall clock, 2026-07 to 2028-12, contiguous, no default", () => {
  const f = flat(UP);
  assert.ok(f.includes(") PARTITION BY RANGE (host_local);"));
  const parts = [...UP.matchAll(/CREATE TABLE insight\.(philips_mri_facts_\d{4}_\d{2}) PARTITION OF insight\.philips_mri_facts\s+FOR VALUES FROM \('([^']+)'\) TO \('([^']+)'\);/g)];
  assert.strictEqual(MONTHS.length, 30);
  assert.strictEqual(parts.length, MONTHS.length);
  parts.forEach((p, i) => {
    const [y, m] = MONTHS[i];
    const [ny, nm] = next(MONTHS[i]);
    assert.strictEqual(p[1], `philips_mri_facts_${y}_${pad(m)}`);
    assert.strictEqual(p[2], `${y}-${pad(m)}-01 00:00:00`);
    assert.strictEqual(p[3], `${ny}-${pad(nm)}-01 00:00:00`);
  });
  assert.doesNotMatch(f, /\bDEFAULT PARTITION\b|PARTITION OF insight\.philips_mri_facts DEFAULT/);
});

test("013 keys and checks: source-row identity, metric lists per table, value rules, no text column (Q5, Q11, Q21)", () => {
  const f = flat(UP);
  assert.ok(f.includes("CONSTRAINT philips_mri_facts_key UNIQUE (source_id, source_capture_datetime, metric_key, dim, host_local)"));
  assert.ok(f.includes("PRIMARY KEY (id, host_local)"));
  const list = (name) => {
    const m = f.match(new RegExp(String.raw`CONSTRAINT ${name} CHECK \(metric_key IN \(([^)]*)\)\)`));
    assert.ok(m, name);
    return [...m[1].matchAll(/'([^']*)'/g)].map((x) => x[1]);
  };
  assert.deepStrictEqual(list("philips_mri_facts_metric"), FACT_KEYS);
  assert.deepStrictEqual(list("philips_mri_tallies_metric"), ["pmr.trace", "pmr.image"]);
  // every catalog key is stored somewhere: facts, tallies or magnet facts
  assert.deepStrictEqual([...FACT_KEYS, "pmr.trace", "pmr.image", "pmr.magnet_event", "pmr.magnet_selftest"].sort(), [...PMR_KEYS].sort());
  assert.ok(f.includes("CONSTRAINT philips_mri_facts_value CHECK ((metric_key IN ('pmr.gradient_temp','pmr.gradient_load')) = (value_num IS NOT NULL))"));
  assert.ok(f.includes("PRIMARY KEY (system_id, capture_datetime, local_day, metric_key, dim)"));
  assert.ok(f.includes("FOREIGN KEY (system_id, capture_datetime) REFERENCES insight.philips_mri_captures (system_id, capture_datetime)"));
  assert.ok(f.includes("PRIMARY KEY (system_id, source, event_hash)"));
  assert.ok(f.includes("event_hash bytea NOT NULL CHECK (octet_length(event_hash) = 32)"));
  assert.ok(f.includes("(source = 'rmmu_magnet' AND metric_key = 'pmr.magnet_event' AND value_num IS NULL) OR (source = 'stt_magnet' AND metric_key = 'pmr.magnet_selftest' AND value_num IS NOT NULL AND value_num IN (0, 1))"));
  assert.ok(f.includes("CONSTRAINT philips_mri_daily_pmr_metric CHECK (metric_key LIKE 'pmr.%')"));
  assert.ok(f.includes("value_p95 double precision"));
  assert.ok(f.includes("CHECK (dim_key LIKE '%|%')"));
  // PHI: no message / template / code / free-text column in any table (Q5, Q11, Q21)
  assert.doesNotMatch(code_of(UP), /\b(description|message|template|memo|attrs|code_1|code_2|group_1|process_id|pid|patient\w*|value_text)\s+(text|jsonb|json|varchar|integer|bigint)/i);
  const text_cols = [...code_of(UP).matchAll(/^\s+(\w+)\s+text\b/gm)].map((m) => m[1]).sort();
  assert.deepStrictEqual([...new Set(text_cols)], ["dim", "dim_key", "label", "metric_key", "source", "system_id"], "the only text columns");
});

test("013 grants: DML on the six tables and the sequence to insight_writer only; down revokes exactly them", () => {
  const grants = [...UP.matchAll(/^GRANT [^;]+;/gm)].map((m) => flat(m[0]));
  assert.deepStrictEqual(grants, [
    "GRANT SELECT, INSERT, UPDATE, DELETE ON insight.philips_mri_facts, insight.philips_mri_captures, insight.philips_mri_tallies, insight.philips_mri_magnet_facts, insight.philips_mri_daily, insight.philips_mri_families TO insight_writer;",
    "GRANT USAGE, SELECT ON SEQUENCE insight.philips_mri_facts_id_seq TO insight_writer;",
  ]);
  const revokes = [...DOWN.matchAll(/^REVOKE [^;]+;/gm)].map((m) => flat(m[0]));
  assert.deepStrictEqual(revokes.sort(), grants.map((g) => g.replace(/^GRANT/, "REVOKE").replace(/ TO insight_writer;$/, " FROM insight_writer;")).sort());
});

// The Philips MRI job rows go with the tables (Codex MRI round 2 P2-3): exactly this statement, nothing else of job_state.
const JOB_ROWS = "DELETE FROM insight.job_state WHERE job_name LIKE 'philips\\_mri\\_%';";

test("013 down deletes the philips_mri_* job_state rows (one exact statement), nothing else of job_state", () => {
  assert.strictEqual(DOWN.split("\n").filter((l) => l === JOB_ROWS).length, 1);
  assert.strictEqual((code_of(DOWN).match(/\bjob_state\b/g) || []).length, 1);
});

test("013 down drops exactly the six tables, then deletes exactly the 16 catalog rows; no CASCADE", () => {
  const down = scanSql(DOWN, { filename: "013_philips_mri_schema.down.sql" });
  assert.deepStrictEqual(down.errors, []);
  assert.deepStrictEqual(down.creates, []);
  assert.deepStrictEqual(down.netDrops.map((d) => d.name).sort(), [...TABLES].sort());
  const code = code_of(DOWN.split("\n").filter((l) => l !== JOB_ROWS).join("\n"));
  assert.doesNotMatch(code, /\bCASCADE\b|\bge_ct_|\bge_cv_|\bge_mri_|\bphilips_cv_|\bfindings\b|\bjob_state\b|\bapi\./);
  const drops = [...DOWN.matchAll(/^DROP TABLE (insight\.\w+);/gm)].map((m) => m[1]);
  assert.ok(drops.indexOf("insight.philips_mri_tallies") < drops.indexOf("insight.philips_mri_captures"), "tallies (FK) before captures");
  const del = DOWN.match(/^DELETE FROM insight\.metric_catalog WHERE metric_key IN \(([^)]*)\);$/m);
  assert.ok(del, "one DELETE of the catalog rows, by exact key");
  assert.deepStrictEqual([...del[1].matchAll(/'([^']*)'/g)].map((m) => m[1]), PMR_KEYS);
  assert.ok(DOWN.indexOf("DELETE FROM insight.metric_catalog") > DOWN.lastIndexOf("DROP TABLE"), "rows deleted after the tables that reference them");
  assert.doesNotMatch(code.replace(/^(GRANT|REVOKE)\b[^;]*;/gm, "").replace(/^DELETE FROM insight\.metric_catalog WHERE metric_key IN \([^)]*\);$/m, ""),
    /\b(INSERT|UPDATE|DELETE|TRUNCATE)\b/, "the one DELETE is the only row write");
});

test("001-012 are unchanged: the checksums applied on prod (insight.schema_migrations, read 2026-12-28); 013 is the only new one", () => {
  const sha = (f) => crypto.createHash("sha256").update(read(f), "utf8").digest("hex");
  const APPLIED = {
    "001_insight_schema": ["b357ecc595ac864a3f1369ae92482f916437b10bdd2e327c6971b10aa6f4aed4", "cff57eac1b9261aae604ce33be77e75b19b2ea889cb13ef0cb7f092080cf4db5"],
    "002_api_views": ["b1aca4af3253463f2d87b314bd196c117c334b672703b26116e327fb6c6a2640", "8601dc5433614e22b18a75b231739a59c6619c2255044841c688d4b02c457947"],
    "003_phase2_writer_and_wallclock": ["98f5fc6c4b25fda65f98a3c6d99e65beb833f2672864ae0a88176f32527525a1", "291b44493fc87c517e64631d3a2ec1f6363d38cea99799f5b91656f04a023e9f"],
    "004_phase3_derive": ["0e4ed5f951f887b582c078e17b22cb0913f86c76b59d84e4793d9115932d7df5", "a486e26a1c7901827d8471895042b25407724ec5fa79e97f4e851056958cc601"],
    "005_phase4_findings": ["a009e418053038d54744ac508b25df8f853c2c7661ee17ef5727c56e35853261", "d3c324a7a51bd4f2d5c9da8054fcffeb01d6e13571dddda78fed8bd7d8a372b6"],
    "006_phase6_viewer_views": ["6ca7b018f76a2d76576c7be63287b39e50b5fdd17d1a3ce4f1e6f080ec6f6260", "61455b76efce56221af359cf461619e2279b948c286b89ed7be069ddecfb70c0"],
    "007_cv_schema": ["8fa7f2b834c5c01072ce8c58fa1bc246d3b8ce6dc8148be3e7e403369d234075", "c6b36d0352c35104de4be190b424c5bd6bb3d03ecc53c15db59c8b15f1e2b5d8"],
    "008_ct_findings_view_source": ["40eeee9af2dc9f1dadbf318058fccc6f7d3fd08e3222d3ec368127a57d58545e", "3896a2638200319b49b975b21a523c89b2cb0177952d1f14f7d27b196ea77a59"],
    "009_mri_schema": ["08610dbfa0d62d3ef067acb452e3c6f7276d846e1f0a80cf5276a116d1c19d66", "6fa69e096297ec09fc434a96690ea4a3f5b99b73c16c234cb08694155415767f"],
    "010_philips_cv_schema": ["fe7b0e224d28c0628d5d7abede1693c87b74e3e99ffa0325b8adc7b344155e00", "2d64f2b23564b9d489b6de9e6a49c572da2b3c1fcb5bd00a81f9516e6d77a2df"],
    "011_philips_cv_viewer_views": ["9204e26f7092c98d2fc111580a06b33d6bc9fb793f93f32135a43a1b424a39a8", "77caee3045bf23f948e32c3a7e366575de9be67ad60c00dcd12cfacc04140afe"],
    "012_philips_cv_findings": ["f9db8a1bf6ee73a4434e8c5210b274a214c2975dc55093d1eda5002bb82982c7", "2a6697c4fce326ed237deea91a69438286b524fa131eb3b8ee1fa803f9518f4f"],
  };
  for (const [base, [up, down]] of Object.entries(APPLIED)) {
    assert.strictEqual(sha(base + ".sql"), up, base);
    assert.strictEqual(sha(base + ".down.sql"), down, base + " down");
  }
  const versions = fs.readdirSync(dir).filter((f) => /^\d{3}_.*\.sql$/.test(f) && !f.endsWith(".down.sql")).map((f) => f.slice(0, 3)).sort();
  assert.deepStrictEqual(versions.filter((v) => v <= "013"), ["001", "002", "003", "004", "005", "006", "007", "008", "009", "010", "011", "012", "013"], "013 is the only new migration");
});
