#!/usr/bin/env node
"use strict";
// Create the limited login `insight_writer` (PLAN-CT-INSIGHTS.md §10, §12)
// with exactly its expected privileges.
//
// Run from the server's hhm_rpp_ge clone as the insight schema owner, through
// pg_manage_v2 runbook 4.2.1's insight_admin helper:
//   insight_admin maintenance/create_insight_writer.js            # dry run (BEGIN ... ROLLBACK)
//   insight_admin maintenance/create_insight_writer.js --apply    # commit, then write .env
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
// could execute any SECURITY DEFINER function outside pg_catalog.
//
// Secret handling: the password is generated here, sent to the server only
// as a SCRAM-SHA-256 verifier (never plaintext), in a session with
// pg_stat_statements.track_utility off (so the statement text, verifier
// included, is not recorded there), and written only to this checkout's
// .env as INSIGHT_PG_USER / INSIGHT_PG_PW. It is never printed.
// .env: the template's empty INSIGHT_PG_USER= / INSIGHT_PG_PW= lines are
// filled in place (a key that is absent is appended); the script refuses,
// before touching the database, if either key already holds a value or
// appears twice.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const readline = require("readline");

const REPO = path.resolve(__dirname, "..");
const ENV_PATH = path.join(REPO, ".env");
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
const shown = (q) => q.replace("$1", "'SCRAM-SHA-256$4096:<generated verifier>'");

// The .env text with the login written in. A line `KEY=` is empty when
// nothing but blanks, a `# comment` or "" / '' follows the `=`.
const LOGIN_KEYS = ["INSIGHT_PG_USER", "INSIGHT_PG_PW"];
function envWithLogin(text, password, now) {
  const lines = text.split("\n");
  const at = {};
  lines.forEach((l, i) => {
    const m = /^\s*(?:export\s+)?(INSIGHT_PG_(?:USER|PW))\s*=(.*)$/.exec(l);
    if (!m) return;
    if (m[1] in at) throw fail(`.env has ${m[1]} twice: refusing (clean it up by hand first)`);
    if (!/^\s*(?:(?:""|'')\s*)?(?:#.*)?$/.test(m[2])) throw fail(`.env already has a value for ${m[1]}: refusing (role already set up?)`);
    at[m[1]] = i;
  });
  const value = { INSIGHT_PG_USER: `INSIGHT_PG_USER="${ROLE}"`, INSIGHT_PG_PW: `INSIGHT_PG_PW="${password}"` };
  const stamp = `# insight pipeline login (written ${now.toISOString()} by maintenance/create_insight_writer.js)`;
  const absent = LOGIN_KEYS.filter((k) => !(k in at));
  for (const k of LOGIN_KEYS) if (k in at) lines[at[k]] = value[k];
  const filled = LOGIN_KEYS.filter((k) => k in at);
  if (filled.length) lines.splice(Math.min(...filled.map((k) => at[k])), 0, stamp);
  let out = lines.join("\n");
  if (absent.length) {
    if (out.length && !out.endsWith("\n")) out += "\n";
    out += `${out.length ? "\n" : ""}${filled.length ? "" : stamp + "\n"}${absent.map((k) => value[k]).join("\n")}\n`;
  }
  const how = !absent.length ? "filled in place" : !filled.length ? "appended" : `${filled.join(", ")} filled in place, ${absent.join(", ")} appended`;
  return { text: out, how };
}

async function main() {
  const apply = process.argv.includes("--apply");
  const extra = process.argv.slice(2).filter((a) => a !== "--apply");
  if (extra.length) throw fail(`unknown argument(s): ${extra.join(" ")}`);

  const readEnv = () => (fs.existsSync(ENV_PATH) ? fs.readFileSync(ENV_PATH, "utf8") : "");
  envWithLogin(readEnv(), "-", new Date()); // refuses now, before any database work, if a value is already there

  const migs = loadMigrations();
  const login = pgLogin();
  const db = connect(login.user, login.password);
  try {
    const t = await db.one(`SELECT current_database() AS db, current_user AS usr, inet_server_addr()::text AS addr,
                                   r.rolcreaterole, EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1) AS role_exists
                            FROM pg_roles r WHERE r.rolname = current_user`, [ROLE]);
    hr();
    out(`target : database=${t.db} host=${pgTarget().host} (${t.addr}) user=${t.usr}`);
    out(`action : create role ${ROLE} — ${apply ? "APPLY (will COMMIT, then write .env)" : "DRY RUN (BEGIN ... ROLLBACK)"}`);
    await W.assertTrackUtilityOff(db);
    out("stats  : pg_stat_statements.track_utility=off (CREATE ROLE / GRANT statements are not recorded)");
    if (t.role_exists) throw fail(`role ${ROLE} already exists (check or repair its privileges with maintenance/insight_writer_grants.js)`);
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
      if (apply && (await ask("This creates a login. Type APPLY to continue: ")) !== "APPLY") throw fail("not confirmed: aborted");
    } finally {
      rl.close();
    }

    const password = crypto.randomBytes(30).toString("base64url"); // 40 chars, URL/.env safe
    const verifier = scramVerifier(password);
    let readable = null;
    await db.task(async (c) => {
      await c.none("BEGIN");
      try {
        await c.one("SELECT pg_advisory_xact_lock(hashtext($1)::bigint) AS l", [ADVISORY_KEY]);
        await W.assertTrackUtilityOff(c);
        hr();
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
        readable = [...after.presentSources][0] || null;
        await c.none(apply ? "COMMIT" : "ROLLBACK");
        out(apply ? "  COMMIT" : "  ROLLBACK (dry run): nothing persisted");
      } catch (e) {
        await c.none("ROLLBACK").catch(() => {});
        throw e;
      }
    });
    if (!apply) {
      hr();
      out("DRY RUN OK. Re-run with --apply to create the login and write .env.");
      return;
    }

    // Prove the credential works, as the new role itself (no admin options).
    const w = connect(ROLE, password, { admin: false });
    try {
      const r = await w.one(`SELECT current_user AS usr, current_setting('statement_timeout') AS st`);
      let can = "no source table here";
      if (readable) can = `${readable}: ${(await w.one(`SELECT count(*)::int AS n FROM (SELECT 1 FROM ${readable} LIMIT 1) x`)).n === 1 ? "yes" : "no rows"}`;
      out(`  ok  logged in as ${r.usr}; read ${can}; statement_timeout=${r.st}`);
    } finally {
      await w.$pool.end();
    }
    // Read again: the check above ran before the transaction. Same file, same inode, same mode.
    const env = envWithLogin(readEnv(), password, new Date());
    fs.writeFileSync(ENV_PATH, env.text);
    hr();
    out(`APPLIED. INSIGHT_PG_USER / INSIGHT_PG_PW ${env.how} in ${ENV_PATH} (password not shown).`);
    out("Next: migrations/run.js status, then up for any pending versions (each grants its own); then maintenance/insight_writer_grants.js verify.");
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

module.exports = { ROLE_STATEMENTS, shown, connect, envWithLogin };
