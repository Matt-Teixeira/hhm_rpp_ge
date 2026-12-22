const db = require("../utils/db/pg-pool");
const zlib = require("zlib");
const fs = require("fs");
const { promisify } = require("util");

const [addLogEvent] = require("../utils/logger/log");
const {
  type: { I, W, E },
  tag: { cal, cat }
} = require("../utils/logger/enums");

const gzip_n_save = async (
  job_id,
  run_log,
  system_id,
  file_name,
  capture_datetime,
  path
) => {
  try {
    const file_present = fs.existsSync(path);
    if (!file_present) {
      await addLogEvent(
        W,
        run_log,
        "gzip_n_save",
        cal,
        { job_id, message: "File Not Present", file_path: path },
        null
      );
      return;
    }
    if (archive_stopped) {
      throw new Error(`not archived: ${archive_stopped}; the rest of this run's archive inserts are skipped`);
    }
    const file_content = fs.readFileSync(path);

    const buffer = await compress_file(file_content);

    await insert_buffer(system_id, file_name, buffer, capture_datetime);
  } catch (error) {
    // Guarded: a failing logger must not turn an archive failure into a
    // rejection that skips the caller's remaining files (review GZIP-AWAIT P3).
    try {
      await addLogEvent(
        E,
        run_log,
        "gzip_n_save",
        cat,
        { job_id, file_path: path },
        error
      );
    } catch (log_error) {
      console.log(log_error);
    }
    console.log(error);
  }
};

// Bounds for one archive insert (PLAN-MRI-INSIGHTS.md §13.7, review
// GZIP-AWAIT P2), set with SET LOCAL inside the insert's own transaction, so
// the shared ingest pool's sessions keep their settings (utils/ is gitignored,
// so the pool config is not changed here).
const ARCHIVE_LOCK_TIMEOUT = "5s";
const ARCHIVE_STATEMENT_TIMEOUT = "30s";
// SQLSTATE of a cancelled statement (statement_timeout) and of lock_timeout.
const TIMEOUT_CODES = new Set(["57014", "55P03"]);
// Client-side deadline for one archive: acquiring its connection, then BEGIN,
// SET, INSERT and COMMIT (or ROLLBACK). The server limits above can't end a
// wait for a reply that never comes (a silent network failure); at this
// deadline the archive's connection is killed (review GZIP-AWAIT round 2 P2).
// Above the 30 s statement limit, so a server timeout is reported first.
let ARCHIVE_DEADLINE_MS = 45000;
// The archive's own small pool: the ingest pool's connection settings (its
// $cn, from the gitignored utils/db/pg-pool.js) plus a connect timeout, which
// only the pool can enforce on a connection still being set up (SSL,
// authentication): at the timeout pg-pool destroys that client's socket and
// drops it (review GZIP-AWAIT round 3 P2). One connection, used serially;
// allowExitOnIdle, so an idle archive connection never keeps the ingest
// process alive. The shared ingest pool is not changed. Created on first use.
let ARCHIVE_CONNECT_TIMEOUT_MS = 10000;
let archive_db = null;
function archive_pool() {
  if (!archive_db) {
    if (!db.$cn || typeof db.$cn !== "object" || !db.$config || !db.$config.pgp) throw new Error("archive pool: the ingest pool's connection settings are not available");
    archive_db = db.$config.pgp(Object.assign({}, db.$cn, { max: 1, connectionTimeoutMillis: ARCHIVE_CONNECT_TIMEOUT_MS, allowExitOnIdle: true }));
  }
  return archive_db;
}
// After an archive times out (server limit or client deadline), the rest of
// this process's archive inserts are skipped (an ERROR each), so a locked,
// stalled or unreachable log.saved_files costs a run at most one timeout. One
// process per cron run.
let archive_stopped = null;
const stop_archives = (why) => { if (!archive_stopped) archive_stopped = why; };
const timeout_text = (error, file_name) =>
  `the log.saved_files insert for ${file_name} hit its ${error.code === "55P03" ? `lock_timeout (${ARCHIVE_LOCK_TIMEOUT})` : `statement_timeout (${ARCHIVE_STATEMENT_TIMEOUT})`}`;

// A gzip error reaches gzip_n_save's catch (an ERROR event; nothing is
// inserted), instead of an insert without a buffer (PLAN-MRI-INSIGHTS.md §13).
const compress_file = async (file_content) => {
  const gzipAsync = promisify(zlib.gzip);
  return gzipAsync(file_content);
};

// Awaited: gzip_n_save returns only once the row is written, and an insert
// error reaches its catch (an ERROR event; the loop goes on to the next
// system). Not awaited, a failed insert was an unhandled rejection, which on
// Node 16 ends the whole ingest process before its run log is written
// (PLAN-MRI-INSIGHTS.md §11.9, §13). Bounded by the limits above: its own
// pooled connection, so the client deadline can kill it without touching any
// other ingest query's connection. A COMMIT whose reply never came has an
// unknown outcome; it is never retried.
const insert_buffer = async (
  system_id,
  file_name,
  buffer,
  capture_datetime
) => {
  const query =
    "INSERT INTO log.saved_files (system_id, file_name, buffer, capture_datetime) VALUES ($1, $2, $3, $4)";
  const deadline_ms = ARCHIVE_DEADLINE_MS;
  let expired = false;
  let sco = null;
  let timeout = null; // a server timeout inside the transaction, kept in case ROLLBACK replaces it
  let timer = null;
  const work = (async () => {
    let c;
    try {
      c = await archive_pool().connect();
    } catch (error) {
      // no connection (the connect timeout, or any connect error): later
      // archives would most likely fail the same way, each after a wait
      stop_archives(`no connection for the log.saved_files insert of ${file_name} (${error && error.message})`);
      throw error;
    }
    if (expired) {
      try { c.done(true); } catch (_) { /* already gone */ } // acquired after the deadline: drop it
      return;
    }
    sco = c;
    try {
      await c.tx(async (t) => {
        try {
          await t.none(`SET LOCAL lock_timeout = '${ARCHIVE_LOCK_TIMEOUT}'; SET LOCAL statement_timeout = '${ARCHIVE_STATEMENT_TIMEOUT}'`);
          await t.none(query, [system_id, file_name, buffer, capture_datetime]);
        } catch (error) {
          // recorded before pg-promise's ROLLBACK, whose own failure would
          // replace this error (review GZIP-AWAIT round 2 P3)
          if (TIMEOUT_CODES.has(error && error.code)) {
            timeout = error;
            stop_archives(timeout_text(error, file_name));
          }
          throw error;
        }
      });
    } finally {
      if (!expired) {
        sco = null;
        c.done();
      }
    }
  })();
  work.catch(() => {}); // after the deadline its rejection (the killed connection) is expected
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      expired = true;
      reject(Object.assign(new Error(`the log.saved_files insert for ${file_name} exceeded its client deadline (${deadline_ms} ms): ${sco ? "connection closed" : "no connection had been acquired"}`), { deadline: true }));
    }, deadline_ms);
  });
  try {
    await Promise.race([work, deadline]);
  } catch (error) {
    if (error && error.deadline) {
      stop_archives(`the log.saved_files insert for ${file_name} hit its client deadline (${deadline_ms} ms)`);
      if (sco) {
        try { sco.done(true); } catch (_) { /* already gone */ } // kill: the pending query fails, the session ends
        sco = null;
      }
      throw error;
    }
    if (TIMEOUT_CODES.has(error && error.code)) stop_archives(timeout_text(error, file_name)); // BEGIN or COMMIT
    if (timeout && error !== timeout) {
      throw Object.assign(new Error(`${timeout.message}; the rollback then failed: ${error && error.message}`), { code: timeout.code });
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
};

module.exports = gzip_n_save;
module.exports.ARCHIVE_LOCK_TIMEOUT = ARCHIVE_LOCK_TIMEOUT;
module.exports.ARCHIVE_STATEMENT_TIMEOUT = ARCHIVE_STATEMENT_TIMEOUT;
// tests only: short limits
Object.defineProperty(module.exports, "ARCHIVE_DEADLINE_MS", { enumerable: true, get: () => ARCHIVE_DEADLINE_MS, set: (ms) => { ARCHIVE_DEADLINE_MS = ms; } });
Object.defineProperty(module.exports, "ARCHIVE_CONNECT_TIMEOUT_MS", { enumerable: true, get: () => ARCHIVE_CONNECT_TIMEOUT_MS, set: (ms) => { ARCHIVE_CONNECT_TIMEOUT_MS = ms; } });
