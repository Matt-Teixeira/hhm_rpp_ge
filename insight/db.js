"use strict";
// Database access for the insight pipeline. NOT utils/db/pg-pool (gitignored,
// and it connects as the admin role).
//
//   connect("writer")   -> insight_writer (INSIGHT_PG_USER / INSIGHT_PG_PW).
//                          Refuses to fall back to any other login: writes are
//                          only ever made as the limited role (§10).
//   connect("readonly") -> INSIGHT_PG_USER if set, else the .env login
//                          (PGUSER), with default_transaction_read_only=on.
//                          For dry runs and reports.
// Host, database and TLS come from utils/db/pg-env.js (PGHOST family,
// PG_SSLMODE / PG_SSL_PATH, fail-closed CA verification), as the ingest pool.
const path = require("path");

const REPO = path.resolve(__dirname, "..");
require("dotenv").config({ path: path.join(REPO, ".env") });
const pgp = require("pg-promise")({ noWarnings: true });
const { pgTarget, pgLogin } = require("../utils/db/pg-env");

// connectTimeoutMs: deadline for opening a connection (TCP, TLS, auth);
// queryTimeoutMs: client-side backstop if the server never answers a query
// (statement_timeout is enforced by the server, so it can't fire then).
// Both off unless given: the ge_ct stage sets them, so it can't keep the
// ge_ct process waiting on an unresponsive server (review PHASE5-STAGE F2).
function connect(mode, { statementTimeoutMs = 300000, applicationName = "insight", connectTimeoutMs = 0, queryTimeoutMs = 0 } = {}) {
  if (!["writer", "readonly"].includes(mode)) throw new Error(`connect: unknown mode ${mode}`);
  let user, password;
  if (mode === "writer") {
    if (!process.env.INSIGHT_PG_USER || !process.env.INSIGHT_PG_PW) {
      throw new Error("INSIGHT_PG_USER / INSIGHT_PG_PW not set: writes require the insight_writer login (maintenance/create_insight_writer.js)");
    }
    user = process.env.INSIGHT_PG_USER;
    password = process.env.INSIGHT_PG_PW;
  } else {
    const login = pgLogin();
    user = process.env.INSIGHT_PG_USER || login.user;
    password = process.env.INSIGHT_PG_USER ? process.env.INSIGHT_PG_PW : login.password;
  }
  const opts = [`-c statement_timeout=${statementTimeoutMs}`, "-c lock_timeout=5000", "-c idle_in_transaction_session_timeout=300000"];
  if (mode === "readonly") opts.push("-c default_transaction_read_only=on");
  return pgp({
    ...pgTarget(),
    user,
    password,
    max: 2,
    application_name: `${applicationName}_${mode}`,
    options: opts.join(" "),
    ...(connectTimeoutMs > 0 ? { connectionTimeoutMillis: connectTimeoutMs } : {}),
    ...(queryTimeoutMs > 0 ? { query_timeout: queryTimeoutMs } : {}),
  });
}

module.exports = { connect, pgp };
