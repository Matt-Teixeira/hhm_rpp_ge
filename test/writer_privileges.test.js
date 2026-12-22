"use strict";
// insight_writer privileges (runbook C.2 item 66): expected set from the
// applied migrations + sources, diff against the catalog, GRANT/REVOKE plan,
// statement statistics off before any statement. No DB: a fake connection.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");

const W = require("../maintenance/lib/writer_privileges");
const { loadMigrations, checkApplied } = require("../migrations/lib/files");

const migs = loadMigrations();
const ALL_SOURCES = new Set(W.SOURCES.map((s) => s.table));

// The insight tables each migration grants SELECT/INSERT/UPDATE/DELETE on, and its sequence.
const CRUD = {
  3: ["metric_catalog", "ge_ct_facts", "ge_ct_daily", "ge_ct_exams", "ge_ct_tube_segments", "system_capabilities", "findings", "job_state", "unmatched_templates"],
  4: ["system_clock"], 5: ["finding_catalog"],
  7: ["ge_cv_facts", "ge_cv_daily", "ge_cv_codes"],
  9: ["ge_mri_facts", "ge_mri_daily", "ge_mri_codes"],
  10: ["philips_cv_facts", "philips_cv_exports", "philips_cv_export_spans", "philips_cv_days", "philips_cv_daily", "philips_cv_codes"],
};
const SEQ = { 3: "ge_ct_facts_id_seq", 7: "ge_cv_facts_id_seq", 9: "ge_mri_facts_id_seq", 10: "philips_cv_facts_id_seq" };

test("the migration files: 12, contiguous, loader shared with run.js", () => {
  assert.strictEqual(migs.length, 12);
  assert.deepStrictEqual(migs.map((m) => m.version), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  const run = fs.readFileSync(path.join(__dirname, "..", "migrations", "run.js"), "utf8");
  assert.match(run, /require\("\.\/lib\/files"\)/);
  assert.doesNotMatch(run, /function loadMigrations\(/, "one loader, not two");
});

test("expected from migrations: exactly the GRANTs of the applied versions, per version", () => {
  const exp = (n) => W.expectedFromMigrations(migs, n);
  assert.strictEqual(exp(0).size, 0);
  assert.strictEqual(exp(2).size, 0, "001/002 grant nothing to insight_writer");
  assert.strictEqual(exp(3).size, 40); // schema USAGE + schema_migrations SELECT + 9 tables x 4 + sequence x 2
  assert.strictEqual(exp(9).size, 76, "a dev-like seed (001..009)");
  assert.strictEqual(exp(12).size, 102, "all twelve");
  const all = exp(12);
  for (const [v, tables] of Object.entries(CRUD)) {
    for (const t of tables) for (const p of ["SELECT", "INSERT", "UPDATE", "DELETE"]) {
      const e = all.get(W.key("table", `insight.${t}`, p));
      assert.ok(e, `${p} on insight.${t}`);
      assert.strictEqual(e.from, String(v).padStart(3, "0"));
    }
    if (SEQ[v]) for (const p of ["USAGE", "SELECT"]) assert.ok(all.get(W.key("sequence", `insight.${SEQ[v]}`, p)), `${p} on ${SEQ[v]}`);
  }
  assert.ok(all.get(W.key("schema", "insight", "USAGE")));
  assert.ok(all.get(W.key("table", "insight.schema_migrations", "SELECT")));
  assert.ok(!all.get(W.key("table", "insight.schema_migrations", "INSERT")), "the version table is read-only for the writer");
  for (const e of all.values()) assert.ok(e.object === "insight" || e.object.startsWith("insight."), `${e.object}: migrations grant only inside insight`);
  assert.ok(!exp(9).get(W.key("table", "insight.philips_cv_facts", "SELECT")), "010's grants only once 010 is applied");
});

test("parser: REVOKE and DROP in a later migration remove, comments and other grantees are ignored", () => {
  const fake = [
    { version: 1, upFile: "001.sql", upSql: "GRANT SELECT, INSERT ON insight.a, insight.b TO insight_writer; -- GRANT DELETE ON insight.a TO insight_writer;\nGRANT SELECT ON insight.c TO reports_rw;\n/* GRANT UPDATE ON insight.b TO insight_writer; */ GRANT USAGE, SELECT ON SEQUENCE insight.a_id_seq TO insight_writer;" },
    { version: 2, upFile: "002.sql", upSql: "REVOKE INSERT ON TABLE insight.a FROM insight_writer;\nDROP TABLE IF EXISTS insight.b CASCADE;" },
  ];
  const e = W.expectedFromMigrations(fake, 2);
  assert.deepStrictEqual([...e.keys()].sort(), ["sequence insight.a_id_seq SELECT", "sequence insight.a_id_seq USAGE", "table insight.a SELECT"]);
  assert.strictEqual(W.expectedFromMigrations(fake, 1).size, 6);
});

test("parser: refuses forms it cannot expand exactly", () => {
  assert.throws(() => W.parseWriterOps("GRANT ALL ON insight.a TO insight_writer;"), /unsupported privilege 'ALL'/);
  assert.throws(() => W.parseWriterOps("GRANT SELECT ON ALL TABLES IN SCHEMA insight TO insight_writer;"), /ON ALL .* not supported/);
  assert.throws(() => W.parseWriterOps("GRANT SELECT ON insight.a TO insight_writer WITH GRANT OPTION;"), /GRANT OPTION/);
  assert.throws(() => W.parseWriterOps('GRANT SELECT ON "Insight"."A" TO insight_writer;'), /unsupported object name/);
  assert.throws(() => W.parseWriterOps("GRANT USAGE ON insight.a TO insight_writer;"), /unsupported privilege 'USAGE' on table/);
});

test("expected: sources that exist get SELECT + schema USAGE; absent ones are skipped (NOTE); CONNECT on this database", () => {
  const present = new Set(["log.ge_ct_gesys", "log.ge_cv_syserror", "log.ge_mri_gesys"]);
  const e = W.expectedPrivileges({ migs, applied: 12, database: "dev", presentSources: present });
  assert.strictEqual(e.size, 102 + 3 + 1 + 1);
  assert.ok(e.get(W.key("schema", "log", "USAGE")));
  assert.ok(!e.get(W.key("schema", "public", "USAGE")), "no public USAGE without a public source here");
  assert.ok(!e.get(W.key("table", "log.philips_cv_eventlog", "SELECT")));
  assert.ok(e.get(W.key("database", "dev", "CONNECT")));
  const full = W.expectedPrivileges({ migs, applied: 12, database: "dev", presentSources: ALL_SOURCES });
  assert.strictEqual(full.size, 102 + 7 + 2 + 1);
  assert.deepStrictEqual(W.SOURCES.map((s) => s.table), ["log.ge_ct_gesys", "log.ge_cv_syserror", "log.ge_mri_gesys", "log.philips_cv_eventlog",
    "public.logfile_event_history_metadata", "public.systems", "public.sites"]);
});

// ------------------------------------------------------------ diff / plan
const ctx = { database: "dev", presentSources: ALL_SOURCES };
const expAll = () => W.expectedPrivileges({ migs, applied: 12, ...ctx });
const existingAll = (exp) => new Set([...exp.values()].map((e) => e.object));
const asRows = (exp) => [...exp.values()].map((e) => ({ kind: e.kind, object: e.object, priv: e.priv, grantable: false }));

test("seeded server, new role: everything missing; the plan grants it all, grouped per object", () => {
  const exp = expAll();
  const d = W.diffPrivileges({ expected: exp, current: [], existing: existingAll(exp), ...ctx });
  assert.strictEqual(d.missing.length, exp.size);
  const plan = W.planStatements(d);
  assert.ok(plan.includes("GRANT CONNECT ON DATABASE \"dev\" TO insight_writer"));
  assert.ok(plan.includes("GRANT USAGE ON SCHEMA insight TO insight_writer"));
  assert.ok(plan.includes("GRANT DELETE, INSERT, SELECT, UPDATE ON TABLE insight.ge_ct_facts TO insight_writer"));
  assert.ok(plan.includes("GRANT SELECT, USAGE ON SEQUENCE insight.ge_mri_facts_id_seq TO insight_writer"));
  assert.ok(plan.includes("GRANT SELECT ON TABLE public.logfile_event_history_metadata TO insight_writer"));
  assert.ok(plan.every((s) => /^GRANT /.test(s) && / TO insight_writer$/.test(s)));
});

test("idempotent: exactly the expected set -> clean, no statements", () => {
  const exp = expAll();
  const d = W.diffPrivileges({ expected: exp, current: asRows(exp), existing: existingAll(exp), ...ctx });
  assert.ok(W.clean(d));
  assert.deepStrictEqual(W.planStatements(d), []);
});

test("a later migration: only its new grants are missing", () => {
  const exp = expAll();
  const before = W.expectedPrivileges({ migs, applied: 9, ...ctx });
  const d = W.diffPrivileges({ expected: exp, current: asRows(before), existing: existingAll(exp), ...ctx });
  assert.strictEqual(d.missing.length, 26);
  assert.ok(d.missing.every((e) => e.from === "010"));
});

test("extras in scope are revoked (partition, grant option); outside scope is reported, never planned", () => {
  const exp = expAll();
  const cur = asRows(exp);
  cur.find((r) => r.object === "insight.ge_ct_facts" && r.priv === "SELECT").grantable = true;
  cur.push({ kind: "table", object: "insight.ge_ct_facts_2026_12", priv: "INSERT", grantable: false });
  cur.push({ kind: "table", object: "insight.metric_catalog", priv: "TRUNCATE", grantable: false });
  cur.push({ kind: "schema", object: "insight", priv: "CREATE", grantable: false });
  cur.push({ kind: "table", object: "log.ge_ct_gesys", priv: "DELETE", grantable: false });
  cur.push({ kind: "table", object: "log.philips_ct_eventlog", priv: "SELECT", grantable: false });
  cur.push({ kind: "column", object: "public.systems.secret", priv: "SELECT", grantable: false });
  cur.push({ kind: "member of", object: "apps_rw", priv: "MEMBER", grantable: false });
  cur.push({ kind: "database", object: "postgres", priv: "CONNECT", grantable: false });
  const d = W.diffPrivileges({ expected: exp, current: cur, existing: existingAll(exp), ...ctx });
  assert.deepStrictEqual(d.extra.map((e) => `${e.priv} ${e.object}`), ["CREATE insight", "INSERT insight.ge_ct_facts_2026_12", "TRUNCATE insight.metric_catalog", "DELETE log.ge_ct_gesys"]);
  assert.deepStrictEqual(d.grantOption.map((e) => `${e.priv} ${e.object}`), ["SELECT insight.ge_ct_facts"]);
  assert.deepStrictEqual(d.outside.map((e) => `${e.kind} ${e.object}`).sort(),
    ["column public.systems.secret", "database postgres", "member of apps_rw", "table log.philips_ct_eventlog"]);
  const plan = W.planStatements(d);
  assert.ok(plan.includes("REVOKE GRANT OPTION FOR SELECT ON TABLE insight.ge_ct_facts FROM insight_writer"));
  assert.ok(plan.includes("REVOKE INSERT ON TABLE insight.ge_ct_facts_2026_12 FROM insight_writer"));
  assert.ok(plan.includes("REVOKE CREATE ON SCHEMA insight FROM insight_writer"));
  assert.ok(plan.includes("REVOKE DELETE ON TABLE log.ge_ct_gesys FROM insight_writer"));
  assert.ok(!plan.some((s) => /philips_ct_eventlog|secret|apps_rw|postgres/.test(s)), "outside scope is never touched");
});

test("an object an applied migration grants on but which does not exist is ABSENT, not MISSING", () => {
  const exp = expAll();
  const existing = existingAll(exp);
  existing.delete("insight.system_clock");
  const d = W.diffPrivileges({ expected: exp, current: [], existing, ...ctx });
  assert.deepStrictEqual(d.absent, ["insight.system_clock"]);
  assert.ok(!d.missing.some((e) => e.object === "insight.system_clock"));
});

// ------------------------------------------------------------ statement statistics
function fakeConn(trackUtility) {
  const calls = [];
  return {
    calls,
    async one(q) { calls.push(q); if (/track_utility/.test(q)) return { v: trackUtility }; throw new Error(`unexpected ${q}`); },
    async none(q) { calls.push(q); },
  };
}

test("applyStatements: checks track_utility=off before the first statement, refuses otherwise", async () => {
  const ok = fakeConn("off");
  await W.applyStatements(ok, ["GRANT SELECT ON TABLE insight.a TO insight_writer", "REVOKE INSERT ON TABLE insight.b FROM insight_writer"]);
  assert.match(ok.calls[0], /current_setting\('pg_stat_statements\.track_utility', true\)/);
  assert.deepStrictEqual(ok.calls.slice(1), ["GRANT SELECT ON TABLE insight.a TO insight_writer", "REVOKE INSERT ON TABLE insight.b FROM insight_writer"]);
  for (const v of ["on", null]) {
    const bad = fakeConn(v);
    await assert.rejects(W.applyStatements(bad, ["GRANT SELECT ON TABLE insight.a TO insight_writer"]), /track_utility is '(on|null)' in this session, expected 'off'/);
    assert.strictEqual(bad.calls.length, 1, "no statement ran");
  }
});

test("every session that grants starts with track_utility off; verify is read-only", () => {
  const G = require("../maintenance/insight_writer_grants");
  assert.match(G.connect("apply").$cn.options, /-c pg_stat_statements\.track_utility=off/);
  assert.doesNotMatch(G.connect("verify").$cn.options, /track_utility/);
  assert.match(G.connect("verify").$cn.options, /default_transaction_read_only=on/);
  const C = require("../maintenance/create_insight_writer");
  assert.match(C.connect("postgres", "x").$cn.options, /-c pg_stat_statements\.track_utility=off/);
  assert.doesNotMatch(C.connect("insight_writer", "x", { admin: false }).$cn.options, /track_utility/);
  const run = fs.readFileSync(path.join(__dirname, "..", "migrations", "run.js"), "utf8");
  assert.match(run, /executing \? \["-c pg_stat_statements\.track_utility=off"\]/);
  assert.match(run, /\["up", "down", "roundtrip"\]\.includes\(args\.cmd\)/);
  assert.throws(() => G.parseArgs(["verify", "--apply"]), /--apply only goes with apply/);
  assert.throws(() => G.parseArgs(["grant"]), /usage/);
});

test("create_insight_writer: the verifier is never shown, the password is never in a statement", () => {
  const C = require("../maintenance/create_insight_writer");
  const [create] = C.ROLE_STATEMENTS[0];
  assert.match(create, /PASSWORD \$1$/);
  assert.strictEqual(C.shown(create).includes("<generated verifier>"), true);
  const src = fs.readFileSync(path.join(__dirname, "..", "maintenance", "create_insight_writer.js"), "utf8");
  const uses = src.split("\n").filter((l) => l.includes("${password}"));
  assert.strictEqual(uses.length, 1, "the password is interpolated in exactly one place");
  assert.match(uses[0], /INSIGHT_PG_PW=/, "...the .env line, never an out() or a statement");
  assert.match(src, /scramVerifier\(password\)/);
});

test("create_insight_writer .env: template's empty lines are filled in place, values refuse", () => {
  const { envWithLogin } = require("../maintenance/create_insight_writer");
  const now = new Date("2026-12-22T20:00:00Z");
  const example = fs.readFileSync(path.join(__dirname, "..", ".env.example"), "utf8");
  const r = envWithLogin(example, "pw123", now);
  assert.strictEqual(r.how, "filled in place");
  assert.strictEqual(r.text.split("\n").length, example.split("\n").length + 1, "one stamp line added, nothing appended");
  assert.match(r.text, /^# insight pipeline login \(written 2026-12-22T20:00:00\.000Z.*\nINSIGHT_PG_USER="insight_writer"\nINSIGHT_PG_PW="pw123"$/m);
  assert.doesNotMatch(r.text, /^INSIGHT_PG_(USER|PW)=\s/m);
  // no keys at all: appended, as before
  const a = envWithLogin("PGUSER=x", "pw", now);
  assert.strictEqual(a.how, "appended");
  assert.match(a.text, /^PGUSER=x\n\n# insight pipeline login .*\nINSIGHT_PG_USER="insight_writer"\nINSIGHT_PG_PW="pw"\n$/);
  assert.strictEqual(envWithLogin("", "pw", now).text.startsWith("# insight"), true);
  // one empty, one absent
  const m = envWithLogin("A=1\nINSIGHT_PG_PW=''   # x\n", "pw", now);
  assert.strictEqual(m.how, "INSIGHT_PG_PW filled in place, INSIGHT_PG_USER appended");
  assert.match(m.text, /INSIGHT_PG_PW="pw"\n\nINSIGHT_PG_USER="insight_writer"\n$/);
  // refusals
  for (const t of ['INSIGHT_PG_USER=insight_writer', 'INSIGHT_PG_PW="x"', " export INSIGHT_PG_PW = y # c", "INSIGHT_PG_USER=\"\" x"]) {
    assert.throws(() => envWithLogin(`A=1\n${t}\n`, "pw", now), /already has a value/, t);
  }
  assert.throws(() => envWithLogin("INSIGHT_PG_PW=\nINSIGHT_PG_PW=\n", "pw", now), /twice/);
  assert.doesNotThrow(() => envWithLogin("# INSIGHT_PG_PW=old\nXINSIGHT_PG_USER=1\n", "pw", now));
});

// ------------------------------------------------------------ evaluate() against a fake catalog
function fakeCatalog({ roleExists, applied, current = [], missingObjects = [], sources = ALL_SOURCES }) {
  const rows = migs.slice(0, applied).map((m) => ({ version: m.version, name: m.name, checksum: m.checksum, down_checksum: m.downChecksum }));
  const q = async (sql, params) => {
    if (sql === W.CURRENT_SQL) return current;
    if (sql === W.UNEXPECTED_EFFECTIVE_SQL) return [{ obj: "public.pg_stat_statements", priv: "SELECT" }];
    if (sql === W.DEFINER_FUNCS_SQL) return [];
    if (/current_database\(\) AS d/.test(sql)) return { d: "dev" };
    if (/current_user AS u/.test(sql)) return { u: "postgres" };
    if (/FROM pg_roles WHERE rolname/.test(sql)) return { x: roleExists };
    if (/has_schema/.test(sql)) return { has_schema: true, has_table: true };
    if (/FROM insight\.schema_migrations/.test(sql)) return rows;
    if (/unnest\(\$1::text\[\]\) t/.test(sql)) return params[0].map((t) => ({ t, x: sources.has(t) }));
    if (/unnest\(\$1::text\[\]\) o/.test(sql)) return params[0].map((o) => ({ o, x: !missingObjects.includes(o.split(":")[1]) }));
    throw new Error(`unexpected SQL: ${sql.slice(0, 60)}`);
  };
  return { one: q, any: q };
}

test("evaluate + verdict + report: dev today (001..009 seeded, no role) and after a full repair", async () => {
  const dev = await W.evaluate(fakeCatalog({ roleExists: false, applied: 9 }), { migs, checkApplied });
  assert.strictEqual(dev.applied, 9);
  assert.strictEqual(dev.expected.size, 76 + 10);
  assert.deepStrictEqual(W.verdict(dev), { ok: false, gaps: 1 });
  const lines = W.report(dev);
  assert.ok(lines.some((l) => /MISSING role insight_writer/.test(l)));
  assert.ok(lines[0].includes("001..009"));

  const exp = W.expectedPrivileges({ migs, applied: 9, database: "dev", presentSources: ALL_SOURCES });
  const fixed = await W.evaluate(fakeCatalog({ roleExists: true, applied: 9, current: asRows(exp) }), { migs, checkApplied });
  assert.deepStrictEqual(W.verdict(fixed), { ok: true, gaps: 0 });
  assert.ok(W.report(fixed).some((l) => /info read-only access outside the sources \(PUBLIC\): public\.pg_stat_statements/.test(l)));

  const seeded = await W.evaluate(fakeCatalog({ roleExists: true, applied: 9, current: [] }), { migs, checkApplied });
  assert.strictEqual(W.verdict(seeded).gaps, 86);
  assert.strictEqual(W.report(seeded).filter((l) => /^ {2}MISSING /.test(l)).length, 86);
});

test("evaluate: a changed migration file is refused (checksum), as run.js does", async () => {
  const c = fakeCatalog({ roleExists: true, applied: 9 });
  const tampered = migs.map((m) => (m.version === 4 ? { ...m, checksum: "x" } : m));
  await assert.rejects(W.evaluate(c, { migs: tampered, checkApplied }), /004_phase3_derive\.sql changed since it was applied/);
});

test("apply refuses only what its plan cannot fix: an in-scope write extra is revoked, not a refusal", async () => {
  const exp = W.expectedPrivileges({ migs, applied: 9, database: "dev", presentSources: ALL_SOURCES });
  const cur = [...asRows(exp), { kind: "table", object: "log.ge_ct_gesys", priv: "DELETE", grantable: false }];
  const c = fakeCatalog({ roleExists: true, applied: 9, current: cur });
  const q = c.any;
  c.any = c.one = async (sql, p) => (sql === W.UNEXPECTED_EFFECTIVE_SQL ? [{ obj: "log.ge_ct_gesys", priv: "DELETE" }] : q(sql, p));
  const ev = await W.evaluate(c, { migs, checkApplied });
  assert.strictEqual(W.verdict(ev).ok, false, "verify reports it");
  assert.strictEqual(W.refuseBeforePlan(ev), false, "apply goes on");
  assert.deepStrictEqual(W.planStatements(ev.diff), ["REVOKE DELETE ON TABLE log.ge_ct_gesys FROM insight_writer"]);
  const outside = await W.evaluate(fakeCatalog({ roleExists: true, applied: 9, current: [...asRows(exp), { kind: "table", object: "log.other", priv: "SELECT", grantable: false }] }), { migs, checkApplied });
  assert.strictEqual(W.refuseBeforePlan(outside), true, "outside scope: refuse, change nothing");
});
