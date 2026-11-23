# Gzip await review

Reviewed the uncommitted change on `dev`, HEAD `1a659ef`, on 2026-11-23.
Read `REVIEW-GZIP-AWAIT-HANDOFF.md` first and PLAN-MRI-INSIGHTS.md
§13.1–13.6. Two findings follow: one change in failure behavior beyond
the expected normal latency, and one existing error-handling limitation
that the newly forwarded failures can reach. No P1 finding.

**P2 — Bound the archive insert before making it block the ingest loop**

Location: `tooling/gzip_file.js:71`.

Concrete scenario: another transaction holds a conflicting lock on
`log.saved_files` across a cron slot, while queries on the other ingest
tables remain usable. Unless a server/role setting cancels it, the first
archive insert waits indefinitely. The new await stops that system's
caller, every later file/system, the insight stage, and the final run-log
write. The next scheduled process can start while this one remains stuck.

`utils/db/pg-pool.js:4` configures no statement, lock, query, or connection
timeout. The installed pool defaults to 10 connections; its idle timeout
does not cancel active statements. Insight's separate bounded pool cannot
help because the ingest has not reached the stage. Server/role timeout
settings were not inspected, since this review must not access the DB.

This changes more than process exit timing. Previously a pending archive
insert could keep the process alive, but, with spare pool capacity, the
loop could still finish and write its log. The two-file CV run is a
concrete example where blocked archive inserts need not exhaust the pool.
Other awaited ingest queries already have an unbounded-wait risk, but this
adds the archive table as a new place that can stop all later ingest work.
Finite insert latencies also accumulate serially; the code does not
guarantee the plan's estimate of only a few additional seconds.

DB-free evidence: loaded the actual old/new gzip implementations and each
actual CT/CV/MRI caller with fake dependencies. Held the first insert
pending. The old path reached the second system and simulated subsequent
stage/log-write markers; the new path remained at the first insert for
all three modalities. Releasing that insert let the new path finish.
The root program itself was not executed.

Suggested fix: enforce a bounded archive operation, including connection
acquisition and statement execution, with cancellation/connection cleanup
on expiry. Choose limits against the whole run's budget and CT's 91
serial files. A dedicated archive pool or connection with scoped limits
would avoid changing unrelated ingest queries' session settings. A bare
`Promise.race` is insufficient: an abandoned insert would still occupy a
connection and could still commit. Add a DB-free pending-insert test that
checks timeout reporting and continuation to the next file/system.

**P3 — Protect the error logger so an archive failure cannot escape its catch**

Location: `tooling/gzip_file.js:39` (existing catch, now reached by the
newly propagated gzip/insert failures).

Concrete scenario: an insert rejects, and `addLogEvent` rejects while
recording its ERROR. `gzip_n_save` then rejects with the logging error.
The callers' catches are outside their file loops, so they skip the
remaining files of that system. If logging keeps rejecting, their own
ERROR logs reject too. The unchanged root catches at `index.js:53` and
`index.js:145` also await the logger without protection; the latter can
reject before `writeLogEvents`, leaving the unobserved `on_boot()` promise
rejected and the run log unwritten.

DB-free fault injection confirmed that an insert rejection plus a logger
rejecting ERROR events makes all three actual job callers reject and
skip a second configured file. The further root propagation was checked
in source. A one-off logger failure can instead be recorded by a higher
catch; it does not automatically terminate the process.

This is an inherited weakness, not a claim that an ordinary DB failure
makes the current logger fail. The inspected logger appends to an
in-memory array and does not write to the DB in `addLogEvent`. The new
tests stub a logger that always succeeds, so they do not cover this
remaining conditional escape path.

Suggested fix: guard error logging inside `gzip_n_save` with a separate
try/catch and a best-effort fallback, then resolve so archive failures
remain isolated. Add a rejecting-logger regression. The root error path
should also attempt its final log write even if its fallback logger fails.

**Other checks and validation**

- The four new tests pass. Loading HEAD's old gzip source in memory under
  the same test stubs produces three failures and the unchanged missing-
  file test passes. No old-code copy was written.
- All 26 test files ran: **352 tests passed, one failed**. The existing MRI
  fresh-process isolation test fails parsing empty child stdout because
  sandboxed `spawnSync` returns `EPERM`. A minimal subprocess probe
  confirmed that restriction, and the equivalent switch-off probe passed
  when run directly in a fresh process. The complete suite did not pass
  in this environment.
- Additional DB-free probes covered synchronous DB throws, delayed insert
  rejection, synchronous gzip throws, callback gzip errors, and file-read
  errors. With a working logger, each resolved with one ERROR and no
  unhandled rejection. Both gzip promise forwarding and the awaited insert
  are otherwise correctly connected to the outer catch.
- Successful compression, INSERT text/parameter order, gunzipped content,
  missing-file WARN, and absence of new success events are preserved.
  Gzip failure now inserts no row, as explicitly agreed in §13.2.
- Traced all three callers and parser persistence order. Parsed-data
  writes and Redis offset updates precede archiving; an archive failure
  does not roll them back or cause an automatic retry of that snapshot.
  No offset update was moved by this patch.
- Repository and gitignored utility source searches found no other caller
  of these private helpers and no in-repository reader of
  `log.saved_files` relying on background completion or NULL buffers.
  Another application's behavior and table constraints were not inspected.
- Inspected the shared ingest pool, installed pg/pg-pool/pg-promise source,
  logger/enums, and the separate insight pool. Compression still happens
  before insertion; no new parallel work or pool is introduced.
- `node --check` passed for the changed module and new test;
  `git diff --check` passed. Actual production latency and server-side
  timeout settings remain unmeasured. The planned post-MRI-5b deployment
  and three-day watch were not performed by this review.

No DB or Redis connection was made. No CLI, ingest entry point, migration
runner, or production-tree command was run. No `.env` was opened or
printed for inspection. Only this findings file was edited.

# Round 2

Reviewed the Round 2 working tree on `dev`, HEAD `1a659ef`, on 2026-11-23,
against the handoff's Round 2 section and plan §13.7. The guarded logger
closes Round 1's P3 for a rejecting `addLogEvent`. The transaction limits
and skip policy handle ordinary server-reported timeouts correctly, but
two issues remain. No P1 finding.

**P2 — Add a client deadline for the acquired archive transaction**

Location: `tooling/gzip_file.js:94`.

Concrete failing scenario: the archive connection is acquired and the
server executes INSERT and COMMIT, but the network stops delivering the
COMMIT response without closing the socket. `db.tx` never settles, so
`gzip_n_save`, the later systems, the insight stage, and the final run-log
write all wait. The server's statement timeout cannot help once its work
has completed. PostgreSQL defines that timeout over server-side command
execution, rather than the client's wait for a reply.
[PostgreSQL timeout documentation](https://www.postgresql.org/docs/15/runtime-config-client.html).

The same missing-response problem applies to BEGIN, SET, INSERT and
ROLLBACK. BEGIN also occurs before these transaction-local limits have
been installed. The ingest pool still supplies no explicit client
`query_timeout` or archive-operation deadline. `archive_stopped` is only
set after `db.tx` rejects; it cannot unblock a pending operation. This is
a remaining part of Round 1's P2, separate from the explicitly accepted
unbounded connection-acquisition limitation in §13.7. Serial callers
prevent an archive queue; they do not bound an active connection's wait.

DB-free evidence: used the installed pg-promise 11.13.0 transaction and
query machinery with an entirely fake pool/client, acquired immediately.
Withheld each phase's query callback in turn. In every case the archive
promise remained pending with no ERROR event until that response was
explicitly released. Inspection of the installed pg client confirmed
that its read timer requires `query_timeout`, which this pool does not
configure. No real pool connection or socket was opened.

Suggested fix: retain the server limits and add a client-side deadline
covering the acquired transaction, including BEGIN, SET, COMMIT and
rollback cleanup. On expiry, discard/kill that archive connection, stop
later archives, and report the failure without waiting indefinitely for
the dead session. Do not just race the existing promise and leave its
connection active. A missing COMMIT reply has an uncertain outcome and
should not trigger a blind retry. Add tests that withhold BEGIN/COMMIT
and rollback responses and assert bounded completion and cleanup.

**P3 — Preserve the timeout decision when rollback also fails**

Locations: `tooling/gzip_file.js:95` and `tooling/gzip_file.js:99`.

Concrete failing scenario: INSERT rejects with `57014` or `55P03`, then
the connection fails while pg-promise is issuing ROLLBACK. The installed
library returns the rollback error instead of the callback's original
timeout (`node_modules/pg-promise/lib/task.js:287`). The outer catch sees
only that connection error, does not set `archive_stopped`, and retries
the next archive. The timeout that was supposed to stop archives for the
run is also absent from the ERROR event. With continuing transaction
cleanup failures, multiple later files can pay the timeout again.

DB-free evidence: with the real installed pg-promise machinery and fake
pool/client, injected INSERT `57014` followed by ROLLBACK `08006`. The
observed trace was `begin → set → insert → rollback → release:kill` for
both the first and second archive. Both ERROR events contained only
`08006`; the second archive was attempted instead of skipped. The
supplied test transaction stub always rethrows the original callback
error and does not model this library behavior.

Suggested fix: record the timeout and set the stop flag inside the
transaction callback when SET/INSERT rejects, before pg-promise attempts
rollback. Retain the outer check for BEGIN/COMMIT failures. Preserve the
original timeout alongside any cleanup error for diagnosis. Add a
regression where INSERT times out and ROLLBACK rejects with a different
error; later archives must make no DB call.

**Checks and validation**

- All seven updated gzip tests passed. Additional probes exercised the
  actual pg-promise layer, not just the test's replacement `db.tx`.
  They confirmed that the multi-statement SET with two empty results is
  accepted by `none`, and that ordinary INSERT timeouts survive a
  successful rollback with their original codes. Injected timeout codes
  at BEGIN and COMMIT also reached the outer catch and stopped subsequent
  archive calls correctly.
- `SET LOCAL` is correctly placed inside the transaction. PostgreSQL
  restores the session settings after a completed COMMIT or ROLLBACK, so
  this does not impose these archive limits on later ingest queries or
  another application's sessions.
  [PostgreSQL SET documentation](https://www.postgresql.org/docs/15/sql-set.html).
  Server execution and pooled-session restoration were checked from the
  documented semantics and library source, not against a live DB.
- The normal stop policy is consistent with §13.7: one failed attempt,
  then an ERROR for each existing later file with no read/compression/DB
  work; missing files still WARN. Module state lasts for the single cron
  process and is reset in a fresh process. Non-timeout insert errors
  continue to allow subsequent archives. Treating a manual query cancel
  (`57014`) as a reason to stop is conservative; the follow-on wording
  calls it a statement timeout, but that does not change the skip policy.
- Rechecked CT/CV/MRI caller loops and root system iteration: every
  archive is awaited through completion, including transaction completion,
  before the next file/system. Archive requests therefore do not pile up
  on this pool. Parsed-data writes and Redis updates remain before the
  archive; skipped archives do not roll those back. The separate insight
  pool and the other application's writer are unchanged.
- The rejecting-logger test passes, and the guarded ERROR logger no
  longer propagates that rejection to a job caller. The unchanged root
  logger weakness remains the explicitly deferred issue from §13.7.
- The 5-second lock limit is below the 30-second statement limit, so it
  can report a lock timeout first. Both are per-statement controls, not a
  total transaction/run budget. No DB-free check can establish that the
  largest MRI file always completes within 30 seconds or measure the
  added BEGIN/SET/COMMIT round trips; those remain deployment measurements.
- Ran all 26 test files: **355 passed, one failed**. The existing MRI
  fresh-process test again fails because sandboxed `spawnSync` returns
  `EPERM` and empty stdout. Reconfirmed that with a minimal subprocess
  probe; running its switch-off check directly in a fresh process passed.
  This is not a claim that the complete suite passed here.
- `node --check` passed for `tooling/gzip_file.js` and
  `test/gzip_file.test.js`; `git diff --check` passed.

No DB or Redis connection, ingest entry point, CLI or migration runner was
executed. No `.env` was opened or printed for inspection, and
`/home/prod/hhm_rpp_ge` was not accessed. Only this Round 2 section was
appended; Round 1 was retained unchanged.

# Round 3

Reviewed the Round 3 working tree on `dev`, HEAD `1a659ef`, on 2026-11-23,
against the handoff's Round 3 section and plan §13.8. The acquired-
connection deadline and preservation of a timeout through a failed
rollback work in the checked paths. One P2 remains in acquisition cleanup;
no new P1/P3 finding.

**P2 — Cancel a connection attempt that never finishes acquiring**

Locations: `tooling/gzip_file.js:112` and `tooling/gzip_file.js:152`.

Concrete failing scenario: the archive needs a new physical connection.
TCP connects, but the peer/proxy stops responding during SSL negotiation
or authentication without closing the socket. `db.connect()` never
resolves or rejects. At 45 seconds, the archive logs a deadline ERROR and
later archives stop, but `sco` is still null, so the deadline does not
close that connecting client's socket or remove it from the pool. The
`if (expired)` cleanup only runs if acquisition eventually succeeds.

The ingest pool configures no `connectionTimeoutMillis`. In the installed
pg-pool, the in-progress client is added to `_clients` before its connect
callback, and the connection timer is conditional on that option
(`node_modules/pg-pool/index.js:221`). Its idle timeout does not apply
during connection establishment. Thus the archive call is bounded, but
the outstanding connection attempt is not: a referenced socket can keep
the ingest process alive after its run log is written, retain a pool
slot, and leave processes overlapping subsequent cron slots. The ERROR's
"connection closed" claim is also false on this path.

DB-free evidence: used the installed pg-promise, the real pg-pool, and
the real pg Client with a synthetic in-memory Duplex transport. Its
`connect` method emitted the TCP-connect event but supplied no response
to the 8-byte PostgreSQL SSL request. With a shortened 30 ms archive
deadline, `gzip_n_save` returned an ERROR, but afterward:

```
pool.totalCount = 1
pool.idleCount = 0
client._connecting = true
client._connected = false
transport.destroyed = false
```

Only explicitly destroying the synthetic transport during probe cleanup
removed that client. A separate real-pool/fake-client probe confirmed that
a connection arriving late is killed correctly, so the defect is the
attempt that never finishes, not the late-arrival branch. The supplied
test covers only a connection that is eventually handed over.

Suggested fix: bound/cancel acquisition at a layer that owns the
connecting client. For example, use an archive-specific pool with an
enforced `connectionTimeoutMillis` within the overall deadline, and treat
its acquisition timeout as a reason to stop later archives. Ensure the
connecting transport is destroyed and the pending request removed even
if acquisition never returns; do not end the shared ingest pool or
temporarily change its options. Add a real-pool/fake-transport regression
where the handshake never finishes, asserting destruction and removal
without manually resolving acquisition. Preserve the one-timeout-per-run
policy when adding the acquisition timeout.

**Checks and validation**

- All 12 updated gzip tests passed. `node --check` passed for both the
  changed module and test; `git diff --check` passed.
- Probed the actual pg-promise transaction machinery and real pg-pool
  with fake clients. Deadlines during BEGIN, SET, INSERT, COMMIT and
  ROLLBACK removed the acquired client exactly once. A subsequent fake
  ingest query acquired a fresh client; later archive calls were skipped.
  No unexpected rejection escaped from the abandoned transaction.
- Checked `db.connect()` followed by `c.tx()` against pg-promise's source:
  the transaction reuses that connection and does not release it
  automatically. `c.done()` performs the normal release; `c.done(true)`
  removes an acquired client through the pool. The installed pg Client's
  `end()` destroys the transport when a query is active, supporting the
  kill behavior used for the hung transaction phases.
- Deterministic race probes covered completion before the timer, expiry
  before completion, and both same-turn orderings. Each produced exactly
  one release or kill, with the deadline timer cleared. A COMMIT finishing
  after expiry was treated as an uncertain outcome and was not retried.
  I found no release-and-kill race for an acquired connection.
- Repeated INSERT `57014` followed by ROLLBACK `08006` through the actual
  library. The first ERROR retained code `57014` and both messages;
  subsequent archives made no DB call. The timeout is now recorded before
  rollback, closing Round 2's P3. The guarded logger regression also passes.
- Rechecked normal success/non-timeout failure cleanup, the 5 s / 30 s
  transaction-local server limits, missing-file WARN, fresh-process reset,
  serial caller loops and unchanged INSERT parameters. The 45-second
  deadline is above the statement limit and covers acquired transaction
  cleanup; it is not a bound on compression, earlier ingest work, or
  total successful archive time across all files. Actual production
  throughput remains a deployment measurement.
- Ran all 26 test files: **360 passed, one failed**. The existing MRI
  fresh-process isolation test again failed parsing empty child stdout.
  A minimal subprocess probe reconfirmed sandbox `spawnSync` `EPERM`;
  its switch-off assertion passed when run directly in a fresh process.
  The complete suite did not pass in this environment.

All additional probes used fake clients or an in-memory transport; no DB
or Redis connection was made. No ingest entry point, CLI, migration
runner, `.env` inspection, or `/home/prod/hhm_rpp_ge` access occurred.
Only this Round 3 section was appended; rounds 1 and 2 were retained
unchanged.

# Round 4

Reviewed the archive-pool change only, on `dev`, HEAD `1a659ef`, on
2026-11-23, against the Round 4 handoff and plan §13.9. **No P1–P3 finding
within this scope. Round 3's P2 is closed by the archive-only pool.**

- **Construction and isolation:** `archive_pool()` is lazy and cached.
  It copies the ingest connection object into a separate database/pool,
  retaining the connection identity and SSL certificate in memory while
  overriding only archive pool controls. The shared ingest pool is not
  reconfigured. The shallow SSL copy is safe for the inspected cert-only
  configuration; the installed code does not alter that certificate.
- **Warnings, events and credentials:** checked pg-promise's database
  registration and error dispatch, pg-pool logging, and the ingest
  library initialization. Registration compares the full configuration;
  the archive options distinguish these objects. A duplicate warning,
  if emitted, contains a warning and stack rather than the connection
  object. Reusing the same `pgp` preserves its options/events; the current
  initializer installs no configuration-printing handler. No `$cn` or
  pool-configuration dump is added by this change. A probe with generated
  synthetic markers captured console/error output and found no marker
  disclosure. No real connection settings or credentials were printed.
- **Acquisition cleanup:** all 13 gzip tests passed, including the new
  real-pool regression. Independently repeated the failure using the real
  pg-promise, pg-pool and pg Client over an in-memory transport that never
  answered the SSL request. The pool's shortened connect timeout destroyed
  the transport, removed the client and pending acquisition, logged one
  ERROR, and prevented a second connection attempt. This closes the
  never-completing-acquisition case, rather than merely handling a late
  connection. Source inspection confirms the setup timeout covers the
  connection attempt through SSL/authentication completion.
- **Process lifetime:** a real-pool/fake-client probe confirmed that
  release unreferences both the idle client and its eviction timer, and
  reacquisition references the client again. The setup timer is cleared
  on completion; active work retains its connection and the existing
  referenced client-deadline timer. `allowExitOnIdle` therefore does not
  allow exit while an archive transaction is in flight.
- **Connection budget and failure policy:** this adds at most one archive
  connection per ingest process, or three across CT/CV/MRI. Pool ceilings
  from the code are 10 ingest + 1 archive + 2 insight per process, or 39
  across three processes; these are ceilings, not observed usage. Server
  and role limits were not queried, so actual headroom is unverified.
  Stopping archives on any acquisition failure is consistent with the
  agreed policy: it avoids repeated waits or failed authentication while
  allowing ingest to continue. A transient failure can sacrifice later
  snapshots for that run; the next process tries again.
- **Validation:** `node --check` passed for the module and test;
  `git diff --check` passed. Validation stayed within this short review's
  scope; the full-suite results from earlier rounds remain recorded above.

No DB/Redis or network connection was made; probes used fake clients or
in-memory transports. No `.env` or production-tree access occurred, and
no runtime connection values were printed. Only this Round 4 section was appended; rounds
1–3 were retained unchanged.
