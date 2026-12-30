#!/usr/bin/env node
"use strict";
// insight_writer's privileges, re-granted and verified (pg_manage_v2 runbook
// C.2 item 66). Expected = the GRANTs of every applied migration + SELECT on
// the source tables + CONNECT (maintenance/lib/writer_privileges.js).
//
// Run from the clone as the insight schema owner (runbook 4.2.1 insight_admin):
//   insight_admin maintenance/insight_writer_grants.js verify          # read-only
//   insight_admin maintenance/insight_writer_grants.js apply           # dry run (BEGIN ... ROLLBACK)
//   insight_admin maintenance/insight_writer_grants.js apply --apply   # commit
//
// verify: read-only session; prints every gap; exit 0 = exactly the expected
//   privileges and nothing unsafe, 1 = gaps, 2 = could not check.
// apply: GRANTs what is missing and REVOKEs what is extra inside the managed
//   scope (insight.*, the source tables, schemas insight/log/public, this
//   database), in one transaction, then re-checks and commits only if the
//   result is exact. Refuses (changes nothing) on a privilege outside that
//   scope, an absent object an applied migration grants on, or an unsafe
//   effective privilege. Idempotent: a second run has nothing to do. Holds the
//   runner's advisory lock, so it can't interleave with migrations/run.js.
//   Its session has pg_stat_statements.track_utility off (superuser only;
//   anyone else is refused at connect), so no GRANT/REVOKE text is recorded.
// The role itself is created by maintenance/create_insight_writer.js.

const path = require("path");
const readline = require("readline");

const REPO = path.resolve(__dirname, "..");
require("dotenv").config({ path: path.join(REPO, ".env") });
const pgp = require("pg-promise")({ noWarnings: true });
const { pgTarget, pgLogin } = require("../utils/db/pg-env");
const { loadMigrations, checkApplied } = require("../migrations/lib/files");
const W = require("./lib/writer_privileges");

const ADVISORY_KEY = "insight_schema_migrations"; // = migrations/run.js
const out = (...s) => console.log(...s);
const hr = () => out("-".repeat(72));

function parseArgs(argv) {
  const cmd = argv[0];
  const rest = argv.slice(1);
  if (!["verify", "apply"].includes(cmd)) throw W.fail("usage: insight_writer_grants.js verify | apply [--apply]");
  const apply = rest.includes("--apply");
  const extra = rest.filter((a) => a !== "--apply");
  if (extra.length) throw W.fail(`unknown argument(s): ${extra.join(" ")}`);
  if (apply && cmd !== "apply") throw W.fail("--apply only goes with apply");
  return { cmd, apply };
}

function connect(cmd) {
  const opts = ["-c lock_timeout=5000", "-c statement_timeout=60000", "-c idle_in_transaction_session_timeout=300000"];
  if (cmd === "verify") opts.push("-c default_transaction_read_only=on");
  else opts.push(W.TRACK_UTILITY_OPTION);
  return pgp({ ...pgTarget(), ...pgLogin(), max: 1, application_name: `insight_writer_grants_${cmd}`, options: opts.join(" ") });
}

// One reader for all the prompts (as migrations/run.js): piped answers arrive
// together, and a reader per question would drop those after the first.
function makePrompter() {
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  const it = rl[Symbol.asyncIterator]();
  return {
    async ask(q) {
      process.stdout.write(q);
      const { value, done } = await it.next();
      if (done) throw W.fail("no input: aborted");
      if (!process.stdin.isTTY) out(value);
      return value.trim();
    },
    close: () => rl.close(),
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const migs = loadMigrations();
  const db = connect(args.cmd);
  try {
    const t = await db.one("SELECT current_database() AS db, current_user AS usr, inet_server_addr()::text AS addr");
    hr();
    out(`target : database=${t.db} host=${pgTarget().host} (${t.addr}) user=${t.usr}`);
    out(`role   : ${W.ROLE}`);
    out(`action : ${args.cmd === "verify" ? "VERIFY (read-only)" : args.apply ? "APPLY (will COMMIT)" : "DRY RUN (BEGIN ... ROLLBACK)"}`);

    if (args.cmd === "verify") {
      const ev = await db.tx({ mode: new pgp.txMode.TransactionMode({ readOnly: true }) }, (c) => W.evaluate(c, { migs, checkApplied }));
      hr();
      W.report(ev).forEach((l) => out(l));
      const v = W.verdict(ev);
      hr();
      out(v.ok ? "RESULT: OK (exactly the expected privileges; nothing unsafe)" : `RESULT: GAPS (${v.gaps})`);
      process.exitCode = v.ok ? 0 : 1;
      return;
    }

    await W.assertTrackUtilityOff(db);
    out("stats  : pg_stat_statements.track_utility=off (GRANT/REVOKE statements are not recorded)");
    const prompter = makePrompter();
    try {
      if ((await prompter.ask("Type the database name to continue: ")) !== t.db) throw W.fail("database name mismatch: aborted");
      if (args.apply && (await prompter.ask("This changes insight_writer's privileges. Type APPLY to continue: ")) !== "APPLY") throw W.fail("not confirmed: aborted");
    } finally {
      prompter.close();
    }

    await db.task(async (c) => {
      await c.none("BEGIN");
      try {
        await c.one("SELECT pg_advisory_xact_lock(hashtext($1)::bigint) AS l", [ADVISORY_KEY]);
        const ev = await W.evaluate(c, { migs, checkApplied });
        hr();
        W.report(ev).forEach((l) => out(l));
        if (!ev.roleExists) throw W.fail(`role ${W.ROLE} does not exist: create it with maintenance/create_insight_writer.js (it applies these grants)`);
        const d = ev.diff;
        // Refuse only what the plan can't fix. Effective writes (UNSAFE) are
        // re-checked after the plan: an in-scope extra (e.g. DELETE on a source
        // table) is revoked by it; one granted via PUBLIC is not, and fails the
        // re-check, so nothing is committed.
        if (W.refuseBeforePlan(ev)) {
          throw W.fail("OUTSIDE / ABSENT / SECURITY DEFINER items above are not managed here: resolve them by hand first; nothing changed");
        }
        const plan = W.planStatements(d);
        hr();
        if (!plan.length) out("nothing to do: the privileges are already exactly the expected set");
        await W.applyStatements(c, plan, out);
        const after = await W.evaluate(c, { migs, checkApplied });
        const v = W.verdict(after);
        if (!v.ok) {
          W.report(after).forEach((l) => out(`  after: ${l}`));
          throw W.fail(`still ${v.gaps} gap(s) after the plan: not committing`);
        }
        out(`  ok  re-checked inside the transaction: exactly ${after.expected.size} expected privileges, nothing unsafe`);
        await c.none(args.apply ? "COMMIT" : "ROLLBACK");
        out(args.apply ? "  COMMIT" : "  ROLLBACK (dry run): nothing persisted");
      } catch (e) {
        await c.none("ROLLBACK").catch(() => {});
        throw e;
      }
    });
    hr();
    out(args.apply ? "APPLIED. Check with: maintenance/insight_writer_grants.js verify" : "DRY RUN OK. Re-run with --apply to commit.");
  } finally {
    await db.$pool.end();
  }
}

if (require.main === module) {
  main().catch((e) => {
    hr();
    console.error(e.safeguard ? `ABORTED: ${e.message}` : `ERROR: ${e.message}`);
    process.exitCode = 2;
  });
}

module.exports = { parseArgs, connect };
