// utils/db/pg-env.js
// The connection target every DB client in this repo shares: the ingest pool
// (utils/db/pg-pool.js) and the insight pipeline, migration runner and
// maintenance tools, which open their own connections with their own login
// and session options.
//
// Docker paradigm (2026-08-26): the PGHOST family only. The pre-docker
// PG_HOST / PG_PORT / PG_DB names are a fallback for an old .env, as the
// ingest pool always had them.
"use strict";

const fs = require("fs");
const path = require("path");

function buildSsl() {
  const mode = (process.env.PG_SSLMODE || "disable").toLowerCase();

  if (mode === "disable") return false; // local Docker

  if (mode === "require") {
    // Encrypted, no CA verification (easy path if system trust is fine)
    return { rejectUnauthorized: false };
  }

  // verify-ca / verify-full — FAIL CLOSED: a verify mode without a readable CA
  // is a configuration error, never a silent downgrade to an unverified
  // connection (that would turn a typo into an unauthenticated TLS session).
  if (mode === "verify-ca" || mode === "verify-full") {
    const caPath = process.env.PG_SSL_PATH;
    if (!caPath) {
      throw new Error(`[pg] PG_SSLMODE=${mode} requires PG_SSL_PATH to be set`);
    }
    const resolved = path.isAbsolute(caPath) ? caPath : path.resolve(process.cwd(), caPath);
    // readFileSync throws if the path is missing/unreadable — exactly what we want.
    return { ca: fs.readFileSync(resolved, "utf8"), rejectUnauthorized: true };
  }

  throw new Error(`[pg] unknown PG_SSLMODE '${mode}' (use disable | require | verify-ca | verify-full)`);
}

// Where to connect, without a login: host, port, database and TLS.
function pgTarget() {
  return {
    host: process.env.PGHOST || process.env.PG_HOST,
    port: Number(process.env.PGPORT || process.env.PG_PORT || 5432),
    database: process.env.PGDATABASE || process.env.PG_DB,
    ssl: buildSsl(),
  };
}

// The .env login (the app role; an operator overrides it per run, e.g.
// `docker compose run --rm -e PGUSER=<admin> -e PGPASSWORD app_tools ...`).
function pgLogin() {
  return {
    user: process.env.PGUSER || process.env.PG_USER,
    password: process.env.PGPASSWORD || process.env.PG_PW,
  };
}

module.exports = { buildSsl, pgTarget, pgLogin };
