"use strict";
// node --test migrations/test   (no DB needed)
// 011: Philips CV viewer views (hhm_rpp_philips PLAN-PHILIPS-CV-INSIGHTS.md §11, Q59-Q67 AGREED 2026-12-11).
// Five new api.philips_cv_* views over insight.philips_cv_* only; the runner's scope accepts api.philips_cv_*
// and still refuses anything else in api. PHI / identifiers (§11.3, Q61) are asserted from the SQL text.
// The views' equality with derived_sql.js was checked read-only on prod (plan §11.7).
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { scanSql } = require("../lib/sqlscan");
const { inScope } = require("../lib/catalog");

const dir = path.join(__dirname, "..");
const read = (f) => fs.readFileSync(path.join(dir, f), "utf8");
const UP = read("011_philips_cv_viewer_views.sql");
const DOWN = read("011_philips_cv_viewer_views.down.sql");
const flat = (s) => s.replace(/\s+/g, " ");
const code_of = (src) => src.replace(/--.*$/gm, "").replace(/'(?:[^']|'')*'/g, "''"); // comments and string literals out

const VIEWS = ["api.philips_cv_daily_v", "api.philips_cv_codes_v", "api.philips_cv_capabilities_v", "api.philips_cv_coverage_v",
  "api.philips_cv_inventory_v"];
// each view's body, from CREATE VIEW to its ';'
const bodies = Object.fromEntries([...UP.matchAll(/^CREATE VIEW (api\.philips_cv_\w+) AS\n([\s\S]*?);$/gm)].map((m) => [m[1], m[2]]));

test("011 creates exactly the five api.philips_cv_* views (no drop, no re-create, no grant, no table)", () => {
  const up = scanSql(UP, { filename: "011_philips_cv_viewer_views.sql" });
  assert.deepStrictEqual(up.errors, []);
  assert.deepStrictEqual(up.freshCreates.map((c) => c.name).sort(), [...VIEWS].sort());
  assert.deepStrictEqual(up.creates.map((c) => c.name).sort(), [...VIEWS].sort(), "nothing re-created");
  assert.deepStrictEqual(up.drops, []);
  assert.deepStrictEqual(Object.keys(bodies).sort(), [...VIEWS].sort());
  for (const s of up.statements) {
    const head = flat(s.sql);
    assert.match(head, /^(CREATE VIEW api\.philips_cv_\w+ AS |COMMENT ON VIEW api\.philips_cv_\w+ IS )/, head.slice(0, 80));
  }
  const code = code_of(UP);
  assert.doesNotMatch(code, /\b(GRANT|REVOKE|INSERT|UPDATE|DELETE|TRUNCATE|ALTER|DROP)\b/);
  assert.doesNotMatch(code, /\bCREATE (OR REPLACE |MATERIALIZED )?(TABLE|FUNCTION|INDEX|SEQUENCE|TRIGGER)\b|\bCREATE OR REPLACE\b/);
  // one COMMENT per view
  assert.deepStrictEqual([...UP.matchAll(/^COMMENT ON VIEW (api\.philips_cv_\w+) IS$/gm)].map((m) => m[1]).sort(), [...VIEWS].sort());
});

test("011 views read only insight.philips_cv_* (never log, public, alert, GE or other insight objects)", () => {
  for (const [v, body] of Object.entries(bodies)) {
    const code = code_of(body);
    const refs = [...code.matchAll(/\b([a-z_]+)\.([a-z_][a-z0-9_]*)\b/g)].filter((m) => ["insight", "api", "log", "public", "alert", "config", "util"].includes(m[1]));
    for (const m of refs) assert.match(`${m[1]}.${m[2]}`, /^insight\.philips_cv_(daily|codes|days|export_spans)$/, `${v}: ${m[0]}`);
    assert.doesNotMatch(code, /\bge_(ct|cv|mri)_|\bmetric_catalog\b|\bfindings\b|\bjob_state\b/, v);
  }
});

test("011 PHI / identifiers: no hash, source id or free text; serials and unit hashes become ordinals (Q61)", () => {
  for (const [v, body] of Object.entries(bodies)) {
    assert.doesNotMatch(code_of(body), /\b(event_hash|source_id|source_capture_datetime|occurrence|code_key\s*,\s*status)\b/, v);
    assert.doesNotMatch(code_of(body), /\binsight\.philips_cv_facts\b|\binsight\.philips_cv_exports\b/, `${v} never reads facts or exports`);
  }
  const daily = flat(bodies["api.philips_cv_daily_v"]);
  assert.ok(daily.includes("WHERE d.metric_key <> 'pcv.inventory'"), "inventory values only through inventory_v");
  assert.ok(daily.includes("CASE WHEN d.metric_key <> 'pcv.tube_counter' THEN d.dim WHEN d.dim ~ '^[0-9a-f]{10}/[A-Za-z]+$' THEN 'unit ' || o.ordinal || '/' || split_part(d.dim, '/', 2) END AS dim"),
    "a malformed tube-counter dim gives NULL, never the hash (review P3-3)");
  assert.ok(daily.includes("row_number() OVER (PARTITION BY u.system_id ORDER BY u.first_at, u.unit) AS ordinal"));
  // the raw dim column is selected only inside the CASE (the unit hash never passes through)
  assert.strictEqual((daily.match(/\bd\.dim\b/g) || []).length, 5, "d.dim: split (u), THEN, shape test, split_part, join split");
  const inv = flat(bodies["api.philips_cv_inventory_v"]);
  assert.ok(inv.includes("CASE WHEN c.field IN ('tube_type', 'sw_version') THEN c.value WHEN c.field = 'tube_serial' THEN 'tube ' || c.ordinal WHEN c.field = 'generator_serial' THEN 'generator ' || c.ordinal END AS value"),
    "serials -> ordinals; no ELSE");
  assert.ok(inv.includes("WHERE d.metric_key = 'pcv.inventory' AND split_part(d.dim, '=', 1) IN ('tube_type', 'tube_serial', 'generator_serial', 'sw_version')"),
    "only the four known fields are read (review P3-3)");
  assert.strictEqual((inv.match(/\bc\.value\b/g) || []).length, 1, "c.value selected only for tube_type / sw_version");
  // the outer SELECT of inventory_v lists exactly these columns
  const outer = inv.slice(inv.lastIndexOf("SELECT c.system_id"));
  assert.match(outer, /^SELECT c\.system_id, c\.field, CASE .* END AS value, c\.ordinal::int AS ordinal, to_char\(c\.first_seen, .*\) AS first_seen, to_char\(c\.last_seen, .*\) AS last_seen, c\.n, c\.current FROM c$/);
});

test("011 views are derived_sql.js's queries (text): coverage, capabilities, inventory keep its rules", () => {
  const cov = flat(bodies["api.philips_cv_coverage_v"]);
  assert.ok(cov.includes("CASE WHEN c.covered IS NULL THEN 'no_data' WHEN c.covered >= 86400 AND mx.hi >= cal.day + 1 THEN 'full' ELSE 'partial' END AS state"));
  assert.ok(cov.includes("generate_series(min(c.day), max(c.day), interval '1 day')::date AS day"), "every day first..last, so a gap is no_data");
  assert.ok(cov.includes("o.a > o.prev_b + interval '1 second'"), "spans one second apart join");
  const cap = flat(bodies["api.philips_cv_capabilities_v"]);
  assert.ok(cap.includes("count(DISTINCT d.local_day)::int AS days, sum(d.n)::bigint AS n FROM insight.philips_cv_daily d GROUP BY 1, 2"));
  const inv = flat(bodies["api.philips_cv_inventory_v"]);
  assert.ok(inv.includes("CASE WHEN v.field = 'sw_version' THEN v.last_seen = max(v.last_seen) OVER (PARTITION BY v.system_id, v.field) ELSE v.last_seen::date = max(v.last_seen::date) OVER (PARTITION BY v.system_id, v.field) END AS current"));
  for (const body of Object.values(bodies)) assert.doesNotMatch(body, /\$\d|\bORDER BY [a-z0-9_., ]+\s*$/i, "no parameters, no trailing ORDER BY");
});

test("011 down drops exactly the five views, nothing else; no CASCADE", () => {
  const down = scanSql(DOWN, { filename: "011_philips_cv_viewer_views.down.sql" });
  assert.deepStrictEqual(down.errors, []);
  assert.deepStrictEqual(down.creates, []);
  assert.deepStrictEqual(down.netDrops.map((d) => d.name).sort(), [...VIEWS].sort());
  assert.doesNotMatch(code_of(DOWN), /\bCASCADE\b|\bTABLE\b|\b(INSERT|UPDATE|DELETE|TRUNCATE|GRANT|REVOKE)\b/);
});

test("runner scope accepts api.philips_cv_* (011) and still refuses the rest of api", () => {
  const ok = (sql) => assert.deepStrictEqual(scanSql(sql, { filename: "t.sql" }).errors, [], sql);
  const no = (sql, re) => {
    const r = scanSql(sql, { filename: "t.sql" });
    assert.ok(r.errors.length && re.test(r.errors.map((e) => e.message || String(e)).join("\n")), `${sql}: ${JSON.stringify(r.errors)}`);
  };
  ok("CREATE VIEW api.philips_cv_x_v AS SELECT * FROM insight.a");
  ok("DROP VIEW api.philips_cv_x_v");
  ok("COMMENT ON VIEW api.philips_cv_x_v IS 'x'");
  no("CREATE VIEW api.philips_ct_x_v AS SELECT 1", /outside the allowed scope/);
  no("CREATE VIEW api.philips_cvx AS SELECT 1", /outside the allowed scope/);
  no("CREATE VIEW api.philips_mri_x_v AS SELECT 1", /outside the allowed scope/);
  no("CREATE VIEW api.foo AS SELECT 1", /outside the allowed scope/);
  no("DROP VIEW api.hca_odata", /outside the allowed scope/);
  assert.ok(inScope({ schema: "api", name: "philips_cv_daily_v" }));
  assert.ok(inScope({ schema: "api", name: "ge_cv_daily_v" }) && inScope({ schema: "api", name: "ge_ct_daily_v" }));
  assert.ok(!inScope({ schema: "api", name: "philips_ct_daily_v" }));
  assert.ok(!inScope({ schema: "api", name: "philips_cvx" }));
  assert.ok(!inScope({ schema: "api", name: "foo" }));
  assert.ok(!inScope({ schema: "log", name: "philips_cv_eventlog" }));
});

test("001-010 are unchanged: the checksums applied on prod (insight.schema_migrations, read 2026-12-11)", () => {
  const sha = (f) => crypto.createHash("sha256").update(read(f), "utf8").digest("hex");
  assert.strictEqual(sha("010_philips_cv_schema.sql"), "fe7b0e224d28c0628d5d7abede1693c87b74e3e99ffa0325b8adc7b344155e00");
  assert.strictEqual(sha("010_philips_cv_schema.down.sql"), "2d64f2b23564b9d489b6de9e6a49c572da2b3c1fcb5bd00a81f9516e6d77a2df");
  // 001-009: m010.test.js holds their applied checksums
  const versions = fs.readdirSync(dir).filter((f) => /^\d{3}_.*\.sql$/.test(f) && !f.endsWith(".down.sql")).map((f) => f.slice(0, 3)).sort();
  // 011 was the only new migration when it was written; later ones are pinned by their own tests (m012.test.js)
  assert.deepStrictEqual(versions.filter((v) => v <= "011"), ["001", "002", "003", "004", "005", "006", "007", "008", "009", "010", "011"], "011 is the only new migration");
});

// Review P2-1: the five view bodies, exactly as checked against derived_sql.js and the table on prod (plan §11.7,
// 0 differences, 2026-12-11). Any edit to a view must be re-checked there and re-pinned here.
const PINNED = {
  "api.philips_cv_daily_v":
    "WITH u AS ( SELECT d.system_id, split_part(d.dim, '/', 1) AS unit, min(d.first_at) AS first_at FROM insight.philips_cv_daily d WHERE d.metric_key = 'pcv.tube_counter' GROUP BY 1, 2), o AS ( SELECT u.system_id, u.unit, row_number() OVER (PARTITION BY u.system_id ORDER BY u.first_at, u.unit) AS ordinal FROM u) SELECT d.system_id, d.local_day, d.metric_key, CASE WHEN d.metric_key <> 'pcv.tube_counter' THEN d.dim WHEN d.dim ~ '^[0-9a-f]{10}/[A-Za-z]+$' THEN 'unit ' || o.ordinal || '/' || split_part(d.dim, '/', 2) END AS dim, d.n, d.value_sum, d.value_min, d.value_max, d.value_last, d.first_at, d.last_at FROM insight.philips_cv_daily d LEFT JOIN o ON d.metric_key = 'pcv.tube_counter' AND o.system_id = d.system_id AND o.unit = split_part(d.dim, '/', 1) WHERE d.metric_key <> 'pcv.inventory'",
  "api.philips_cv_codes_v":
    "SELECT c.code_key, c.category, c.viewer_group, c.error_type, c.label, c.label_reviewed, c.n, c.systems, c.first_seen, c.last_seen, c.rule_version FROM insight.philips_cv_codes c",
  "api.philips_cv_capabilities_v":
    "SELECT d.system_id, d.metric_key, min(d.local_day)::text AS first_day, max(d.local_day)::text AS last_day, count(DISTINCT d.local_day)::int AS days, sum(d.n)::bigint AS n FROM insight.philips_cv_daily d GROUP BY 1, 2",
  "api.philips_cv_coverage_v":
    "WITH d AS ( SELECT s.system_id, g::date AS day, greatest(s.lo, g) AS a, least(s.hi, g + interval '1 day' - interval '1 second') AS b FROM insight.philips_cv_export_spans s CROSS JOIN LATERAL generate_series(date_trunc('day', s.lo), date_trunc('day', s.hi), interval '1 day') AS g), o AS ( SELECT d.*, max(d.b) OVER (PARTITION BY d.system_id, d.day ORDER BY d.a, d.b ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS prev_b FROM d), i AS ( SELECT o.*, sum(CASE WHEN o.prev_b IS NULL OR o.a > o.prev_b + interval '1 second' THEN 1 ELSE 0 END) OVER (PARTITION BY o.system_id, o.day ORDER BY o.a, o.b ROWS UNBOUNDED PRECEDING) AS island FROM o), u AS (SELECT i.system_id, i.day, i.island, min(i.a) AS a, max(i.b) AS b FROM i GROUP BY 1, 2, 3), c AS (SELECT u.system_id, u.day, count(*)::int AS intervals, sum(extract(epoch FROM u.b - u.a)::int + 1)::int AS covered FROM u GROUP BY 1, 2), cal AS (SELECT c.system_id, generate_series(min(c.day), max(c.day), interval '1 day')::date AS day FROM c GROUP BY 1), mx AS (SELECT s.system_id, max(s.hi) AS hi FROM insight.philips_cv_export_spans s GROUP BY 1) SELECT cal.system_id, cal.day AS local_day, coalesce(c.covered, 0) AS covered_seconds, coalesce(c.intervals, 0) AS intervals, CASE WHEN c.covered IS NULL THEN 'no_data' WHEN c.covered >= 86400 AND mx.hi >= cal.day + 1 THEN 'full' ELSE 'partial' END AS state, dy.n_exact, dy.n_resolved, dy.n_added, dy.n_split, dy.n_edge, coalesce(dy.frozen, false) AS frozen FROM cal JOIN mx ON mx.system_id = cal.system_id LEFT JOIN c ON c.system_id = cal.system_id AND c.day = cal.day LEFT JOIN insight.philips_cv_days dy ON dy.system_id = cal.system_id AND dy.local_day = cal.day",
  "api.philips_cv_inventory_v":
    "WITH v AS ( SELECT d.system_id, split_part(d.dim, '=', 1) AS field, substr(d.dim, strpos(d.dim, '=') + 1) AS value, min(d.first_at) AS first_seen, max(d.last_at) AS last_seen, sum(d.n)::bigint AS n FROM insight.philips_cv_daily d WHERE d.metric_key = 'pcv.inventory' AND split_part(d.dim, '=', 1) IN ('tube_type', 'tube_serial', 'generator_serial', 'sw_version') GROUP BY 1, 2, 3), c AS ( SELECT v.*, CASE WHEN v.field = 'sw_version' THEN v.last_seen = max(v.last_seen) OVER (PARTITION BY v.system_id, v.field) ELSE v.last_seen::date = max(v.last_seen::date) OVER (PARTITION BY v.system_id, v.field) END AS current, row_number() OVER (PARTITION BY v.system_id, v.field ORDER BY v.first_seen, v.value) AS ordinal FROM v) SELECT c.system_id, c.field, CASE WHEN c.field IN ('tube_type', 'sw_version') THEN c.value WHEN c.field = 'tube_serial' THEN 'tube ' || c.ordinal WHEN c.field = 'generator_serial' THEN 'generator ' || c.ordinal END AS value, c.ordinal::int AS ordinal, to_char(c.first_seen, 'YYYY-MM-DD\"T\"HH24:MI:SS') AS first_seen, to_char(c.last_seen, 'YYYY-MM-DD\"T\"HH24:MI:SS') AS last_seen, c.n, c.current FROM c",
};
test("011 view bodies are exactly the ones checked on prod (review P2-1)", () => {
  assert.deepStrictEqual(Object.keys(bodies).sort(), Object.keys(PINNED).sort());
  for (const [v, body] of Object.entries(bodies)) assert.strictEqual(flat(body).trim(), PINNED[v], v);
});
