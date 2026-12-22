#!/usr/bin/env node
"use strict";
// Create the limited login `insight_writer` (PLAN-CT-INSIGHTS.md §10, §12)
// with exactly its expected privileges, or change its password.
//
// Run from the server's hhm_rpp_ge clone as the insight schema owner, by
// pg_manage_v2's db/roles/apply-insight-writer.sh (runbook 4.2.1, C.2 67),
// which keeps the password root-only in /root/insight_writer_pw and passes it
// through the environment, never as an argument:
//   docker compose run --rm -e PGUSER=postgres -e PGPASSWORD -e INSIGHT_WRITER_PW \
//     app_tools node maintenance/create_insight_writer.js [--rotate] [--apply]
//   (no flag)          create, dry run (BEGIN ... ROLLBACK)
//   --apply            create, commit, then log in as the role
//   --rotate           new password for the existing role, dry run
//   --rotate --apply   ... commit, then log in as the role
// Both ask for the database name, and --apply for APPLY, on stdin. Exit 0 and
// the last line `PROVEN: logged in as insight_writer with INSIGHT_WRITER_PW`
// mean committed and the login works; only then are the apps' .env files
// written (by apply-insight-writer.sh, never by this script).
//
// What the role gets, in the same transaction as CREATE ROLE
// (maintenance/lib/writer_privileges.js): the GRANTs of every migration
// already applied here (so a server seeded with schema_migrations rows but
// no privileges gets them too: runbook C.2 item 66), SELECT on every source
// table the insight stages read that exists here, USAGE on their schemas,
// CONNECT. Migrations applied later grant their own (migrations/run.js);
// maintenance/insight_writer_grants.js verify / apply checks and repairs the
// set at any time. Nothing else: no superuser/createdb/createrole/
// replication/bypassrls, and the script refuses to commit if the role would
// hold any write/DDL privilege outside insight (including via PUBLIC) or
// could execute any SECURITY DEFINER function outside pg_catalog. --rotate
// changes the password only.
//
// Secret handling: INSIGHT_WRITER_PW (one line of [A-Za-z0-9._~+/=-], at
// least 32 characters) is sent to the server only as a SCRAM-SHA-256
// verifier (never plaintext), in a session with
// pg_stat_statements.track_utility off (so the statement text, verifier
// included, is not recorded there). It is never printed and never written to
// a file; it must not be kept in .env.

const fs = require("fs");
const path = require("path");
const readline = require("readline");

const REPO = path.resolve(__dirname, "..");
const ENV_PATH = path.join(REPO, ".env");
const SUPPLIED = process.env.INSIGHT_WRITER_PW; // read before dotenv, then dropped from the environment
delete process.env.INSIGHT_WRITER_PW;
require("dotenv").config({ path: ENV_PATH });
const pgp = require("pg-promise")({ noWarnings: true });

const { scramVerifier } = require("./lib/scram");
const { pgTarget, pgLogin } = require("../utils/db/pg-env");
const { loadMigrations, checkApplied } = require("../migrations/lib/files");
const W = require("./lib/writer_privileges");

const ROLE = W.ROLE;
const ADVISORY_KEY = "insight_schema_migrations"; // = migrations/run.js
const out = (...s) => console.log(...s);
const hr = () => out("-".repeat(72));
const fail = W.fail;

// The admin session: statement statistics off (superuser only: anyone else is
// refused at connect, before any statement).
function connect(user, password, { admin = true } = {}) {
  const opts = ["-c lock_timeout=5000", "-c statement_timeout=60000"];
  if (admin) opts.push(W.TRACK_UTILITY_OPTION);
  return pgp({ ...pgTarget(), user, password, max: 1, application_name: "create_insight_writer", options: opts.join(" ") });
}

// The role's fixed attributes. $1 = the SCRAM verifier (shown masked).
const ROLE_STATEMENTS = [
  [`CREATE ROLE ${ROLE} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT CONNECTION LIMIT 5 PASSWORD $1`, "verifier"],
  [`ALTER ROLE ${ROLE} SET statement_timeout = '5min'`],
  [`ALTER ROLE ${ROLE} SET lock_timeout = '5s'`],
  [`ALTER ROLE ${ROLE} SET idle_in_transaction_session_timeout = '5min'`],
];
const ROTATE_STATEMENT = `ALTER ROLE ${ROLE} PASSWORD $1`;
const shown = (q) => q.replace("$1", "'SCRAM-SHA-256$4096:<verifier of INSIGHT_WRITER_PW>'");
const PROVEN = `PROVEN: logged in as ${ROLE} with INSIGHT_WRITER_PW`;

function parseArgs(argv) {
  const known = ["--apply", "--rotate"];
  const extra = argv.filter((a) => !known.includes(a));
  if (extra.length) throw fail(`unknown argument(s): ${extra.join(" ")} (usage: create_insight_writer.js [--rotate] [--apply])`);
  return { apply: argv.includes("--apply"), rotate: argv.includes("--rotate") };
}

// The password comes from the environment only: one line, .env-safe, long enough.
function checkSupplied(pw, envText) {
  if (/^\s*(?:export\s+)?INSIGHT_WRITER_PW\s*=/m.test(envText)) throw fail(".env has an INSIGHT_WRITER_PW line: remove it (the password is passed with -e from /root/insight_writer_pw, never kept in .env)");
  if (pw === undefined || pw === "") throw fail("INSIGHT_WRITER_PW is not set: pass it with -e from /root/insight_writer_pw (pg_manage_v2 db/roles/apply-insight-writer.sh)");
  if (!/^[A-Za-z0-9._~+/=-]+$/.test(pw)) throw fail("INSIGHT_WRITER_PW must be one line of [A-Za-z0-9._~+/=-]");
  if (pw.length < 32) throw fail(`INSIGHT_WRITER_PW is ${pw.length} characters: at least 32 required`);
  return pw;
}

// CREATE ROLE plus exactly the expected privileges, inside the caller's
// transaction. Returns the first source table present (for the login proof).
async function createWithPrivileges(c, verifier, migs) {
  for (const [q, v] of ROLE_STATEMENTS) {
    await c.none(q, v ? [verifier] : undefined);
    out(`  ok  ${shown(q)}`);
  }
  // Exactly the expected privileges, from the applied migrations and the sources.
  const ev = await W.evaluate(c, { migs, checkApplied });
  W.report(ev).forEach((l) => out(`  ${l}`));
  if (W.refuseBeforePlan(ev)) throw fail("OUTSIDE / ABSENT / SECURITY DEFINER items above: not committing");
  await W.applyStatements(c, W.planStatements(ev.diff), out);
  const after = await W.evaluate(c, { migs, checkApplied });
  const v = W.verdict(after);
  if (!v.ok) {
    W.report(after).forEach((l) => out(`  after: ${l}`));
    throw fail(`${ROLE} would not hold exactly the expected privileges (${v.gaps} gap(s)): not committing`);
  }
  if (after.effectiveReads.length) out(`  info read-only access outside the sources (PUBLIC): ${after.effectiveReads.map((r) => r.obj).join(", ")}`);
  out("  ok  no executable SECURITY DEFINER functions outside pg_catalog");
  out(`  ok  privilege check: exactly ${after.expected.size} expected privileges (applied migrations 001..${String(after.applied).padStart(3, "0")}, ${after.presentSources.size} source tables, CONNECT); no write/DDL privilege anywhere outside insight`);
  return [...after.presentSources][0] || null;
}

async function main() {
  const { apply, rotate } = parseArgs(process.argv.slice(2));
  const password = checkSupplied(SUPPLIED, fs.existsSync(ENV_PATH) ? fs.readFileSync(ENV_PATH, "utf8") : "");

  const migs = loadMigrations();
  const login = pgLogin();
  const db = connect(login.user, login.password);
  try {
    const t = await db.one(`SELECT current_database() AS db, current_user AS usr, inet_server_addr()::text AS addr,
                                   r.rolcreaterole, EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1) AS role_exists
                            FROM pg_roles r WHERE r.rolname = current_user`, [ROLE]);
    hr();
    out(`target : database=${t.db} host=${pgTarget().host} (${t.addr}) user=${t.usr}`);
    out(`action : ${rotate ? `new password for role ${ROLE}` : `create role ${ROLE}`} — ${apply ? "APPLY (will COMMIT, then log in as the role)" : "DRY RUN (BEGIN ... ROLLBACK)"}`);
    await W.assertTrackUtilityOff(db);
    out("stats  : pg_stat_statements.track_utility=off (CREATE / ALTER ROLE and GRANT statements are not recorded)");
    if (rotate && !t.role_exists) throw fail(`role ${ROLE} does not exist: nothing to rotate (create it first: no --rotate)`);
    if (!rotate && t.role_exists) throw fail(`role ${ROLE} already exists (new password: --rotate; privileges: maintenance/insight_writer_grants.js)`);
    if (!t.rolcreaterole) throw fail(`${t.usr} lacks CREATEROLE`);

    const rl = readline.createInterface({ input: process.stdin, terminal: false });
    const it = rl[Symbol.asyncIterator]();
    const ask = async (q) => {
      process.stdout.write(q);
      const { value, done } = await it.next();
      if (done) throw fail("no input: aborted");
      if (!process.stdin.isTTY) out(value);
      return value.trim();
    };
    try {
      if ((await ask("Type the database name to continue: ")) !== t.db) throw fail("database name mismatch: aborted");
      const what = rotate ? `This changes ${ROLE}'s password (apps keep the old one until their .env is rewritten and they are released).` : "This creates a login.";
      if (apply && (await ask(`${what} Type APPLY to continue: `)) !== "APPLY") throw fail("not confirmed: aborted");
    } finally {
      rl.close();
    }

    const verifier = scramVerifier(password);
    let readable = null;
    await db.task(async (c) => {
      await c.none("BEGIN");
      try {
        await c.one("SELECT pg_advisory_xact_lock(hashtext($1)::bigint) AS l", [ADVISORY_KEY]);
        await W.assertTrackUtilityOff(c);
        hr();
        if (rotate) {
          await c.none(ROTATE_STATEMENT, [verifier]);
          out(`  ok  ${shown(ROTATE_STATEMENT)}`);
          const sources = await W.presentSourceTables(c);
          readable = sources[0] || null;
        } else {
          readable = await createWithPrivileges(c, verifier, migs);
        }
        await c.none(apply ? "COMMIT" : "ROLLBACK");
        out(apply ? "  COMMIT" : "  ROLLBACK (dry run): nothing persisted");
      } catch (e) {
        await c.none("ROLLBACK").catch(() => {});
        throw e;
      }
    });
    if (!apply) {
      hr();
      out(`DRY RUN OK. Re-run with ${rotate ? "--rotate --apply" : "--apply"} to commit.`);
      return;
    }

    // Prove the credential works, as the role itself (no admin options).
    const w = connect(ROLE, password, { admin: false });
    try {
      const r = await w.one(`SELECT current_user AS usr, current_setting('statement_timeout') AS st`);
      let can = "no source table here";
      if (readable) can = `${readable}: ${(await w.one(`SELECT count(*)::int AS n FROM (SELECT 1 FROM ${readable} LIMIT 1) x`)).n === 1 ? "yes" : "no rows"}`;
      out(`  ok  logged in as ${r.usr}; read ${can}; statement_timeout=${r.st}`);
    } catch (e) {
      throw fail(`COMMITTED, but logging in as ${ROLE} with INSIGHT_WRITER_PW failed (${e.message}): do not write any .env until this is understood`);
    } finally {
      await w.$pool.end();
    }
    hr();
    out(rotate ? `APPLIED. ${ROLE}'s password changed (password not shown). Next: write INSIGHT_PG_PW into both RPP clones' .env, then release both.`
               : `APPLIED. ${ROLE} created (password not shown). Next: write INSIGHT_PG_USER / INSIGHT_PG_PW into both RPP clones' .env; migrations/run.js status, then up for any pending versions (each grants its own); then maintenance/insight_writer_grants.js verify.`);
    out(PROVEN);
  } finally {
    await db.$pool.end();
  }
}

if (require.main === module) {
  main()
    .catch((e) => {
      hr();
      console.error(e.safeguard ? `ABORTED: ${e.message}` : `ERROR: ${e.message}`);
      process.exitCode = 1;
    });
}

module.exports = { ROLE_STATEMENTS, ROTATE_STATEMENT, PROVEN, shown, connect, parseArgs, checkSupplied };
