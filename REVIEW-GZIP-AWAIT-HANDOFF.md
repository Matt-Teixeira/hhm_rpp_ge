# Review handoff: the `gzip_n_save` insert, awaited (`tooling/gzip_file.js`)

Everything is **uncommitted** in `~/hep3/hhm_rpp_ge` on `dev` (HEAD 1a659ef,
which is what prod runs). The change is to the ingest shared by GE CT, CV
and MRI: `gzip_n_save` runs once per system file in every
`node index.js GE_CT|GE_CV|GE_MRI` run (cron at :18 and :48 UTC). Nothing
is deployed, and it won't be pushed before 2026-11-26 (another change is
being watched until then). Please write your findings to
`REVIEW-GZIP-AWAIT-CODEX.md` next to this file.

```
cd ~/hep3/hhm_rpp_ge
git status --short                      # 1 changed file, 1 new test, the plan
git diff tooling/gzip_file.js           # the fix
cat test/gzip_file.test.js              # the new DB-free test
cat jobs/CT/index.js jobs/CV/index.js jobs/MRI/index.js   # the three callers (unchanged)
node test/gzip_file.test.js             # no DB
```

**Out of scope; don't edit:** `PLAN-MRI-INSIGHTS.md`. The evidence is
§13.1, the design §13.2, the agreed answers §13.3, the exit criteria §13.4,
and the build §13.6. Comment on any of it in your findings.

## The change

- **`insert_buffer`** now awaits `db.none("INSERT INTO log.saved_files
  ...")`, with no `try/catch` of its own.
  - Before, it neither awaited nor returned the promise. Its `try/catch`
    caught nothing, and a failed insert was an unhandled rejection.
  - Prod runs Node 16.20.2. There, an unhandled rejection ends the process
    by default, and `index.js` and the pg-promise pool install no handler.
    So the ingest process would die mid-loop: later systems skipped, no
    insight stage, **no run log written**.
  - Now the error reaches `gzip_n_save`'s existing `catch`, which logs an
    ERROR event `gzip_n_save` with `{ job_id, file_path }` and returns, and
    the caller's loop goes on.
- **`compress_file`** now returns the gzip promise, with no `try/catch`.
  Before, it caught a gzip error and returned `undefined`, and the insert
  then went ahead without a buffer. Now the error reaches the same
  `catch`, and nothing is inserted.
- Unchanged: `gzip_n_save` itself (the "File Not Present" WARN, its
  `catch`), the INSERT statement and parameters, the callers, and the
  pool.
- **Expected effect** (§13.2 item 4): per run, `GE_CT` writes about 91
  files (about 14 MB), `GE_MRI` 6 (up to 5 MB each) and `GE_CV` 2. Awaited,
  CT's inserts run one after another inside the loop instead of in the
  background, so the logged run time should grow by a few seconds. The
  process already waited for the pending inserts before it could exit.

## The test (`test/gzip_file.test.js`, DB-free)

The pool and the logger are stubbed through `Module._load` (the real pool
reads the SSL cert that `.env` names). Four tests:
1. The insert is awaited: `gzip_n_save` returns after the row is written,
   with the same INSERT text and parameters, and a buffer that gunzips to
   the file.
2. A failed insert is one ERROR event of `gzip_n_save` and no unhandled
   rejection; `gzip_n_save` resolves.
3. A gzip failure is one ERROR event, and nothing is inserted.
4. A missing file gives the usual WARN, and nothing is inserted (as
   before).

On the old `gzip_file.js` (a scratch copy), tests 1–3 fail and test 4
passes. Every suite: 353 / 353 in 26 files.

## Where to look hardest

1. Can the change alter a run in any way other than §13.2 item 4? Think of
   the order of a system's steps, the Redis offsets (are they set before
   `gzip_n_save`?), the pool (default size, concurrent use with the
   insight stage, which has its own pool), and the run time against the
   30-minute cadence.
2. Is every new error path caught? Can anything still reject unhandled, or
   now throw where it didn't before? Consider `gzip_n_save`'s `catch`
   itself (`addLogEvent` throwing), and each caller's own `try/catch`.
3. A slow insert now holds the loop. Is there any bound, such as a
   statement timeout on the ingest pool? Without one, could a hung insert
   keep a run going into the next slot? Was that already possible with the
   other, awaited, ingest inserts?
4. Anything that relied on the old behaviour: rows inserted without a
   buffer, or another reader of `log.saved_files`. Another application
   writes to the same table too; it isn't changed.

## Ground rules (this machine is also the production server)

- **Don't run anything that connects to a database or Redis:** `node
  index.js`, `npm run ge_*`, `insight/*cli.js`, `insight/cv/cli.js`,
  `insight/mri/cli.js` (any command), or `migrations/run.js`.
- DB-free commands are fine: the test files and `node --check`.
- Don't open or print `.env`. Don't modify files other than your findings
  file; report only.
- Don't touch `/home/prod/hhm_rpp_ge`.

## Round 2 (2026-11-23): the fixes for P2 and P3

Your round-1 findings are in `REVIEW-GZIP-AWAIT-CODEX.md`. Both are fixed
(plan §13.7; the user chose the bounded insert with a skip for P2).
**Append** your round-2 findings to `REVIEW-GZIP-AWAIT-CODEX.md` under a
heading `# Round 2`, and leave round 1 as it is.

```
cd ~/hep3/hhm_rpp_ge
git diff tooling/gzip_file.js      # against HEAD: round 1 + these fixes
cat test/gzip_file.test.js         # now 7 tests
node test/gzip_file.test.js
```

- **P2:**
  - `insert_buffer` runs the insert in its own `db.tx`, starting with
    `SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '30s'`
    (one multi-statement query, no parameters). Only that transaction
    gets the limits.
  - A rejection with SQLSTATE `55P03` or `57014` sets the module-level
    `archive_stopped`, then rethrows to `gzip_n_save`'s catch (an ERROR).
  - While `archive_stopped` is set, `gzip_n_save` throws "not archived:
    ..." before reading the file. That is one ERROR per later file and
    no database call. A missing file is still the usual WARN.
  - The flag lasts for the process, which is one cron run.
  - Other insert errors don't set it.
- **P3:** the `addLogEvent` call in `gzip_n_save`'s catch is in its own
  `try/catch`, so `gzip_n_save` always resolves. The root `index.js`
  error path is not changed (§13.7 says why).

**Where to look hardest:**
1. Is the transaction correct? Do the limits stay scoped to it on the
   pooled connection, after COMMIT and after ROLLBACK? Does the
   multi-statement `SET LOCAL` behave as intended with pg-promise's `none`
   inside `tx`? Is a statement-timeout cancel during the INSERT surfaced
   as 57014, and a lock wait as 55P03, through pg-promise's `tx`
   rejection, with `error.code` intact?
2. Are the limits sensible: 5 s for the lock, 30 s for the statement,
   against the largest files (MRI up to 5 MB; another application writes
   files of up to 15 MB to the same table, not through this code)? Is the
   skip-after-a-timeout policy sound, and is anything missed: a timeout
   in BEGIN or COMMIT, or a connection error that should also stop later
   archives?
3. Connection acquisition is not bounded (§13.7). Are the callers' loops
   truly serial, so nothing piles up on the pool now?
4. Anything else in round 1's list that the fixes changed.

The ground rules above still apply: no database or Redis, no `.env`, no
`/home/prod`, and only the findings file may change.

## Round 3 (2026-11-23): the fixes for round 2's P2 and P3

Your round-2 findings are in `REVIEW-GZIP-AWAIT-CODEX.md`; both are fixed
(plan §13.8; the user chose the client deadline for P2). **Append** your
round-3 findings to `REVIEW-GZIP-AWAIT-CODEX.md` under a heading
`# Round 3`, and leave rounds 1 and 2 as they are.

```
cd ~/hep3/hhm_rpp_ge
git diff tooling/gzip_file.js      # against HEAD: all three rounds
cat test/gzip_file.test.js         # now 12 tests
node test/gzip_file.test.js
cat insight/stage_wrapper.js       # the reviewed kill pattern the deadline follows (done(true))
```

- **P2:**
  - `insert_buffer` takes its own connection (`db.connect()`) and runs
    `c.tx(...)` on it, with the same `SET LOCAL` limits as before.
  - `Promise.race` against a 45 s client deadline (`ARCHIVE_DEADLINE_MS`;
    a setter exists for the tests only) covers the acquisition and the
    whole transaction.
  - On expiry:
    - `expired` is set;
    - the connection, if acquired, is killed with `done(true)` and never
      released;
    - `archive_stopped` is set;
    - a "client deadline" error is thrown to `gzip_n_save`'s catch.
  - A connection acquired after the deadline is killed without use. The
    work promise's later rejection is swallowed (`work.catch`).
  - In the normal case the connection is released with `done()` in the
    work's `finally`.
- **P3:** a `55P03` or `57014` from SET or INSERT is recorded (`timeout`)
  and stops archives inside the `tx` callback, before pg-promise's
  ROLLBACK. If the final error differs (the ROLLBACK failed), the thrown
  error combines both messages and keeps the timeout's code.

**Where to look hardest:**
1. The race between the deadline and completion: can a connection be
   released *and* killed, or neither? Can `expired` and `sco` disagree?
   Think of the timer firing while the work is settling, and of a COMMIT
   that succeeds just after the deadline.
2. pg-promise 11.13.0 specifics:
   - Does `db.connect()` plus `sco.tx()` behave like `db.tx()` (BEGIN,
     COMMIT, ROLLBACK, the release)?
   - Is `done(true)` the right kill, and is it safe after a `tx` on that
     connection?
   - Does a killed connection leave the pool consistent, so later ingest
     queries get a fresh client?
3. Can anything still reject unhandled, or leave a timer or socket that
   keeps the process alive after the run?
4. The deadline value (45 s, above the 30 s statement limit) and the
   worst case per run: one deadline, then skips.

The ground rules above still apply: no database or Redis, no `.env`, no
`/home/prod`, and only the findings file may change.

## Round 4 (2026-11-23, short): the archive-only pool

Your round-3 finding is fixed (plan §13.9). **Append** your round-4
findings to `REVIEW-GZIP-AWAIT-CODEX.md` under a heading `# Round 4`, and
leave rounds 1–3 as they are. Scope: the archive pool only. Everything
else was checked in round 3.

```
cd ~/hep3/hhm_rpp_ge
git diff tooling/gzip_file.js      # see archive_pool() and its use in insert_buffer
node test/gzip_file.test.js        # 13 tests; the new real-pool test is "round 3 P2, with the real pg-promise and pg-pool"
```

- `archive_pool()` is made on first use:
  `db.$config.pgp(Object.assign({}, db.$cn, { max: 1,
  connectionTimeoutMillis: 10000, allowExitOnIdle: true }))`. `db` is
  the ingest pool from the gitignored `utils/db/pg-pool.js` (pg-promise; a
  config object with host, port, database, user, and `ssl` with a cert
  read from a file).
- `insert_buffer` takes its connection from it. Any acquisition error
  stops later archives (`no connection for the log.saved_files insert of
  ...`) and rethrows to `gzip_n_save`'s catch. The 45 s client deadline,
  the kill, and the release are as in round 3.

**Where to look hardest:**
1. Is a second pg-promise database object for the same server safe?
   Think of pg-promise's duplicate-object warning, shared `pgp` options
   and events, and the `ssl` object and other `$cn` fields being copied.
   (`$cn` includes the password, read from `process.env` when
   `utils/db/pg-pool.js` loads, so the archive pool uses the same
   credentials, copied in memory. Please confirm that nothing in this
   change can log or print `$cn` or the archive pool's config, including
   pg-promise's or pg-pool's error messages. Don't print the value
   yourself.)
2. pg-pool 3.8.0 with `connectionTimeoutMillis` and `allowExitOnIdle`:
   - Is a stuck client cleaned up in every phase of setup?
   - Does an idle archive client really not keep the process alive?
   - Does anything else (the pool's own timers) keep it alive?
   - Can a process exit with an archive transaction still in flight?
3. One more connection per ingest process: any concern against the
   server's or role's connection limits, given three ingest processes
   and their insight stages at :18 and :48? (Count from the code; don't
   query the server.)
4. Is the "stop archives on any acquisition error" policy right, or
   should some errors not stop them?

The ground rules above still apply: no database or Redis, no `.env`, no
`/home/prod`, and only the findings file may change.
