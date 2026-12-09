#!/usr/bin/env bash
# Release hhm_rpp_ge: mirror THIS working tree to /opt/apps/<APP_NAME>,
# apply the #RELEASE: .env overrides, stamp the released commit, build the
# shared image + install deps as svc. Fleet paradigm — adapted from
# hhm_rpp_siemens' build-release.sh (docs: data_acquisition/docs/
# migration_CLAUDE.md Part 1: "Clean-tree guard", "Release provenance").
#
# ONE ADDITION vs siemens: THIS repo owns the shared hhm_rpp image. Step 5's
# build.sh runs against the transformed .env (IMAGE_TAG=svc), so it BUILDS
# hhm_rpp:svc — the image philips and siemens also run (both carry
# IMAGE_TAG=svc in their release .envs). The transitional `staging` alias
# re-tag that lived here as step 6 was removed 2026-08-27, after philips'
# migration left the alias with zero consumers.
#
# Flow:
#   1. Clean-tree guard      — refuse to release a dirty tree (untracked counts)
#   1b. Running-job guard    — refuse while a job lock is held or a container
#                              uses $DEST; hold the job locks until exit (the
#                              wipe keeps compose mountpoint dirs, emptied)
#   2. Mirror via tar-pipe   — working tree -> $DEST, with excludes
#   3. Transform .env        — apply #RELEASE:KEY=VALUE, strip markers
#   4. Stamp RELEASE_SHA     — + RELEASE_AT, into the DEPLOYED .env only (idempotent)
#   5. chown + build as svc  — hhm_rpp:svc image + in-tree node_modules
set -euo pipefail

# =============================================================================
# Running-job guard + mountpoint-safe wipe. SELF-CONTAINED so other apps can
# copy this block: it needs only bash, docker, flock and find.
# Ported from data_acquisition fc736d7 (its master copy) by the orchestrator,
# 2026-12-09, plus drop_service_containers for the service apps; this block is
# identical in the 11 apps that carry it. Settings (MOUNTPOINT_DIRS,
# JOB_LOCK_GLOB, SKIP_SERVICE_CONTAINERS) sit below, with ALLOW_DIRTY.
# Why (2026-12-09 13:30:11): a data_acquisition release started the minute a
# job ran. The wipe deleted $DEST/files, the host directory the running
# container had /opt/resources/acqu_files bind-mounted onto; deleting a
# mountpoint detaches that mount, so the run wrote 380 MB into the release dir
# and failed 21 systems. Any app's running job loses its code the same way.
# Tests: build-release.test.js (sources this file; see the return below).
# =============================================================================
SUDO="${SUDO-sudo}"   # tests set SUDO="" to run without root
DOCKER="${DOCKER:-docker}"

# Print "name (image)" for every running container with a mount whose host
# source is $1 or lies under it. Returns 2 if docker cannot be queried.
containers_using_dir() {
    local dest="${1%/}" ids docker_cmd="$DOCKER"
    if ! ids="$($docker_cmd ps -q 2>/dev/null)"; then
        docker_cmd="${SUDO:+$SUDO }$DOCKER"
        ids="$($docker_cmd ps -q 2>/dev/null)" || return 2
    fi
    [ -n "$ids" ] || return 0
    # A container can exit between ps and inspect; inspect still prints the rest.
    # shellcheck disable=SC2086
    { $docker_cmd inspect --format \
        '{{.Name}}{{"\t"}}{{.Config.Image}}{{range .Mounts}}{{"\t"}}{{.Source}}{{end}}' \
        $ids 2>/dev/null || true; } |
    awk -F'\t' -v d="$dest" '{
        for (i = 3; i <= NF; i++)
            if ($i == d || index($i, d "/") == 1) {
                n = $1; sub(/^\//, "", n); print n " (" $2 ")"; break
            }
    }'
}

# Service apps only (SKIP_SERVICE_CONTAINERS=1: ops-dashboard, redis-admin).
# From the "name (image)" lines in $2, drop this app's own long-running compose
# services: containers started by `compose up` (oneoff=False) whose compose
# working dir is $1. The release replaces their code by design (and restarts
# them, or says how). One-off `compose run` job containers still block. If
# docker cannot list the services, nothing is dropped, so the guard refuses.
drop_service_containers() {
    local dest="${1%/}" users="$2" docker_cmd="$DOCKER" names
    $docker_cmd ps -q >/dev/null 2>&1 || docker_cmd="${SUDO:+$SUDO }$DOCKER"
    names="$($docker_cmd ps \
        --filter "label=com.docker.compose.project.working_dir=$dest" \
        --filter "label=com.docker.compose.oneoff=False" \
        --format '{{.Names}}' 2>/dev/null || true)"
    printf '%s\n' "$users" | awk -v s="$names" '
        BEGIN { n = split(s, a, "\n"); for (i = 1; i <= n; i++) skip[a[i]] = 1 }
        NF { split($0, w, " "); if (!(w[1] in skip)) print }'
}

# Take every existing per-job cron lock (the crontab runs each job under
# `flock -n <lock>`, so a held lock means that job is running) and HOLD them
# until this script exits: cron then skips, rather than starts, those jobs
# mid-release. Busy locks go to BUSY_LOCKS. Globs only EXISTING lock files; a
# job whose lock file was never created is not held.
# NOTE: call it directly, never inside $(...): a subshell would take the locks
# and release them again the moment it exits.
JOB_LOCK_FDS=()
BUSY_LOCKS=()
hold_job_locks() {
    local glob="$1" f fd
    for f in $glob; do
        [ -e "$f" ] || continue
        if ! exec {fd}<"$f"; then BUSY_LOCKS+=("$f (unreadable)"); continue; fi
        if flock -n "$fd"; then
            JOB_LOCK_FDS+=("$fd")
        else
            BUSY_LOCKS+=("$f")
            exec {fd}<&-
        fi
    done
}

# Remove everything under $1 except node_modules and the mountpoint dirs given
# as $2.. (relative paths). Mountpoint dirs and their parents are KEPT (their
# other contents removed): deleting one would detach a running container's
# bind mount. A mountpoint dir's own contents are cleared: on the host they are
# only what sits underneath the mount (e.g. a stray write after a detach).
wipe_dest_keep_mountpoints() {
    local dest="${1%/}"; shift
    local keep=("$@")
    _wipe_dir() {
        local dir="$1" child rel k recurse
        while IFS= read -r -d '' child; do
            rel="${child#"$dest"/}"
            [ "$rel" = node_modules ] && continue
            recurse=0
            for k in ${keep[@]+"${keep[@]}"}; do
                if [ "$rel" = "$k" ] || [ "${k#"$rel"/}" != "$k" ]; then recurse=1; break; fi
            done
            if [ "$recurse" = 1 ] && [ -d "$child" ] && [ ! -L "$child" ]; then
                _wipe_dir "$child"
            else
                $SUDO rm -rf -- "$child"
            fi
        done < <($SUDO find "$dir" -mindepth 1 -maxdepth 1 -print0)
    }
    _wipe_dir "$dest"
    for k in ${keep[@]+"${keep[@]}"}; do $SUDO mkdir -p "$dest/$k"; done
}

# Sourced (by the tests)? Stop here: definitions only, nothing runs.
if [[ "${BASH_SOURCE[0]}" != "$0" ]]; then return 0; fi
# =============================================================================

SRC="$(cd "$(dirname "$0")" && pwd)"
RELEASE_USER="svc"
ALLOW_DIRTY="${ALLOW_DIRTY:-0}"
ALLOW_RUNNING="${ALLOW_RUNNING:-0}"
# Running-job guard settings (step 1b; functions in the guard block above).
# Compose bind-mount targets inside /workspace (= $DEST), from docker-compose:
# the wipe keeps these directories (emptied), never deletes them.
MOUNTPOINT_DIRS=(utils/logger/logs)
# Cron job locks (svc crontab runs each job under `flock -n <lock>`).
JOB_LOCK_GLOB="/tmp/hhm_rpp_ge.*.lock"
# 1 = this app's own long-running compose services do not block a release.
SKIP_SERVICE_CONTAINERS=0

for arg in "$@"; do
    case "$arg" in
        --allow-dirty) ALLOW_DIRTY=1 ;;
        --allow-running) ALLOW_RUNNING=1 ;;
        *) echo "ERROR: unknown argument '$arg' (accepted: --allow-dirty, --allow-running)"; exit 1 ;;
    esac
done

# --- 1. Clean-tree guard (BEFORE anything touches $DEST) ---------------------
# The tar-pipe mirrors the WORKING TREE, not a git ref. A dirty release would
# put code in /opt/apps that exists in no commit: unreproducible, untraceable,
# nothing to roll back to. Untracked files count — tar would copy them.
GIT_SHA="unknown"
if git -C "$SRC" rev-parse --git-dir >/dev/null 2>&1; then
    GIT_SHA="$(git -C "$SRC" rev-parse --short HEAD 2>/dev/null || echo unknown)"
    GIT_BRANCH="$(git -C "$SRC" rev-parse --abbrev-ref HEAD 2>/dev/null || echo unknown)"

    if [ -n "$(git -C "$SRC" status --porcelain)" ]; then
        if [ "$ALLOW_DIRTY" = "1" ]; then
            echo "WARNING: working tree is dirty, releasing anyway (--allow-dirty)."
        else
            echo "ERROR: working tree is dirty — refusing to release."
            git -C "$SRC" status --short
            exit 1
        fi
    fi

    if git -C "$SRC" rev-parse --abbrev-ref '@{upstream}' >/dev/null 2>&1; then
        AHEAD="$(git -C "$SRC" rev-list --count '@{upstream}..HEAD' 2>/dev/null || echo 0)"
        [ "$AHEAD" -gt 0 ] && echo "WARNING: $AHEAD commit(s) on '$GIT_BRANCH' not pushed to upstream."
    else
        echo "WARNING: branch '$GIT_BRANCH' has no upstream — this release exists only on this host."
    fi
else
    echo "WARNING: $SRC is not a git repository — cannot verify what is being released."
fi

# --- Destination (derived, then re-validated) --------------------------------
APP_NAME="$(grep -E '^APP_NAME=' "$SRC/.env" | head -1 | cut -d= -f2 | tr -d '[:space:]' | tr -d "'\"")"
[ -n "$APP_NAME" ] || { echo "ERROR: APP_NAME not set in $SRC/.env"; exit 1; }
DEST="/opt/apps/$APP_NAME"
case "$DEST" in
    /opt/apps/?*) : ;;
    *) echo "ERROR: refusing unsafe DEST '$DEST'"; exit 1 ;;
esac
if [ "$DEST" = "$SRC" ]; then
    echo "ERROR: SRC and DEST are the same directory — run this from a dev tree, not the release copy."
    exit 1
fi

# --- 1b. Running-job guard (BEFORE anything touches $DEST) -------------------
# Locks first: once held, cron can no longer START a job, so the container
# check below cannot be raced by a job launching in between.
hold_job_locks "$JOB_LOCK_GLOB"
users="" ; docker_ok=1
users="$(containers_using_dir "$DEST")" || docker_ok=0
if [ "$SKIP_SERVICE_CONTAINERS" = "1" ] && [ -n "$users" ]; then
    users="$(drop_service_containers "$DEST" "$users")"
fi
if [ "${#BUSY_LOCKS[@]}" -gt 0 ] || [ -n "$users" ] || [ "$docker_ok" = 0 ]; then
    if [ -n "$users" ]; then
        echo "Running containers using $DEST:"
        printf '%s\n' "$users" | sed 's/^/    /'
    fi
    if [ "${#BUSY_LOCKS[@]}" -gt 0 ]; then
        echo "Job locks held (job running):"
        printf '    %s\n' "${BUSY_LOCKS[@]}"
    fi
    if [ "$docker_ok" = 0 ]; then
        echo "Cannot query docker, so cannot tell whether a job is running."
    fi
    if [ "$ALLOW_RUNNING" = "1" ]; then
        echo "WARNING: releasing anyway (--allow-running). Mountpoint dirs are kept, but"
        echo "         running jobs will still see their code replaced under them."
    else
        echo "ERROR: a job of this app is running — refusing to release. Wait for it to"
        echo "       finish, or pass --allow-running if you are sure."
        exit 1
    fi
fi

echo "==> releasing $APP_NAME  commit: $GIT_SHA  ->  $DEST"

# --- 2. Wipe + tar-pipe mirror -----------------------------------------------
# node_modules in $DEST is preserved across releases as build.sh's install
# cache. Excludes cover (a) things that must never ship (git, agent dirs) and
# (b) this repo's gitignored bulk — gitignored files pass the guard but WOULD
# be copied by tar: dev run logs (./utils/logger/logs, *-log.*.json) and any
# stray *.log/*.txt dev junk. Patterns are deliberately NARROW: no tracked
# .log/.txt exists (verified via git ls-files 2026-08-26), and '*-log.*.json'
# cannot match package.json / package-lock.json. Verify exclude changes by
# diffing `tar -tf` output, never by eyeballing patterns.
sudo mkdir -p "$DEST"
wipe_dest_keep_mountpoints "$DEST" ${MOUNTPOINT_DIRS[@]+"${MOUNTPOINT_DIRS[@]}"}
sudo tar -C "$SRC" \
    --exclude='./node_modules' \
    --exclude='*/node_modules' \
    --exclude='./.git' \
    --exclude='./.claude' \
    --exclude='./.agents' \
    --exclude='./.codex' \
    --exclude='./utils/logger/logs' \
    --exclude='*-log.*.json' \
    --exclude='*.log' \
    --exclude='*.txt' \
    -cf - . | sudo tar -C "$DEST" -xf -

# --- 3. Apply #RELEASE: overrides to the DEPLOYED .env ------------------------
# Two passes over the same file: collect overrides, then rewrite active lines
# and drop the marker lines. Idempotent — after one pass no markers remain.
tmp_env="$(mktemp)"
sudo awk '
    FNR==NR {
        if ($0 ~ /^#RELEASE:/) {
            l = substr($0, 10)
            e = index(l, "=")
            if (e > 0) {
                k = substr(l, 1, e-1)
                v = substr(l, e+1)
                sub(/[ \t]+#.*$/, "", v)
                gsub(/^[ \t]+|[ \t]+$/, "", k)
                gsub(/^[ \t]+|[ \t]+$/, "", v)
                ov[k] = v
            }
        }
        next
    }
    {
        if ($0 ~ /^#RELEASE:/) next
        if ($0 ~ /^[A-Za-z_][A-Za-z0-9_]*=/) {
            e = index($0, "=")
            k = substr($0, 1, e-1)
            if (k in ov) { print k "=" ov[k]; next }
        }
        print
    }
' "$DEST/.env" "$DEST/.env" > "$tmp_env"
sudo cp "$tmp_env" "$DEST/.env"
rm -f "$tmp_env"

# --- 4. Stamp RELEASE_SHA + RELEASE_AT (idempotent: delete then append) --------
# index.js logs RELEASE_SHA in every boot env_note, so every run log and
# util.app_run_logs row records the commit that produced it. RELEASE_AT is the
# release time (UTC) for the orchestrator's release-drift view — stamped
# explicitly because the .env's mtime moves on any edit, copy or restore.
# Never set either by hand; a dev tree has neither (index.js logs 'dev-tree').
RELEASE_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
sudo sed -i '/^# Injected by build-release.sh/d; /^RELEASE_SHA=/d; /^RELEASE_AT=/d' "$DEST/.env"
printf '\n# Injected by build-release.sh — do not edit by hand.\nRELEASE_SHA=%s\nRELEASE_AT=%s\n' \
    "$GIT_SHA" "$RELEASE_AT" | sudo tee -a "$DEST/.env" >/dev/null

# --- 5. Ownership + image build + deps as svc ---------------------------------
sudo chown -R "${RELEASE_USER}:docker" "$DEST"
# svc owns it; docker-group members (the admins on this box) can read it for
# preflight/debugging. The .env holds live credentials — no wider access.
sudo chmod 640 "$DEST/.env" || true

# svc has no host home (/nonexistent). The docker CLI tolerates that for
# simple commands, but anything that mkdirs $HOME/.docker dies — and
# `docker compose build` (BuildKit) is exactly such a thing (verified on
# the pilot's first release: "mkdir /nonexistent: permission denied"). NEVER
# HOME=/tmp (/tmp/.docker svc:700 breaks docker for other users) — use the
# private persistent dir the pilot established.
SVC_HOME="/opt/apps/.svc-home"
sudo mkdir -p "$SVC_HOME"
sudo chown "$RELEASE_USER":docker "$SVC_HOME"
sudo chmod 700 "$SVC_HOME"
# The transformed .env says IMAGE_TAG=svc, so this builds hhm_rpp:svc.
sudo -u "$RELEASE_USER" env HOME="$SVC_HOME" bash -c "cd '$DEST' && ./build.sh"

sudo chown -R "${RELEASE_USER}:docker" "$DEST"

echo "==> release complete: $DEST  commit: $GIT_SHA  at: $RELEASE_AT  (image hhm_rpp:svc built here)"
echo "    verify: grep -E '^RELEASE_(SHA|AT)=' $DEST/.env ; (cd $DEST && bash preflight-check.sh)"
