"use strict";
// insight_writer's catalog SQL and tools against a REAL PostgreSQL 16. The
// fake connection of writer_privileges.test.js cannot see a query the server
// refuses (2026-12-30: "operator is not unique: text || "char"").
//
// Skipped by a plain `npm test`. Run it with test/run_pg_test.sh, which starts
// a throwaway postgres:16 on a network of its own and removes it afterwards.
// It creates roles and schemas, so it takes its target from TEST_PG_* only
// (never PGHOST / .env) and refuses any database not named DB below.
const test = require("node:test");
const assert = require("node:assert");
const path = require("path");
const { spawn } = require("child_process");

const DB = "pgtest_throwaway";
const REPO = path.join(__dirname, "..");
const host = process.env.TEST_PG_HOST;
const password = process.env.TEST_PG_PASSWORD;

test("insight_writer on a real PostgreSQL 16", { skip: host ? false : "TEST_PG_HOST not set (test/run_pg_test.sh)" }, async (t) => {
  const pgp = require("pg-promise")({ noWarnings: true });
  const W = require("../maintenance/lib/writer_privileges");
  const { loadMigrations, checkApplied } = require("../migrations/lib/files");
  const migs = loadMigrations();
  const db = pgp({ host, port: 5432, user: "postgres", password, database: DB, max: 1 });
  t.after(() => db.$pool.end());
  assert.strictEqual((await db.one("SELECT current_database() AS d")).d, DB);

  // A repo script as an operator runs it: each answer is typed when its prompt
  // appears, or all are piped at once. The environment wins over .env.
  const run = (args, answers = [], { piped = false } = {}) => new Promise((resolve, reject) => {
    const p = spawn(process.execPath, args, {
      cwd: REPO,
      env: { ...process.env, PGHOST: host, PGPORT: "5432", PGDATABASE: DB, PGUSER: "postgres", PGPASSWORD: password, PG_SSLMODE: "disable", INSIGHT_WRITER_PW: "x".repeat(40) },
    });
    let text = "";
    let asked = 0;
    p.stdin.on("error", () => {}); // the script may exit without reading
    if (piped) p.stdin.end(answers.map((a) => `${a}\n`).join(""));
    p.stdout.on("data", (d) => {
      text += d;
      while (!piped && (text.match(/ to continue[^\n]*?: /g) || []).length > asked && asked < answers.length) p.stdin.write(`${answers[asked++]}\n`);
    });
    p.stderr.on("data", (d) => { text += d; });
    p.on("error", reject);
    p.on("close", (code) => resolve({ code, text }));
  });
  const grants = (...a) => run(["maintenance/insight_writer_grants.js", ...a], [DB, "APPLY"]);
  const create = (...a) => run(["maintenance/create_insight_writer.js", ...a], [DB, "APPLY"]);
  const current = async () => (await db.any(W.CURRENT_SQL, [W.ROLE])).map((r) => `${r.kind} ${r.object} ${r.priv}`);

  // Seeded server: every migration applied, no insight_writer, no privileges.
  await db.none(`CREATE SCHEMA log; CREATE SCHEMA api; CREATE SCHEMA config;
    ${W.SOURCES.map((s) => `CREATE TABLE ${s.table} (id bigint);`).join("\n")}
    CREATE ROLE insight_writer; CREATE ROLE partition_owner NOLOGIN; CREATE ROLE odd_jobs_rw LOGIN; GRANT partition_owner TO odd_jobs_rw`);
  const up = await run(["migrations/run.js", "up", "--apply"], [DB, "APPLY"]);
  assert.strictEqual(up.code, 0, up.text);
  await db.none("DROP OWNED BY insight_writer; DROP ROLE insight_writer");

  await t.test("a SECURITY DEFINER function PUBLIC can execute is refused; a grant to another role does not matter", async () => {
    await db.none("CREATE FUNCTION config.definer_fn() RETURNS int LANGUAGE sql SECURITY DEFINER AS 'SELECT 1'");
    let r = await create();
    assert.strictEqual(r.code, 1, r.text);
    assert.match(r.text, /UNSAFE EXECUTE on SECURITY DEFINER config\.definer_fn\(\)/);
    await db.none("GRANT EXECUTE ON FUNCTION config.definer_fn() TO partition_owner");
    r = await create();
    assert.strictEqual(r.code, 1, "the grant alone leaves PUBLIC's EXECUTE in place");
    await db.none("REVOKE EXECUTE ON FUNCTION config.definer_fn() FROM PUBLIC");
    assert.ok((await db.one("SELECT has_function_privilege('odd_jobs_rw', 'config.definer_fn()', 'EXECUTE') AS x")).x);
    r = await create();
    assert.strictEqual(r.code, 0, r.text);
  });

  await t.test("create: the dry run persists nothing; --apply gives exactly the expected set and a working login", async () => {
    assert.ok(!(await db.one("SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1) AS x", [W.ROLE])).x);
    const r = await create("--apply");
    assert.strictEqual(r.code, 0, r.text);
    assert.match(r.text.trim().split("\n").pop(), /^PROVEN: /);
    const v = await grants("verify");
    assert.strictEqual(v.code, 0, v.text);
    const ev = await W.evaluate(db, { migs, checkApplied });
    assert.strictEqual(ev.applied, migs.length);
    assert.strictEqual((await current()).length, ev.expected.size);
  });

  await t.test("CURRENT_SQL: every kind of direct privilege is read back", async () => {
    await db.none(`GRANT SELECT (id) ON log.ge_ct_gesys TO insight_writer;
      GRANT EXECUTE ON FUNCTION config.definer_fn() TO insight_writer;
      GRANT partition_owner TO insight_writer;
      ALTER DEFAULT PRIVILEGES IN SCHEMA log GRANT SELECT ON TABLES TO insight_writer;
      ALTER DEFAULT PRIVILEGES GRANT USAGE ON SEQUENCES TO insight_writer`);
    const cur = await current();
    for (const k of ["table log.ge_ct_gesys SELECT", "sequence insight.ge_ct_facts_id_seq USAGE", "schema insight USAGE", `database ${DB} CONNECT`,
      "column log.ge_ct_gesys.id SELECT", "function config.definer_fn() EXECUTE", "member of partition_owner MEMBER",
      "default acl postgres r SELECT", "default acl postgres S USAGE"]) assert.ok(cur.includes(k), `${k} in ${cur.join("; ")}`);
    const v = await grants("verify");
    assert.strictEqual(v.code, 1, v.text);
    assert.match(v.text, /OUTSIDE SELECT on default acl postgres r /);
    const refused = await grants("apply", "--apply");
    assert.strictEqual(refused.code, 2, refused.text);
    assert.match(refused.text, /OUTSIDE \/ ABSENT \/ SECURITY DEFINER items above .* nothing changed/);
    await db.none(`REVOKE SELECT (id) ON log.ge_ct_gesys FROM insight_writer;
      REVOKE EXECUTE ON FUNCTION config.definer_fn() FROM insight_writer;
      REVOKE partition_owner FROM insight_writer;
      ALTER DEFAULT PRIVILEGES IN SCHEMA log REVOKE SELECT ON TABLES FROM insight_writer;
      ALTER DEFAULT PRIVILEGES REVOKE USAGE ON SEQUENCES FROM insight_writer;
      GRANT SELECT ON log.ge_ct_gesys TO insight_writer`); // the table-level grant, which a column REVOKE may not touch
  });

  await t.test("apply: grants what is missing, revokes what is extra, then has nothing to do", async () => {
    await db.none("REVOKE INSERT ON insight.ge_ct_facts FROM insight_writer; GRANT DELETE ON log.ge_ct_gesys TO insight_writer; GRANT CREATE ON SCHEMA log TO insight_writer");
    assert.strictEqual((await grants("verify")).code, 1);
    const r = await grants("apply", "--apply");
    assert.strictEqual(r.code, 0, r.text);
    assert.match(r.text, /GRANT INSERT ON TABLE insight\.ge_ct_facts TO insight_writer/);
    assert.match(r.text, /REVOKE DELETE ON TABLE log\.ge_ct_gesys FROM insight_writer/);
    assert.match(r.text, /REVOKE CREATE ON SCHEMA log FROM insight_writer/);
    assert.strictEqual((await grants("verify")).code, 0);
    assert.match((await grants("apply")).text, /nothing to do/);
  });

  await t.test("apply --apply takes piped answers; a missing or wrong one changes nothing", async () => {
    const args = ["maintenance/insight_writer_grants.js", "apply", "--apply"];
    await db.none("REVOKE INSERT ON insight.ge_ct_facts FROM insight_writer");
    for (const [answers, why] of [[[DB], /no input: aborted/], [[DB, "no"], /not confirmed: aborted/], [["other", "APPLY"], /database name mismatch/]]) {
      const r = await run(args, answers, { piped: true });
      assert.strictEqual(r.code, 2, r.text);
      assert.match(r.text, why);
    }
    assert.strictEqual((await grants("verify")).code, 1, "still missing");
    const r = await run(args, [DB, "APPLY"], { piped: true });
    assert.strictEqual(r.code, 0, r.text);
    assert.strictEqual((await grants("verify")).code, 0);
  });
});
