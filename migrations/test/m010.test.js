"use strict";
// node --test migrations/test   (no DB needed)
// 010: Philips CV schema (hhm_rpp_philips PLAN-PHILIPS-CV-INSIGHTS.md §8.2; counting rule §8.4, Q36-Q38).
// New insight objects only, plus the 17 pcv.* metric_catalog rows (Q26), and the runner refuses 010
// unless C1-Philips is in its checkout (§8.3).
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { scanSql } = require("../lib/sqlscan");
const gate = require("../lib/philips_gate");

const dir = path.join(__dirname, "..");
const read = (f) => fs.readFileSync(path.join(dir, f), "utf8");
const UP = read("010_philips_cv_schema.sql");
const DOWN = read("010_philips_cv_schema.down.sql");
const flat = (s) => s.replace(/\s+/g, " ");
const code_of = (src) => src.replace(/--.*$/gm, "").replace(/'(?:[^']|'')*'/g, "''"); // comments and string literals out

const MONTHS = [];
for (let y = 2026, m = 5; y < 2029; m === 12 ? (y++, m = 1) : m++) MONTHS.push([y, m]);
const pad = (m) => String(m).padStart(2, "0");
const next = ([y, m]) => (m === 12 ? [y + 1, 1] : [y, m + 1]);

const TABLES = ["insight.philips_cv_facts", "insight.philips_cv_exports", "insight.philips_cv_export_spans", "insight.philips_cv_days",
  "insight.philips_cv_daily", "insight.philips_cv_codes"];
const CREATED = ["insight.philips_cv_facts_id_seq", "insight.philips_cv_facts", "insight.philips_cv_facts_sys_metric_local_idx",
  ...MONTHS.map(([y, m]) => `insight.philips_cv_facts_${y}_${pad(m)}`),
  "insight.philips_cv_exports", "insight.philips_cv_export_spans", "insight.philips_cv_export_spans_sys_lo_idx", "insight.philips_cv_days",
  "insight.philips_cv_daily", "insight.philips_cv_daily_metric_day_idx", "insight.philips_cv_codes"];
// the 17 v1 metrics of hhm_rpp_philips PLAN-PHILIPS-CV-INSIGHTS-CODES.md §1, typed here, not generated
const PCV_KEYS = ["pcv.error", "pcv.warning", "pcv.event", "pcv.run", "pcv.exposure_run", "pcv.fluoro_start", "pcv.procedure",
  "pcv.xray_not_possible", "pcv.user_msg", "pcv.generator_fault", "pcv.temperature", "pcv.collision", "pcv.connectivity",
  "pcv.remote_link", "pcv.ippc", "pcv.inventory", "pcv.tube_counter"];

// the INSERT's VALUES rows, parsed: (key, label, unit, category, value_kind, description, customer_visible, model_specific, rule_version)
function catalog_rows(src) {
  const ins = src.match(/INSERT INTO insight\.metric_catalog \(([^)]*)\) VALUES\s*([\s\S]*?);\s*$/m);
  assert.ok(ins, "one INSERT into insight.metric_catalog");
  const cols = ins[1].split(",").map((s) => s.trim());
  const rows = [...ins[2].matchAll(/\(\s*((?:'(?:[^']|'')*'|NULL|true|false|\d+)(?:\s*,\s*(?:'(?:[^']|'')*'|NULL|true|false|\d+))*)\s*\)/g)].map((m) => {
    const vals = [...m[1].matchAll(/'((?:[^']|'')*)'|(NULL|true|false|\d+)/g)].map((v) => (v[1] !== undefined ? v[1].replace(/''/g, "'")
      : v[2] === "NULL" ? null : v[2] === "true" ? true : v[2] === "false" ? false : Number(v[2])));
    return Object.fromEntries(cols.map((c, i) => [c, vals[i]]));
  });
  return rows;
}

test("010 creates exactly its new Philips CV objects (no drop, no re-create, nothing outside insight.philips_cv_*)", () => {
  const up = scanSql(UP, { filename: "010_philips_cv_schema.sql" });
  assert.deepStrictEqual(up.errors, []);
  assert.strictEqual(CREATED.length, 42);
  assert.deepStrictEqual(up.freshCreates.map((c) => c.name).sort(), [...CREATED].sort());
  assert.deepStrictEqual(up.creates.map((c) => c.name).sort(), [...CREATED].sort(), "nothing re-created");
  assert.deepStrictEqual(up.drops, []);
  for (const s of up.statements) {
    const head = flat(s.sql);
    if (/^ALTER /i.test(head)) assert.match(head, /^ALTER SEQUENCE insight\.philips_cv_facts_id_seq OWNED BY insight\.philips_cv_facts\.id$/);
    if (/^(GRANT|REVOKE) /i.test(head)) {
      assert.doesNotMatch(head.replace(/insight\.philips_cv_\w+/g, ""), /insight\.|api\./, head);
      assert.match(head, / TO insight_writer$/, head);
    }
    if (/^COMMENT ON /i.test(head)) assert.match(head, /^COMMENT ON (TABLE|COLUMN) insight\.philips_cv_/);
    if (/^CREATE /i.test(head)) assert.match(head, /^CREATE (SEQUENCE|TABLE|INDEX \w+ ON) insight\.philips_cv_/, head);
    if (/^INSERT /i.test(head)) assert.match(head, /^INSERT INTO insight\.metric_catalog \(/, head);
  }
  const code = code_of(UP);
  assert.doesNotMatch(code, /\bge_ct_|\bge_cv_|\bge_mri_|\blog\.|\bpublic\.|\balert\.|\bapi\./, "never names a GE, log, public, alert or api object");
  const no_grants = code.replace(/^(GRANT|REVOKE)\b[^;]*;/gm, "");
  assert.doesNotMatch(no_grants, /\bCREATE (OR REPLACE )?(VIEW|FUNCTION)\b|\bUPDATE\b|\bDELETE\b|\bTRUNCATE\b/, "no views, functions, updates or deletes");
  // shared tables: metric_catalog only as FK target and as the one INSERT
  for (const t of ["finding_catalog", "findings", "job_state", "system_capabilities"]) assert.doesNotMatch(code, new RegExp(String.raw`\binsight\.${t}\b`), t);
  for (const m of code.matchAll(/[^\n]*\binsight\.metric_catalog\b[^\n]*/g)) {
    assert.match(m[0], /REFERENCES insight\.metric_catalog \(metric_key\)|^INSERT INTO insight\.metric_catalog \(/, m[0]);
  }
});

test("010 writes exactly the 17 pcv.* catalog rows: the codes plan's keys, internal, metric_catalog's vocabularies", () => {
  const rows = catalog_rows(UP);
  assert.deepStrictEqual(rows.map((r) => r.metric_key), PCV_KEYS);
  const CATS = ["utilization", "tube", "reliability", "compliance", "environment", "inventory"]; // 001's CHECK
  const KINDS = ["event", "gauge", "counter", "text"];
  for (const r of rows) {
    assert.match(r.metric_key, /^pcv\.[a-z0-9_]+$/);
    assert.ok(CATS.includes(r.category), `${r.metric_key} category ${r.category}`);
    assert.ok(KINDS.includes(r.value_kind), `${r.metric_key} value_kind ${r.value_kind}`);
    assert.strictEqual(r.customer_visible, false, r.metric_key);
    assert.strictEqual(r.rule_version, 1, r.metric_key);
    assert.ok(r.label && r.description, r.metric_key);
    // no data-derived text (Q35): no digit runs that look like IDs beyond the reviewed codes, no names
    assert.doesNotMatch(r.description, /patient|PatientName|accession|\b\d{11,}\b/i, r.metric_key);
  }
  const by = Object.fromEntries(rows.map((r) => [r.metric_key, r]));
  assert.deepStrictEqual([by["pcv.temperature"].value_kind, by["pcv.temperature"].unit, by["pcv.temperature"].category], ["gauge", "°C", "environment"]);
  assert.deepStrictEqual([by["pcv.tube_counter"].value_kind, by["pcv.tube_counter"].category], ["counter", "tube"]);
  assert.deepStrictEqual([by["pcv.inventory"].value_kind, by["pcv.inventory"].category], ["text", "inventory"]);
  assert.deepStrictEqual(rows.filter((r) => r.model_specific).map((r) => r.metric_key), ["pcv.temperature", "pcv.tube_counter"]);
});

test("010 facts: monthly partitions on the device wall clock, 2026-05 to 2028-12, contiguous, no default", () => {
  const f = flat(UP);
  assert.ok(f.includes(") PARTITION BY RANGE (host_local);"));
  const parts = [...UP.matchAll(/CREATE TABLE insight\.(philips_cv_facts_\d{4}_\d{2}) PARTITION OF insight\.philips_cv_facts\s+FOR VALUES FROM \('([^']+)'\) TO \('([^']+)'\);/g)];
  assert.strictEqual(parts.length, MONTHS.length);
  assert.strictEqual(MONTHS.length, 32);
  parts.forEach((p, i) => {
    const [y, m] = MONTHS[i];
    const [ny, nm] = next(MONTHS[i]);
    assert.strictEqual(p[1], `philips_cv_facts_${y}_${pad(m)}`);
    assert.strictEqual(p[2], `${y}-${pad(m)}-01 00:00:00`);
    assert.strictEqual(p[3], `${ny}-${pad(nm)}-01 00:00:00`);
  });
  assert.doesNotMatch(f, /\bDEFAULT PARTITION\b|PARTITION OF insight\.philips_cv_facts DEFAULT/);
});

test("010 keys and checks: §8.2 facts key with dim (round 1 P1-1), statuses (Q36), pcv.* only, no text column (Q6)", () => {
  const f = flat(UP);
  assert.ok(f.includes("CONSTRAINT philips_cv_facts_key UNIQUE (system_id, host_local, event_hash, occurrence, metric_key, dim)"));
  assert.ok(f.includes("PRIMARY KEY (id, host_local)"));
  assert.ok(f.includes("event_hash bytea NOT NULL CHECK (octet_length(event_hash) = 32)"));
  assert.ok(f.includes("occurrence integer NOT NULL CHECK (occurrence >= 1)"));
  assert.ok(f.includes("status text NOT NULL CHECK (status IN ('exact','resolved','added','split','edge'))"));
  assert.ok(f.includes("CONSTRAINT philips_cv_facts_pcv_metric CHECK (metric_key LIKE 'pcv.%')"));
  assert.ok(f.includes("CONSTRAINT philips_cv_daily_pcv_metric CHECK (metric_key LIKE 'pcv.%')"));
  assert.ok(f.includes("PRIMARY KEY (system_id, capture_datetime, stretch)"));
  assert.ok(f.includes("FOREIGN KEY (system_id, capture_datetime) REFERENCES insight.philips_cv_exports (system_id, capture_datetime)"));
  assert.ok(f.includes("PRIMARY KEY (system_id, local_day)"));
  // PHI (Q6, §8.6): no description / memo / message / attrs / free-text column in any table
  assert.doesNotMatch(code_of(UP), /\b(description|memo|message|attrs|first_row|last_row|patient\w*|exam_id)\s+(text|jsonb|json|varchar)/i);
});

test("010 grants: DML on the six tables and the sequence to insight_writer only; down revokes exactly them", () => {
  const grants = [...UP.matchAll(/^GRANT [^;]+;/gm)].map((m) => flat(m[0]));
  assert.deepStrictEqual(grants, [
    "GRANT SELECT, INSERT, UPDATE, DELETE ON insight.philips_cv_facts, insight.philips_cv_exports, insight.philips_cv_export_spans, insight.philips_cv_days, insight.philips_cv_daily, insight.philips_cv_codes TO insight_writer;",
    "GRANT USAGE, SELECT ON SEQUENCE insight.philips_cv_facts_id_seq TO insight_writer;",
  ]);
  const revokes = [...DOWN.matchAll(/^REVOKE [^;]+;/gm)].map((m) => flat(m[0]));
  assert.deepStrictEqual(revokes.sort(), grants.map((g) => g.replace(/^GRANT/, "REVOKE").replace(/ TO insight_writer;$/, " FROM insight_writer;")).sort());
});

test("010 down drops exactly the six tables, then deletes exactly the 17 catalog rows; no CASCADE", () => {
  const down = scanSql(DOWN, { filename: "010_philips_cv_schema.down.sql" });
  assert.deepStrictEqual(down.errors, []);
  assert.deepStrictEqual(down.creates, []);
  assert.deepStrictEqual(down.netDrops.map((d) => d.name).sort(), [...TABLES].sort());
  const code = code_of(DOWN);
  assert.doesNotMatch(code, /\bCASCADE\b|\bge_ct_|\bge_cv_|\bge_mri_|\bfindings\b|\bjob_state\b|\bapi\./);
  // spans before exports (FK), facts and daily before the catalog rows (FK)
  const drops = [...DOWN.matchAll(/^DROP TABLE (insight\.\w+);/gm)].map((m) => m[1]);
  assert.ok(drops.indexOf("insight.philips_cv_export_spans") < drops.indexOf("insight.philips_cv_exports"));
  const del = DOWN.match(/^DELETE FROM insight\.metric_catalog WHERE metric_key IN \(([^)]*)\);$/m);
  assert.ok(del, "one DELETE of the catalog rows, by exact key");
  assert.deepStrictEqual([...del[1].matchAll(/'([^']*)'/g)].map((m) => m[1]), PCV_KEYS);
  assert.ok(DOWN.indexOf("DELETE FROM insight.metric_catalog") > DOWN.lastIndexOf("DROP TABLE"), "rows deleted after the tables that reference them");
  assert.doesNotMatch(code.replace(/^(GRANT|REVOKE)\b[^;]*;/gm, "").replace(/^DELETE FROM insight\.metric_catalog WHERE metric_key IN \([^)]*\);$/m, ""),
    /\b(INSERT|UPDATE|DELETE|TRUNCATE)\b/, "the one DELETE is the only row write");
});

test("001-009 are unchanged: the checksums applied on prod (insight.schema_migrations, read 2026-11-30)", () => {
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
  };
  for (const [base, [up, down]] of Object.entries(APPLIED)) {
    assert.strictEqual(sha(base + ".sql"), up, base);
    assert.strictEqual(sha(base + ".down.sql"), down, base + " down");
  }
  const versions = fs.readdirSync(dir).filter((f) => /^\d{3}_.*\.sql$/.test(f) && !f.endsWith(".down.sql")).map((f) => f.slice(0, 3)).sort();
  assert.deepStrictEqual(versions.filter((v) => v <= "010"), ["001", "002", "003", "004", "005", "006", "007", "008", "009", "010"], "010 is the only new migration");
});

test("the runner refuses up 010 unless the three CT verifiers in its checkout declare PHILIPS_AWARE (C1-Philips first)", () => {
  const up10 = [{ version: 9 }, { version: 10 }];
  assert.strictEqual(gate.philips_gate([{ version: 9 }], () => ({})), null, "only 010 is gated");
  assert.strictEqual(gate.philips_gate(up10, () => ({ PHILIPS_AWARE: true })), null);
  assert.match(gate.philips_gate(up10, () => ({})), /refusing up 10: .*insight\/verify_facts, insight\/derive\/verify, insight\/findings\/verify/);
  assert.match(gate.philips_gate(up10, () => ({ CV_AWARE: true, MRI_AWARE: true })), /refusing up 10/, "CV_AWARE / MRI_AWARE are not enough");
  assert.match(gate.philips_gate(up10, () => ({ PHILIPS_AWARE: "yes" })), /refusing up 10/, "only the boolean true counts");
  assert.match(gate.philips_gate(up10, (m) => (m.endsWith("derive/verify") ? {} : { PHILIPS_AWARE: true })), /refusing up 10: .*\(insight\/derive\/verify\)\./);
  assert.match(gate.philips_gate(up10, () => { throw new Error("cannot load"); }), /refusing up 10/, "a module that fails to load is not aware");
  // this checkout has C1-Philips: the real modules pass
  assert.deepStrictEqual(gate.ct_verifiers_not_philips_aware(), []);
  assert.strictEqual(gate.philips_gate(up10), null);
  // and run.js really calls the gate on the planned ups before any expected-state check
  const run = read("run.js");
  assert.ok(run.includes('const { philips_gate } = require("./lib/philips_gate");'));
  const at = run.indexOf("const gate = philips_gate(ups);");
  assert.ok(at > run.indexOf("out(`    plan:") && at < run.indexOf("// expected-state object checks"));
  assert.ok(run.includes("if (gate) throw fail(gate);"));
});
