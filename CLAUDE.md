# CLAUDE.md

> **Migrated to the fleet dev/release paradigm 2026-08-26** (fourth app, after
> data_acquisition, monday, hhm_rpp_siemens). Conventions:
> `data_acquisition/docs/migration_CLAUDE.md` Part 1. Dev clone:
> `~/apps/hhm_rpp_ge`; `/opt/apps/hhm_rpp_ge` is build output produced ONLY by
> `build-release.sh`. Cutover verified over two cron cycles (2026-08-26 13:15 +
> 13:45 UTC: all three families, all `RELEASE_SHA=a957a59`, zero `dev-tree`,
> warns in the pre-migration band).

**hhm_rpp_ge** is a Node.js parser: it incrementally reads GE equipment log
files (fetched to `/opt/resources/acqu_files/<SME>/` by data_acquisition every
30 min), tails only the new bytes since the last run (Redis byte-size cursor),
parses per-modality, and bulk-inserts to PostgreSQL (`log.ge` tables via
`utils/db/sql/pg-helpers_hhm.js`; gzipped source snapshots to
`log.saved_files`). Run-once by design — triggered on a schedule, not a
long-running service.

**This repo OWNS the shared image `hhm_rpp:<tag>`** (built from
`docker/Dockerfile`), consumed as-is by hhm_rpp_philips and hhm_rpp_siemens —
neither has a Dockerfile, on purpose. Tag scheme (settled with the siemens
migration 2026-08-25): dev builds tag `hhm_rpp:<username>`, the release builds
`hhm_rpp:svc`, and all three consumers carry `IMAGE_TAG=svc` in their release
`.env`s. The transitional `staging` alias (kept for philips until its
2026-08-26 migration) was retired 2026-08-27: the re-tag step is gone from
`build-release.sh` and the tag itself removed (`hhm_rpp:pre-ge-migration`
remains the named rollback handle).

## Run arguments (job families)

| argv | boot query filter | status |
| --- | --- | --- |
| `GE_CT` | GE, modality `LIKE '%CT'`, run_group 1, process_log | **live** — svc crontab `20,50 * * * *` |
| `GE_CV` | GE, modality `CV/IR`, run_group 1, process_log | **live** — same cadence |
| `GE_MRI` | GE, modality `MRI`, run_group 1, process_log | **live** — same cadence |

Baseline (2026-12-22 05:20–16:50 UTC, release `49555c3`, 24 runs per family,
all success): warns+errors per run ≈ **108 (CT, 105–109) / 0 (CV) / 20 (MRI,
18–21)**. Judge health against this band, by family — not by whether warnings
exist. CT's are file-not-present / no-delta / archive-file-missing WARNs. CV
was 2 on `49555c3` (getFileData "No new file data. Delta: 0" on SME02412 and
SME08640); since `f67ae2b` (17:20 UTC) the CV-1b sysError parser reports that
case as INFO `ge_cv_sys_error: read` `reason: no_new_data`, so CV is 0. (The
2026-08-26 migration baseline was 52 / 2 / 16.5 — history, not today's band.)

Incremental mechanism: Redis key `<SME>.<file_name>` holds the last seen
**filesize in bytes**; a run tails `-c<delta>` and advances the cursor only
**after** a successful insert. Overlapping runs of the same family would
double-insert — cron entries must use `flock -n` (pre-migration entries do
not; fixed at cutover).

## Schedule (svc's crontab since the 2026-12-07 cutover to dev-acq-vm-1)

```cron
20,50 * * * * sleep 0  && cd /opt/apps/hhm_rpp_ge && /usr/bin/flock -n /tmp/hhm_rpp_ge.ge_ct.lock  /usr/bin/docker compose run --rm -T app_tools node index.js GE_CT  >/opt/run-logs/hhm_rpp_ge/cron.ge_ct.out 2>&1
20,50 * * * * sleep 24 && cd /opt/apps/hhm_rpp_ge && /usr/bin/flock -n /tmp/hhm_rpp_ge.ge_mri.lock /usr/bin/docker compose run --rm -T app_tools node index.js GE_MRI >/opt/run-logs/hhm_rpp_ge/cron.ge_mri.out 2>&1
20,50 * * * * sleep 48 && cd /opt/apps/hhm_rpp_ge && /usr/bin/flock -n /tmp/hhm_rpp_ge.ge_cv.lock  /usr/bin/docker compose run --rm -T app_tools node index.js GE_CV  >/opt/run-logs/hhm_rpp_ge/cron.ge_cv.out 2>&1
```

Not this repo's file: the install source is
`~/apps/pg_manage_v2/docs/svc-cron/hhm-rpp.svc.cron`, and the live svc crontab
is published read-only at `/opt/run-logs/ops-dashboard/schedule/svc.crontab`
(check there; svc's crontab itself needs sudo). The schedule is host
configuration — changing a cadence needs no release. Direct
`node index.js GE_*` argv keeps `argv[2]` what ops-dashboard's job label
reads. `flock -n` because the Redis cursor advances after insert — overlap
would double-insert. The lock files are svc-owned, so a dev smoke takes the
same lock on a read-only descriptor (plain `flock -n <file>` is refused):

```bash
( flock -n 9 || exit 75; RUN_USER=<you> docker compose run --rm -T app_tools node index.js GE_CV ) 9</tmp/hhm_rpp_ge.ge_cv.lock
```

History: 2026-08-26 to 2026-12-07 these ran from matt-teixeira's user crontab
at `15,45` (sleep 0/20/40 CT/CV/MRI); backup
`~/cron-bk/user-crontab.bak-2026-08-26-pre-ge-cutover`.

## Exit-code / run-record contract (KEEP — consumers depend on it)

- **run_outcome/v1** (audit OPS-03): 0 success/skipped, 1 failed, 2 partial or
  self-log persistence failure, 3 usage error. ops-dashboard and
  incident-engine consume the exit codes and the terminal `run_outcome` event
  (type INFO on purpose — it must never land in `warn_error_logs`). **Never
  regress to exit-0-on-failure.**
- **Event 0's note shape is load-bearing**: ops-dashboard derives this app's
  job label from `verbose_log->0->'note'->'argv'->>2`. Do not reshape `argv`.
- Run record: `util.app_run_logs` (app_name `hhm_rpp_ge`) + JSON file per run,
  tagged by `USER_ID` (your username in dev, `svc` in a release). Rows before
  2026-08-26 ~13:00 UTC carry the retired `LOGGER` tag (`dev`) in filenames
  and no `RELEASE_SHA` in event 0 — that is history, not a bug.

## KNOWN WARTS (deliberate — do not "fix" casually; per-item sign-off to remove)

- `redis/redisHelpers.js:44` (`getRedisFileSize` catch): references an
  undeclared `note`, so a Redis GET failure throws `ReferenceError` from the
  catch and mislabels the cause. Known, kept as-is 2026-08-26 (owner chose
  document-over-fix during migration).
- **Cursor re-measurement window** (CT and MRI files): `updateRedisFileSize`
  re-runs `wc --bytes` after the insert instead of reusing the size captured
  before the tail; bytes appended between the two reads are skipped
  permanently. Narrow, real, deferred — a behavior change needs its own
  change. GE CV `sysError.log` no longer has it (CV-1b, ported 2026-12-22):
  its watermark is the end of the last complete line read, plus a
  `<SME>.sysError.log.head` file-identity key.
- `GE_CT`'s boot query matches modality `LIKE '%CT'` but `index.js` dispatches
  on exact `"CT"` — a future GE `PET/CT`/`SPECT/CT` system in run_group 1
  would throw `E_UNKNOWN_MODALITY` every run (exit 2, partial). Latent.
- Museum code retained pending post-cutover cleanup (deferred by decision):
  `utils/vpn/` (cannot even load — requires a nonexistent `ipsec_data.json`;
  contains the only non-logger file writer, dead), `utils/config-processor/`,
  `utils/units/`, `utils/sh/`, dead `utils/db/sql/sql.js` + non-GE SQL trees,
  `utils/db/pg-pool copy.js` (orphan), `utils/logger/stamp_compress.sh`
  (pre-Docker paths), unused `pm2` dependency, dead redis helpers
  (`dp:queue`/`file_dt:queue` surface), empty `read/index.js` /
  `processing/index.js`. **`getRedisLine`/`updateRedisLine` are LIVE again**
  since the S4 port: CT gesys keeps a `.head` key (missed-rotation check) and
  CV sysError keeps its watermark and `.head` key through them.
  **NOT museum:** `utils/db/sql/pg-helpers_hhm.js` is LIVE here (log.ge
  column sets + `meta_data.logfile_event_history_metadata`) — unlike mmb-rpp,
  do not prune it.
- `PG_SSL_PATH` is set but functionally unread with `PG_SSLMODE=require`
  (pg-pool returns before the CA branch). Kept: flipping to `verify-ca` later
  needs it in place.

## Pre-docker production work (S4 port, 2026-12-22)

DEV_docker merged the pre-docker `dev` branch at **bc1dca8** (cut-off agreed
with the owner; = prod 60db682 + Migration 012). Since then, new work lands on
DEV_docker first; anything later on `dev`/`prod` comes over as a follow-up
merge. Not yet merged: `dev` 2b44d41 (CV findings rehearsal REPEATABLE READ).
What it brought:

- **Ingest fixes** (live on prod since Nov 2026): CT gesys dedupe-before-insert
  and missed-rotation detection; GE CV sysError rewrite (complete-line
  watermark, duplicate guard, old-file tail from `sysErrorPrev.log` = D5 — the
  fetch is data_acquisition b480b15 (its docker port of da90c48), released
  2026-12-22 17:03 UTC; a WARN `prev_missing` on a rotation now means GE's
  `sysErrorPrev.log` was not fetched for that system); `gzip_n_save` awaited and
  bounded (one-connection archive pool, timeouts).
- **Insight pipeline** (`insight/`, plans `PLAN-{CT,CV,MRI}-INSIGHTS*.md`):
  per-family stage hooked into `index.js` after the ingest loop, **off unless**
  `INSIGHT_ENABLED` / `INSIGHT_CV_ENABLED` / `INSIGHT_MRI_ENABLED` = `true`
  (off = returns at once, logs nothing). Writes only as the limited
  `insight_writer` login (`INSIGHT_PG_USER`/`INSIGHT_PG_PW`); a stage failure is
  an ERROR event, so run_outcome/v1 partial (exit 2). The hooks compare
  `shell_value === "GE_CT"` — `shell_value` is `argv[2]`, a string; pre-docker
  code used `shell_value[0]`, which here would be `"G"` (tests guard this).
- **Migrations 001-012** for schema `insight` and the `api.ge_ct_*` /
  `api.ge_cv_*` / `api.philips_cv_*` views, with the guarded runner
  `migrations/run.js` (status → dry run → `--apply`; it makes you type the
  database name and APPLY). 010-012 are Philips CV's schema: they stay HERE
  (one owner, one contiguous `insight.schema_migrations`); the Philips code
  lives in hhm_rpp_philips. **Applying a migration is the owner's, by hand,
  every time** — never from build-release or cron — with the schema owner's
  login for that run only:
  `docker compose run --rm -e PGUSER=<admin> -e PGPASSWORD app_tools node migrations/run.js status`.
  State 2026-12-22 (dev DB, read-only catalog probe): 001-009 applied,
  010-012 not; no `insight_writer` role on dev.
- All DB clients outside the ingest pool (insight, runner, `maintenance/`)
  take host/db/TLS from `utils/db/pg-env.js` (PGHOST family, fail-closed
  `PG_SSLMODE` CA verification) — the same code as `utils/db/pg-pool.js`.
- `maintenance/` holds one-off tools already run on prod (CT gesys dedupe,
  CV prev-tail backfill) and the `insight_writer` tools below.
- **`insight_writer`** (shared by GE and Philips insight). Created with
  `maintenance/create_insight_writer.js` (owner decision 2026-12-22, pg_manage_v2
  runbook C.1 item 17 / step 4.2.1), its password changed with `--rotate`
  (C.2 67). Both are driven by pg_manage_v2's `db/roles/apply-insight-writer.sh`,
  which keeps the password root-only in `/root/insight_writer_pw`, passes it as
  `-e INSIGHT_WRITER_PW` with the schema owner's login (dry run, then
  `--apply`), and, only after exit 0 and the last line
  `PROVEN: logged in as insight_writer with INSIGHT_WRITER_PW`, writes
  `INSIGHT_PG_USER`/`INSIGHT_PG_PW` into both RPP clones' `.env`. The script
  sends only a SCRAM verifier, never prints the password, never writes a file,
  and refuses an `INSIGHT_WRITER_PW` line in `.env`.
  Its privileges are **exactly** (maintenance/lib/writer_privileges.js): the
  `GRANT ... TO insight_writer` statements of every *applied* migration
  (read from the files, checksums checked), SELECT on the source tables the
  stages read — `log.ge_ct_gesys`, `log.ge_cv_syserror`, `log.ge_mri_gesys`,
  `log.philips_cv_eventlog`, `public.logfile_event_history_metadata`,
  `public.systems`, `public.sites` (an absent one is skipped with a NOTE) —
  USAGE on their schemas, and CONNECT. A seed copies `schema_migrations` but no
  privileges and `run.js` skips applied versions (runbook C.2 item 66), so
  `create_insight_writer.js` grants the applied migrations' set in the same
  transaction, and `maintenance/insight_writer_grants.js` checks and repairs it
  at any time: `verify` (read-only; exit 0 = exact, 1 = gaps, 2 = could not
  check; it needs the schema owner, since the app role cannot read `insight`),
  `apply` (dry run) / `apply --apply` (GRANTs the missing, REVOKEs extras inside
  insight / the sources / schemas insight, log, public / this database;
  refuses on anything outside that scope). Adding a GRANT to a new migration is
  all a new table needs. A new source table goes in `SOURCES` there.
- **Statement statistics**: every session that runs GRANT / REVOKE / CREATE
  ROLE — `run.js up|down|roundtrip`, `insight_writer_grants.js apply`,
  `create_insight_writer.js` — starts with `pg_stat_statements.track_utility=off`
  and checks it before the first statement (superuser only: anyone else is
  refused at connect). Never pipe a role or grant script into `psql`.
- `REVIEW-*.md` in the repo root are the pre-docker review records.

Tests: `npm test` (node:test; no DB, no network needed) — run it in the image:
`docker run --rm --network none -e RUN_USER=<you> -v "$PWD":/workspace -v /opt/resources/ssl:/opt/resources/ssl:ro -w /workspace hhm_rpp:<you> npm test`.

## Running

```bash
bash preflight-check.sh          # expect ZERO warnings
bash build.sh                    # deps in-tree + dev log dir + builds hhm_rpp:<USER_ID>

# Development — from the dev tree (~/apps/hhm_rpp_ge), as yourself
RUN_USER=<you> docker compose run --rm app_tools node index.js GE_CT   # or GE_CV / GE_MRI

# Production — from the release copy, RUN_USER omitted (entrypoint defaults to svc)
cd /opt/apps/hhm_rpp_ge && docker compose run --rm app_tools node index.js GE_CT

# Release
bash build-release.sh            # refuses on a dirty tree; stamps RELEASE_SHA + RELEASE_AT
```

`RELEASE_SHA` and `RELEASE_AT` (UTC, `YYYY-MM-DDTHH:MM:SSZ`, for the
orchestrator's release-drift view) are injected into the deployed `.env` by
`build-release.sh` — never set them by hand; a dev `.env` has neither and dev
runs log `RELEASE_SHA=dev-tree`. Only `RELEASE_SHA` goes into the boot
`env_note`. Preflight warns when the release `.env` has `RELEASE_SHA` but no
(or a malformed) `RELEASE_AT` — releases before 2026-10-28 have none; re-release
to clear it. Verify a release: `grep -E '^RELEASE_(SHA|AT)=' /opt/apps/hhm_rpp_ge/.env`.

Run logs: dev → `./utils/logger/logs/`, release → `/opt/run-logs/hhm_rpp_ge/`
(`hhm_rpp_ge-log.<USER_ID>.<New York stamp>.json`; read with `cat`, never open in an
editor). A dev run is a REAL run: it advances the same Redis cursors and
inserts into the same staging tables as production — time dev smokes away
from the `:20/:50` cron ticks so two runs of one family never overlap
(and hold the family's lock, as in Schedule above).

### Dev-phase verification (2026-08-26, pre-cutover)

- preflight: 52 OK / 0 warnings / 0 errors.
- Dev smoke `GE_CV` as matt-teixeira: success exit 0, 2 warns (normal band),
  log in-tree tagged `matt-teixeira`, DB row `RELEASE_SHA=dev-tree`,
  `/opt/run-logs/hhm_rpp_ge` untouched.
- SIGTERM mid-run (`GE_CT`): both sinks flushed exactly once (1 DB row),
  fatal `E_SIGNAL`, outcome failed, honest exit 1.
- Clean-tree guard: untracked file → refusal, exit 1, `$DEST` untouched.

## Environment / secrets

- `.env` is gitignored; `.env.example` is the tracked record of required keys.
- PostgreSQL: the app connects as its own role `hhm_rpp_ge_rw` (member of the
  shared group `apps_rw`, not a superuser; server runbook 4.0.4). Its password lives
  in root-only `/root/hhm_rpp_ge_rw_pw`. `pg_manage_v2/db/roles/apply-app-role.sh
  hhm_rpp_ge` writes `PGUSER`/`PGPASSWORD` into the clone's `.env` (`--rotate` for
  a new password, `--rollback` to go back to `postgres`); `build-release.sh` carries
  them to `/opt/apps/hhm_rpp_ge/.env`. Never paste the password by hand.
- Redis: the password is in root-only `/opt/resources/secrets/redis_auth.conf` and
  is pasted into the clone's `.env` by hand. There is no rotation script on the dev
  server; after any secret change, update the clone and release so both copies match.
