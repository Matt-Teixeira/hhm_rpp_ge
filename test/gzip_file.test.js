"use strict";
// node test/gzip_file.test.js   (no DB / Redis needed)
// tooling/gzip_file.js gzip_n_save (PLAN-MRI-INSIGHTS.md §13): the log.saved_files
// insert is awaited, on its own pooled connection, in its own transaction with
// SET LOCAL lock / statement timeouts and a client deadline that kills the
// connection; insert, gzip and timeout errors reach gzip_n_save's own catch (an
// ERROR event) instead of an unhandled rejection, which on Node 16 ends the
// ingest process; after a timeout the rest of the process's archive inserts are
// skipped; a failing logger can't make it reject (reviews GZIP-AWAIT round 1
// P2, P3 and round 2 P2, P3). The DB pool and the logger are stubbed (utils/ is
// gitignored; the real pool reads the SSL cert named in .env).
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");
const Module = require("module");

const { type: { W, E }, tag: { cal, cat } } = require("../utils/logger/enums");

const order = [];
const events = [];
const logger = { fail: false };
// db.mode: what the fake connection does. hang: "connect" | "begin" | "insert" | "commit" (a reply that
// never comes, until the connection is killed); insert: an async function for the INSERT; rollback_error.
const db = { calls: [], mode: {}, late: [], pools: [] };
function fakeConnection() {
  const pending = [];
  const hang = () => new Promise((_, rej) => pending.push(rej));
  const step = (name) => { db.calls.push(name); return db.mode.hang === name.toLowerCase() ? hang() : Promise.resolve(); };
  return {
    tx: async (cb) => {
      await step("BEGIN");
      const t = { none: async (q, p) => {
        if (/^SET LOCAL/.test(q)) { db.calls.push(q); return; }
        db.calls.push({ q, p });
        if (db.mode.hang === "insert") return hang();
        return (db.mode.insert || (async () => {}))(q, p);
      } };
      let r;
      try { r = await cb(t); } catch (e) {
        db.calls.push("ROLLBACK");
        if (db.mode.rollback_error) throw db.mode.rollback_error; // pg-promise returns the ROLLBACK's error
        throw e;
      }
      await step("COMMIT");
      return r;
    },
    done: (kill) => {
      db.calls.push(kill ? "kill" : "release");
      if (kill) for (const rej of pending.splice(0)) rej(new Error("Connection terminated"));
    },
  };
}
// the ingest pool: its connection settings ($cn) and pgp, from which the archive pool is made
const INGEST_CN = { host: "made-up-host", port: 5432, database: "made_up_db", user: "made_up_user", ssl: { require: true } };
const archivePool = {
  connect: async () => {
    db.calls.push("connect");
    const c = fakeConnection();
    if (db.mode.hang === "connect") return new Promise((res) => db.late.push(() => res(c)));
    return c;
  },
};
const ingestPool = {
  $cn: INGEST_CN,
  $config: { pgp: (cn) => { db.pools.push(cn); return archivePool; } },
  connect: async () => { throw new Error("the ingest pool must not be used: the archive has its own pool"); },
  tx: async () => { throw new Error("db.tx must not be used: the archive runs on its own connection"); },
  none: async () => { throw new Error("db.none must not be used: the insert runs in its own transaction"); },
};
const stubs = {
  "../utils/db/pg-pool": ingestPool,
  "../utils/logger/log": [async (type, run_log, func, tag, note, err) => {
    if (logger.fail && type === E) throw new Error("logger down");
    events.push({ type, func, tag, note, err: err ? err.message : null });
  }],
};
const MOD = require.resolve("../tooling/gzip_file");
// a fresh module each time: the "archive stopped" state lasts one process (one cron run)
function load(deadline_ms) {
  delete require.cache[MOD];
  const orig = Module._load;
  Module._load = function (request, parent, isMain) {
    if (parent && parent.filename === MOD && Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    return orig.call(this, request, parent, isMain);
  };
  try {
    const m = require(MOD);
    if (deadline_ms) m.ARCHIVE_DEADLINE_MS = deadline_ms;
    return m;
  } finally { Module._load = orig; }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gzip-file-"));
const file = path.join(tmp, "gesys_SYS_A.log");
fs.writeFileSync(file, "made-up log line 1\nmade-up log line 2\n");
const file2 = path.join(tmp, "gesys_SYS_B.log");
fs.writeFileSync(file2, "made-up log line 3\n");
const RUN_LOG = { log_events: [] };
const CAPTURED = new Date("2026-11-23T14:48:05Z");
const unhandled = [];
process.on("unhandledRejection", (e) => unhandled.push(e));
const reset = () => { order.length = 0; db.calls.length = 0; db.mode = {}; db.late.length = 0; db.pools.length = 0; events.length = 0; logger.fail = false; stubs["../utils/db/pg-pool"] = ingestPool; };
const quiet = async (fn) => { const log = console.log; console.log = () => {}; try { return await fn(); } finally { console.log = log; } };
const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const pgError = (code, message) => Object.assign(new Error(message), { code });
const SET = "SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '30s'";
const shape = () => db.calls.map((c) => (typeof c === "object" ? "INSERT" : c === SET ? "SET" : c));
// the skip after a stop: an ERROR "not archived" for each later file, and no DB call
async function assertSkips(gzip_n_save, why) {
  const n = db.calls.length, e = events.length;
  db.mode = { insert: async () => { throw new Error("must not be called"); } };
  await quiet(() => gzip_n_save("job-x", RUN_LOG, "SYS_B", "gesys_SYS_B.log", CAPTURED, file2));
  assert.strictEqual(db.calls.length, n, "no DB call after the stop");
  assert.strictEqual(events.length, e + 1);
  assert.strictEqual(events[e].type, E);
  assert.match(events[e].err, new RegExp(`^not archived: the log\\.saved_files insert for gesys_SYS_A\\.log hit its ${why}; the rest of this run's archive inserts are skipped$`));
}

test("the insert is awaited, on its own connection, in its own transaction with SET LOCAL lock_timeout 5s and statement_timeout 30s; the same INSERT, the gzipped file", async () => {
  reset();
  const gzip_n_save = load();
  db.mode.insert = () => new Promise((r) => setTimeout(() => { order.push("insert done"); r(); }, 40));
  await gzip_n_save("job-1", RUN_LOG, "SYS_A", "gesys_SYS_A.log", CAPTURED, file);
  order.push("gzip_n_save returned");
  assert.deepStrictEqual(order, ["insert done", "gzip_n_save returned"]);
  assert.deepStrictEqual([gzip_n_save.ARCHIVE_LOCK_TIMEOUT, gzip_n_save.ARCHIVE_STATEMENT_TIMEOUT, gzip_n_save.ARCHIVE_DEADLINE_MS], ["5s", "30s", 45000]);
  assert.deepStrictEqual(shape(), ["connect", "BEGIN", "SET", "INSERT", "COMMIT", "release"]);
  const ins = db.calls.find((c) => typeof c === "object");
  const [system_id, file_name, buffer, captured] = ins.p;
  assert.deepStrictEqual([system_id, file_name, captured], ["SYS_A", "gesys_SYS_A.log", CAPTURED]);
  assert.match(ins.q, /^INSERT INTO log\.saved_files \(system_id, file_name, buffer, capture_datetime\) VALUES \(\$1, \$2, \$3, \$4\)$/);
  assert.strictEqual(zlib.gunzipSync(buffer).toString(), fs.readFileSync(file, "utf8"));
  assert.deepStrictEqual(events, []);
  // the archive pool: the ingest pool's settings + one connection, a connect timeout, exit on idle; made once
  assert.deepStrictEqual(db.pools, [{ ...INGEST_CN, max: 1, connectionTimeoutMillis: 10000, allowExitOnIdle: true }]);
  assert.strictEqual(gzip_n_save.ARCHIVE_CONNECT_TIMEOUT_MS, 10000);
  await gzip_n_save("job-1", RUN_LOG, "SYS_B", "gesys_SYS_B.log", CAPTURED, file2);
  assert.strictEqual(db.pools.length, 1, "one archive pool per process");
});

test("a failed insert is an ERROR event of gzip_n_save, not an unhandled rejection; the connection is released; later archives go on", async () => {
  reset();
  const gzip_n_save = load();
  db.mode.insert = async () => { throw new Error("connection terminated unexpectedly"); };
  await quiet(() => gzip_n_save("job-2", RUN_LOG, "SYS_A", "gesys_SYS_A.log", CAPTURED, file));
  await settle();
  assert.deepStrictEqual(unhandled, []);
  assert.deepStrictEqual(events, [{ type: E, func: "gzip_n_save", tag: cat, note: { job_id: "job-2", file_path: file }, err: "connection terminated unexpectedly" }]);
  assert.deepStrictEqual(shape(), ["connect", "BEGIN", "SET", "INSERT", "ROLLBACK", "release"]);
  db.mode = {};
  await gzip_n_save("job-2", RUN_LOG, "SYS_B", "gesys_SYS_B.log", CAPTURED, file2);
  assert.strictEqual(db.calls.filter((c) => c === "COMMIT").length, 1, "not a timeout: the next file is archived");
  assert.strictEqual(events.length, 1);
});

for (const [code, name, limit] of [["55P03", "lock_timeout", "5s"], ["57014", "statement_timeout", "30s"]]) {
  test(`${name} (${code}): an ERROR for that file, then the rest of this process's archives are skipped (no DB call); a fresh process archives again`, async () => {
    reset();
    const gzip_n_save = load();
    db.mode.insert = () => new Promise((_, rej) => setTimeout(() => rej(pgError(code, `canceling statement due to ${code === "55P03" ? "lock" : "statement"} timeout`)), 20));
    await quiet(() => gzip_n_save("job-5", RUN_LOG, "SYS_A", "gesys_SYS_A.log", CAPTURED, file));
    assert.strictEqual(events[0].type, E);
    await assertSkips(gzip_n_save, `${name} \\(${limit}\\)`);
    await gzip_n_save("job-5", RUN_LOG, "SYS_C", "nope.log", CAPTURED, path.join(tmp, "nope.log"));
    assert.strictEqual(events[events.length - 1].type, W, "a missing file is still the usual WARN");
    const fresh = load();
    db.mode = {};
    await fresh("job-6", RUN_LOG, "SYS_A", "gesys_SYS_A.log", CAPTURED, file);
    assert.strictEqual(db.calls[db.calls.length - 1], "release");
    assert.strictEqual(db.calls[db.calls.length - 2], "COMMIT");
    await settle();
    assert.deepStrictEqual(unhandled, []);
  });
}

test("round 2 P3: the INSERT times out and the ROLLBACK then fails with another error: archives still stop, and the ERROR keeps the timeout", async () => {
  reset();
  const gzip_n_save = load();
  db.mode.insert = async () => { throw pgError("57014", "canceling statement due to statement timeout"); };
  db.mode.rollback_error = pgError("08006", "connection failure during rollback");
  await quiet(() => gzip_n_save("job-8", RUN_LOG, "SYS_A", "gesys_SYS_A.log", CAPTURED, file));
  assert.strictEqual(events.length, 1);
  assert.strictEqual(events[0].err, "canceling statement due to statement timeout; the rollback then failed: connection failure during rollback");
  await assertSkips(gzip_n_save, "statement_timeout \\(30s\\)");
  await settle();
  assert.deepStrictEqual(unhandled, []);
});

const HUNG = {
  begin: ["connect", "BEGIN", "kill"],
  insert: ["connect", "BEGIN", "SET", "INSERT", "kill", "ROLLBACK"], // the kill fails the pending INSERT; the ROLLBACK on a dead connection fails too
  commit: ["connect", "BEGIN", "SET", "INSERT", "COMMIT", "kill"], // the outcome is unknown; never retried
};
for (const phase of ["begin", "insert", "commit"]) {
  test(`round 2 P2: no reply to ${phase.toUpperCase()}: the client deadline kills the connection, logs an ERROR, stops later archives, and returns in time`, { timeout: 5000 }, async () => {
    reset();
    const gzip_n_save = load(60);
    db.mode.hang = phase;
    const t0 = Date.now();
    await quiet(() => gzip_n_save("job-9", RUN_LOG, "SYS_A", "gesys_SYS_A.log", CAPTURED, file));
    assert.ok(Date.now() - t0 < 1000, "bounded by the deadline");
    await settle();
    assert.deepStrictEqual(shape(), HUNG[phase], "killed, never released back to the pool");
    assert.strictEqual(events.length, 1);
    assert.match(events[0].err, /^the log\.saved_files insert for gesys_SYS_A\.log exceeded its client deadline \(60 ms\): connection closed$/);
    await assertSkips(gzip_n_save, "client deadline \\(60 ms\\)");
    await settle(80);
    assert.deepStrictEqual(unhandled, [], "the killed transaction's rejection is handled");
  });
}

test("round 2 P2: no connection from the pool within the deadline: an ERROR, archives stop; a connection that arrives later is dropped, not used", { timeout: 5000 }, async () => {
  reset();
  const gzip_n_save = load(60);
  db.mode.hang = "connect";
  const t0 = Date.now();
  await quiet(() => gzip_n_save("job-10", RUN_LOG, "SYS_A", "gesys_SYS_A.log", CAPTURED, file));
  assert.ok(Date.now() - t0 < 1000);
  assert.match(events[0].err, /exceeded its client deadline \(60 ms\): no connection had been acquired$/);
  for (const go of db.late.splice(0)) go(); // the pool hands the connection over after the deadline
  await settle();
  assert.deepStrictEqual(shape(), ["connect", "kill"], "dropped: no BEGIN on it, killed rather than released");
  await assertSkips(gzip_n_save, "client deadline \\(60 ms\\)");
  assert.deepStrictEqual(unhandled, []);
});

test("round 3 P2, with the real pg-promise and pg-pool: a connection whose setup never finishes is destroyed by the pool's connect timeout; an ERROR; archives stop; nothing is left in the pool", { timeout: 5000 }, async () => {
  reset();
  const { EventEmitter } = require("events");
  const made = [];
  class HangingClient extends EventEmitter { // TCP up, but no reply to the SSL request or the authentication
    constructor() {
      super();
      made.push(this);
      this.destroyed = false;
      this.connection = { stream: { destroy: () => {
        this.destroyed = true;
        const cb = this._cb; this._cb = null;
        if (cb) cb(new Error("Connection terminated unexpectedly"));
      } } };
    }
    connect(cb) { this._cb = cb; }
    end() { this.connection.stream.destroy(); }
  }
  const pgp = require("pg-promise")();
  stubs["../utils/db/pg-pool"] = pgp({ host: "made-up-host", database: "made_up_db", user: "made_up_user", Client: HangingClient });
  const gzip_n_save = load(2000);
  gzip_n_save.ARCHIVE_CONNECT_TIMEOUT_MS = 50;
  const t0 = Date.now();
  await quiet(() => gzip_n_save("job-11", RUN_LOG, "SYS_A", "gesys_SYS_A.log", CAPTURED, file));
  assert.ok(Date.now() - t0 < 1500, "ended by the pool's connect timeout, before the client deadline");
  assert.strictEqual(made.length, 1);
  assert.strictEqual(made[0].destroyed, true, "the connecting client's socket is destroyed");
  assert.strictEqual(events.length, 1);
  assert.strictEqual(events[0].type, E);
  await quiet(() => gzip_n_save("job-11", RUN_LOG, "SYS_B", "gesys_SYS_B.log", CAPTURED, file2));
  assert.strictEqual(made.length, 1, "archives stopped: no second connection attempt");
  assert.match(events[1].err, /^not archived: no connection for the log\.saved_files insert of gesys_SYS_A\.log \(.+\); the rest of this run's archive inserts are skipped$/);
  await settle();
  assert.deepStrictEqual(unhandled, []);
  stubs["../utils/db/pg-pool"].$pool.end();
});

test("a gzip failure is an ERROR event and inserts nothing (no row without a buffer)", async () => {
  reset();
  const gzip_n_save = load();
  const saved = zlib.gzip;
  zlib.gzip = (buf, cb) => cb(new Error("gzip blew up"));
  try {
    await quiet(() => gzip_n_save("job-3", RUN_LOG, "SYS_A", "gesys_SYS_A.log", CAPTURED, file));
  } finally {
    zlib.gzip = saved;
  }
  await settle();
  assert.strictEqual(db.calls.length, 0);
  assert.deepStrictEqual(events, [{ type: E, func: "gzip_n_save", tag: cat, note: { job_id: "job-3", file_path: file }, err: "gzip blew up" }]);
  assert.deepStrictEqual(unhandled, []);
});

test("a failing logger can't make gzip_n_save reject: an insert error with the ERROR log throwing still resolves", async () => {
  reset();
  const gzip_n_save = load();
  db.mode.insert = async () => { throw new Error("connection terminated unexpectedly"); };
  logger.fail = true;
  await assert.doesNotReject(quiet(() => gzip_n_save("job-7", RUN_LOG, "SYS_A", "gesys_SYS_A.log", CAPTURED, file)));
  await settle();
  assert.deepStrictEqual(unhandled, []);
});

test("a missing file is the usual WARN 'File Not Present' and inserts nothing (unchanged)", async () => {
  reset();
  const gzip_n_save = load();
  const missing = path.join(tmp, "nope.log");
  await gzip_n_save("job-4", RUN_LOG, "SYS_B", "nope.log", CAPTURED, missing);
  assert.strictEqual(db.calls.length, 0);
  assert.deepStrictEqual(events, [{ type: W, func: "gzip_n_save", tag: cal, note: { job_id: "job-4", message: "File Not Present", file_path: missing }, err: null }]);
});

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
