"use strict";
// utils/db/pg-env.js: the connection target shared by the ingest pool and the
// insight pipeline / migration runner / maintenance tools (docker paradigm:
// PGHOST family, fail-closed CA verification). No connection is opened.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { buildSsl, pgTarget, pgLogin } = require("../utils/db/pg-env");

const KEYS = ["PGHOST", "PGPORT", "PGDATABASE", "PGUSER", "PGPASSWORD", "PG_HOST", "PG_PORT", "PG_DB", "PG_USER", "PG_PW",
  "PG_SSLMODE", "PG_SSL_PATH", "INSIGHT_PG_USER", "INSIGHT_PG_PW"];
function withEnv(env, fn) {
  const saved = {};
  for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
  Object.assign(process.env, env);
  try { return fn(); } finally {
    for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
}
const tmpCa = () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pgenv-")), "ca.crt");
  fs.writeFileSync(f, "-----BEGIN CERTIFICATE-----\nfake\n-----END CERTIFICATE-----\n");
  return f;
};

test("buildSsl: disable / require / verify-full (CA as `ca`) / fail closed", () => {
  const ca = tmpCa();
  withEnv({}, () => assert.strictEqual(buildSsl(), false));
  withEnv({ PG_SSLMODE: "require" }, () => assert.deepStrictEqual(buildSsl(), { rejectUnauthorized: false }));
  withEnv({ PG_SSLMODE: "verify-full", PG_SSL_PATH: ca }, () => {
    const s = buildSsl();
    assert.strictEqual(s.rejectUnauthorized, true);
    assert.match(s.ca, /BEGIN CERTIFICATE/);
    assert.ok(!("cert" in s), "the CA is never passed as a client cert");
  });
  withEnv({ PG_SSLMODE: "verify-full" }, () => assert.throws(buildSsl, /requires PG_SSL_PATH/));
  withEnv({ PG_SSLMODE: "verify-ca", PG_SSL_PATH: "/nonexistent/ca.crt" }, () => assert.throws(buildSsl, /ENOENT/));
  withEnv({ PG_SSLMODE: "bogus" }, () => assert.throws(buildSsl, /unknown PG_SSLMODE/));
});

test("pgTarget / pgLogin: PGHOST family first, pre-docker PG_* only as a fallback", () => {
  withEnv({ PGHOST: "pg_db", PGPORT: "5433", PGDATABASE: "dev", PGUSER: "app", PGPASSWORD: "x",
    PG_HOST: "old", PG_PORT: "1", PG_DB: "olddb", PG_USER: "olduser", PG_PW: "y" }, () => {
    assert.deepStrictEqual(pgTarget(), { host: "pg_db", port: 5433, database: "dev", ssl: false });
    assert.deepStrictEqual(pgLogin(), { user: "app", password: "x" });
  });
  withEnv({ PG_HOST: "old", PG_DB: "olddb", PG_USER: "olduser", PG_PW: "y" }, () => {
    assert.deepStrictEqual(pgTarget(), { host: "old", port: 5432, database: "olddb", ssl: false });
    assert.deepStrictEqual(pgLogin(), { user: "olduser", password: "y" });
  });
});

test("insight connect(): PGHOST target, verified CA, its own logins (no connection opened)", () => {
  const ca = tmpCa();
  const env = { PGHOST: "pg_db", PGPORT: "5432", PGDATABASE: "dev", PGUSER: "hhm_rpp_ge_rw", PGPASSWORD: "app",
    PG_SSLMODE: "verify-full", PG_SSL_PATH: ca };
  const { connect } = require("../insight/db");
  withEnv(env, () => {
    const r = connect("readonly").$cn;
    assert.strictEqual(r.host, "pg_db");
    assert.strictEqual(r.database, "dev");
    assert.strictEqual(r.user, "hhm_rpp_ge_rw", "readonly falls back to the .env login");
    assert.strictEqual(r.ssl.rejectUnauthorized, true);
    assert.match(r.ssl.ca, /BEGIN CERTIFICATE/);
    assert.ok(!("cert" in r.ssl));
    assert.match(r.options, /default_transaction_read_only=on/);
    assert.throws(() => connect("writer"), /INSIGHT_PG_USER \/ INSIGHT_PG_PW not set/, "writes never fall back to the app role");
  });
  withEnv({ ...env, INSIGHT_PG_USER: "insight_writer", INSIGHT_PG_PW: "w" }, () => {
    const w = connect("writer").$cn;
    assert.strictEqual(w.user, "insight_writer");
    assert.ok(!/read_only/.test(w.options));
  });
});

test("no DB client outside utils/db reads the retired PG_HOST/PG_DB/PG_USER/PG_PW names or passes a CA as cert", () => {
  const ROOT = path.resolve(__dirname, "..");
  const files = ["insight/db.js", "migrations/run.js", "maintenance/dedupe_ge_ct_gesys.js",
    "maintenance/backfill_ge_cv_prev_tail.js", "maintenance/create_insight_writer.js"];
  for (const f of files) {
    const src = fs.readFileSync(path.join(ROOT, f), "utf8");
    assert.doesNotMatch(src, /process\.env\.PG_(HOST|PORT|DB|USER|PW)\b/, f);
    assert.doesNotMatch(src, /cert: fs\.readFileSync/, f);
    assert.match(src, /require\("\.\.\/utils\/db\/pg-env"\)/, f);
  }
});
