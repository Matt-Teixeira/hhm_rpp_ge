// build-release.test.js — build-release.sh's running-job guard and
// mountpoint-safe wipe (ported from data_acquisition's, 2026-12-09; this file
// is identical in every app that carries the guard). No root, no real docker:
// the script's functions are SOURCED with SUDO="" and DOCKER pointed at a fake.
// Needs bash, flock and git (node:*-trixie has them); the host has no node:
//   docker run --rm --network none -v "$PWD":/w:ro -w /w node:26-trixie \
//     node --test <path to this file>
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const nodePath = require("path");
const { spawnSync, spawn } = require("child_process");

// The script sits at the repo root; this file at the root or in test/.
const ROOT = fs.existsSync(nodePath.join(__dirname, "build-release.sh"))
  ? __dirname
  : nodePath.join(__dirname, "..");
const SCRIPT = nodePath.join(ROOT, "build-release.sh");
const SCRIPT_TEXT = fs.readFileSync(SCRIPT, "utf8");
const tmpDir = () => fs.mkdtempSync(nodePath.join(os.tmpdir(), "reltest-"));

// A fake `docker`: `ps -q` prints ids, `ps --filter ...` prints the service
// names, `inspect` prints the given lines.
const fakeDocker = (dir, inspectLines, { fail = false, services = [] } = {}) => {
  const p = nodePath.join(dir, "fake-docker");
  const body = fail
    ? "exit 1"
    : `case "$1" in
  ps) if [ "$2" = "-q" ]; then printf 'id1\\nid2\\n'; else cat <<'EOF'
${services.join("\n")}
EOF
      fi ;;
  inspect) cat <<'EOF'
${inspectLines.join("\n")}
EOF
  ;;
  *) exit 1 ;;
esac`;
  fs.writeFileSync(p, `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  return p;
};

// Source the script (definitions only) and run `snippet` after it.
const sourced = (snippet, env = {}) =>
  spawnSync("bash", ["-c", `source "${SCRIPT}"\n${snippet}`], {
    encoding: "utf8",
    env: { ...process.env, SUDO: "", ...env },
  });

test("sourcing defines the functions and runs nothing", () => {
  const r = sourced(
    "type -t containers_using_dir drop_service_containers hold_job_locks wipe_dest_keep_mountpoints"
  );
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "function\nfunction\nfunction\nfunction\n");
});

test("settings: MOUNTPOINT_DIRS covers every compose bind-mount target under /workspace", () => {
  const m = SCRIPT_TEXT.match(/^MOUNTPOINT_DIRS=\(([^)]*)\)/m);
  assert.ok(m, "MOUNTPOINT_DIRS=(...) not found");
  const dirs = m[1].split(/\s+/).filter(Boolean);
  const targets = new Set();
  for (const f of fs.readdirSync(ROOT).filter((f) => /^docker-compose\.ya?ml$/.test(f))) {
    for (const t of fs.readFileSync(nodePath.join(ROOT, f), "utf8").matchAll(/:\/workspace\/([^\s:"']+)/g))
      targets.add(t[1].replace(/\/$/, ""));
  }
  assert.deepEqual([...targets].sort(), [...dirs].sort());
  assert.match(SCRIPT_TEXT, /^JOB_LOCK_GLOB="[^"]+"$/m);
  assert.match(SCRIPT_TEXT, /^SKIP_SERVICE_CONTAINERS=[01]$/m);
});

test("containers_using_dir: names containers mounting DEST or anything under it", () => {
  const dir = tmpDir();
  const docker = fakeDocker(dir, [
    "/app-app_tools-run-1\tapp:svc\t/opt/apps/app\t/opt/resources/ssl",
    "/other\tfoo:1\t/opt/apps/app_old\t/srv", // prefix trap: not under DEST
    "/logs-only\tbar:2\t/opt/apps/app/utils/logger/logs",
    "/unrelated\tbaz:3\t/home/x",
  ]);
  const r = sourced("containers_using_dir /opt/apps/app/", { DOCKER: docker });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "app-app_tools-run-1 (app:svc)\nlogs-only (bar:2)\n");
});

test("containers_using_dir: returns 2 when docker cannot be queried", () => {
  const dir = tmpDir();
  const docker = fakeDocker(dir, [], { fail: true });
  const r = sourced('containers_using_dir /opt/apps/x || echo "rc=$?"', { DOCKER: docker });
  assert.match(r.stdout, /rc=2/);
});

test("drop_service_containers: drops the app's own services, keeps job containers", () => {
  const dir = tmpDir();
  const docker = fakeDocker(dir, [], { services: ["app-web-1", "redis-PROD"] });
  const users = "app-web-1 (app:svc)\napp-app-run-7 (app:svc)\nredis-PROD (redis:7)";
  const r = sourced(`drop_service_containers /opt/apps/app "${users}"`, { DOCKER: docker });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "app-app-run-7 (app:svc)\n");
});

test("drop_service_containers: drops nothing when docker cannot list services", () => {
  const dir = tmpDir();
  const docker = fakeDocker(dir, [], { fail: true });
  const r = sourced('drop_service_containers /opt/apps/app "app-web-1 (app:svc)"', { DOCKER: docker });
  assert.equal(r.stdout, "app-web-1 (app:svc)\n");
});

test("hold_job_locks: reports busy locks and HOLDS the free ones in this shell", async () => {
  const dir = tmpDir();
  const busy = nodePath.join(dir, "app.busy.lock");
  const free = nodePath.join(dir, "app.free.lock");
  fs.writeFileSync(busy, "");
  fs.writeFileSync(free, "");
  const holder = spawn("flock", [busy, "sleep", "10"], { stdio: "ignore" });
  try {
    await new Promise((res) => setTimeout(res, 300));
    const r = sourced(`
hold_job_locks "${dir}/app.*.lock"
printf 'busy=%s\\n' "\${BUSY_LOCKS[@]}"
echo "held=\${#JOB_LOCK_FDS[@]}"
flock -n "${free}" true && echo "free-lock-available" || echo "free-lock-held"`);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`busy=${busy}\n`));
    assert.match(r.stdout, /held=1\n/);
    assert.match(r.stdout, /free-lock-held/);
  } finally {
    holder.kill();
  }
  assert.equal(spawnSync("flock", ["-n", free, "true"]).status, 0);
});

test("hold_job_locks: a glob matching nothing holds nothing", () => {
  const dir = tmpDir();
  const r = sourced(`set -u; hold_job_locks "${dir}/none.*.lock"; echo "\${#JOB_LOCK_FDS[@]} \${#BUSY_LOCKS[@]}"`);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "0 0\n");
});

const populate = (dest) => {
  const mk = (rel, content) => {
    const p = nodePath.join(dest, rel);
    fs.mkdirSync(nodePath.dirname(p), { recursive: true });
    if (content !== undefined) fs.writeFileSync(p, content);
    else fs.mkdirSync(p, { recursive: true });
  };
  mk("node_modules/pkg/index.js", "x");
  mk("utils/logger/logs/old-run.json", "{}");
  mk("utils/logger/log.js", "old code");
  mk("utils/db/pg-pool.js", "old code");
  mk("scripts/job.sh", "old");
  mk(".env", "APP_NAME=x");
  fs.symlinkSync("/etc", nodePath.join(dest, "link"));
};

test("wipe_dest_keep_mountpoints: keeps node_modules and mountpoint dirs (same inode), empties them, removes the rest", () => {
  const dest = tmpDir();
  populate(dest);
  const ino = (rel) => fs.statSync(nodePath.join(dest, rel)).ino;
  const before = { logs: ino("utils/logger/logs"), utils: ino("utils") };
  const r = sourced(`set -u; wipe_dest_keep_mountpoints "${dest}" utils/logger/logs`);
  assert.equal(r.status, 0, r.stderr);
  const exists = (rel) => fs.existsSync(nodePath.join(dest, rel));
  assert.ok(exists("node_modules/pkg/index.js"));
  assert.equal(ino("utils/logger/logs"), before.logs);
  assert.equal(ino("utils"), before.utils);
  assert.deepEqual(fs.readdirSync(nodePath.join(dest, "utils/logger/logs")), []);
  assert.deepEqual(fs.readdirSync(nodePath.join(dest, "utils")), ["logger"]);
  assert.deepEqual(fs.readdirSync(nodePath.join(dest, "utils/logger")), ["logs"]);
  for (const gone of ["scripts", ".env", "link", "utils/db"]) assert.ok(!exists(gone), gone);
  assert.ok(fs.existsSync("/etc"), "a symlink is removed, never followed");
});

test("wipe_dest_keep_mountpoints: with no mountpoints, removes all but node_modules (set -u safe)", () => {
  const dest = tmpDir();
  populate(dest);
  const r = sourced(`set -u; wipe_dest_keep_mountpoints "${dest}"`);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(fs.readdirSync(dest), ["node_modules"]);
});

test("wipe_dest_keep_mountpoints: creates a missing mountpoint dir", () => {
  const dest = tmpDir();
  const r = sourced(`wipe_dest_keep_mountpoints "${dest}" utils/logger/logs`);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.statSync(nodePath.join(dest, "utils/logger/logs")).isDirectory());
});

// End to end: the real script, in a clean throwaway repo, refuses before it
// touches DEST (past the guard it would need root; it never gets there).
test("build-release.sh refuses while a job container uses DEST, naming it", () => {
  const repo = tmpDir();
  const app = `reltest${process.pid}`;
  const fixed = SCRIPT_TEXT.match(/^DEST="(\/opt\/apps\/[A-Za-z0-9_.-]+)"$/m);
  const dest = fixed ? fixed[1] : `/opt/apps/${app}`;
  const existedBefore = fs.existsSync(dest);
  const mtimeBefore = existedBefore ? fs.statSync(dest).mtimeMs : null;
  fs.copyFileSync(SCRIPT, nodePath.join(repo, "build-release.sh"));
  fs.writeFileSync(nodePath.join(repo, ".env"), `APP_NAME=${app}\n`);
  fs.writeFileSync(nodePath.join(repo, ".gitignore"), ".env\n");
  const git = (...a) => spawnSync("git", ["-C", repo, ...a], { encoding: "utf8" });
  git("init", "-q");
  git("add", "-A");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "t");
  const docker = fakeDocker(repo, [`/${app}-app-run-9\tapp:svc\t${dest}`]);
  fs.writeFileSync(nodePath.join(repo, ".git/info/exclude"), "fake-docker\n");

  const r = spawnSync("bash", [nodePath.join(repo, "build-release.sh")], {
    encoding: "utf8",
    env: { ...process.env, DOCKER: docker, SUDO: "" },
  });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.ok(
    r.stdout.includes(`Running containers using ${dest}:\n    ${app}-app-run-9 (app:svc)`),
    r.stdout
  );
  assert.match(r.stdout, /refusing to release/);
  assert.match(r.stdout, /--allow-running/);
  assert.equal(fs.existsSync(dest), existedBefore, "DEST must not be touched");
  if (existedBefore) assert.equal(fs.statSync(dest).mtimeMs, mtimeBefore);
});
