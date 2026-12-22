"use strict";
// The migration files and their checksums, shared by migrations/run.js and
// maintenance/insight_writer_grants.js (which derives insight_writer's
// expected privileges from the GRANTs of the applied versions).
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const MIG_DIR = path.resolve(__dirname, "..");
const fail = (msg) => { const e = new Error(msg); e.safeguard = true; return e; };

function sha256(s) {
  return crypto.createHash("sha256").update(s).digest("hex");
}

function loadMigrations(dir = MIG_DIR) {
  const files = fs.readdirSync(dir).filter((f) => /^\d{3}_[a-z0-9_]+(\.down)?\.sql$/.test(f));
  const byVer = new Map();
  for (const f of files) {
    const m = /^(\d{3})_([a-z0-9_]+?)(\.down)?\.sql$/.exec(f);
    const v = parseInt(m[1], 10);
    const e = byVer.get(v) || { version: v, name: m[2] };
    if (e.name !== m[2]) throw fail(`version ${m[1]} has two names: ${e.name} / ${m[2]}`);
    e[m[3] ? "downFile" : "upFile"] = f;
    byVer.set(v, e);
  }
  const migs = [...byVer.values()].sort((a, b) => a.version - b.version);
  migs.forEach((m, i) => {
    if (m.version !== i + 1) throw fail(`migration versions must be contiguous from 001 (found ${m.version} at position ${i + 1})`);
    if (!m.upFile || !m.downFile) throw fail(`migration ${m.version} needs both ${m.version}_${m.name}.sql and .down.sql`);
    m.upSql = fs.readFileSync(path.join(dir, m.upFile), "utf8");
    m.downSql = fs.readFileSync(path.join(dir, m.downFile), "utf8");
    m.checksum = sha256(m.upSql);
    m.downChecksum = sha256(m.downSql);
  });
  return migs;
}

// insight.schema_migrations rows against the files: contiguous from 1, same
// names, unchanged checksums. Throws a safeguard error otherwise.
function checkApplied(rows, migs) {
  rows.forEach((r, i) => {
    if (r.version !== i + 1) throw fail(`insight.schema_migrations is not contiguous (row ${i + 1} is version ${r.version})`);
    const m = migs.find((x) => x.version === r.version);
    if (!m) throw fail(`version ${r.version} is applied in the DB but has no file here`);
    if (m.name !== r.name) throw fail(`version ${r.version}: DB name ${r.name} != file name ${m.name}`);
    if (m.checksum !== r.checksum) throw fail(`version ${r.version}: ${m.upFile} changed since it was applied (checksum mismatch). Write a new migration instead.`);
    if (m.downChecksum !== r.down_checksum) throw fail(`version ${r.version}: ${m.downFile} changed since it was applied (checksum mismatch)`);
  });
  return rows.length;
}

module.exports = { MIG_DIR, sha256, loadMigrations, checkApplied, fail };
