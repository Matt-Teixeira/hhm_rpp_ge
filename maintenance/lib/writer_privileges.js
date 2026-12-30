"use strict";
// insight_writer's privileges: what they must be, what they are, and the
// GRANT / REVOKE statements between the two (pg_manage_v2 runbook C.2 item 66).
//
// Expected = the GRANT/REVOKE ... insight_writer statements of every APPLIED
// migration (insight.schema_migrations, checksums checked against the files),
// in order, minus objects a later applied migration dropped
//   + SELECT on each source table the stages read (SOURCES) that exists here,
//     USAGE on those tables' schemas
//   + CONNECT on the current database.
// Why from the files: a seeded server gets schema_migrations rows but no
// privileges (the seed dumps --no-privileges), and run.js skips applied
// versions, so their GRANTs never run when insight_writer comes after the
// seed. Reading them from the files keeps one source of truth: a new
// migration's GRANTs are expected as soon as it is applied.
//
// Managed scope (apply GRANTs what is missing and REVOKEs what is extra):
// tables/sequences in schema insight, the source tables, schemas insight /
// log / public, the current database. A direct privilege anywhere else is
// OUTSIDE: reported, never changed (apply refuses).
//
// No DB access at require time; the SQL helpers take a pg-promise
// connection. Tests: test/writer_privileges.test.js (no DB).

const ROLE = "insight_writer";

// Every table outside schema insight that an insight stage reads (2026-12-22).
const SOURCES = [
  { table: "log.ge_ct_gesys", reader: "GE CT (insight/)" },
  { table: "log.ge_cv_syserror", reader: "GE CV (insight/cv)" },
  { table: "log.ge_mri_gesys", reader: "GE MRI (insight/mri)" },
  { table: "log.philips_cv_eventlog", reader: "Philips CV (hhm_rpp_philips insight/philips_cv)" },
  { table: "public.logfile_event_history_metadata", reader: "Philips CV (software version)" },
  { table: "public.systems", reader: "Philips CV (system/site names)" },
  { table: "public.sites", reader: "Philips CV (system/site names)" },
];
const MANAGED_SCHEMAS = ["insight", "log", "public"];

const fail = (msg) => { const e = new Error(msg); e.safeguard = true; return e; };

// ------------------------------------------------------------ parsing
const QUALIFIED = /^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/;
const BARE = /^[a-z_][a-z0-9_]*$/;
const PRIVS = {
  table: ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER", "MAINTAIN"],
  sequence: ["USAGE", "SELECT", "UPDATE"],
  schema: ["USAGE", "CREATE"],
  database: ["CONNECT", "CREATE", "TEMPORARY"],
};

const key = (kind, object, priv) => `${kind} ${object} ${priv}`;

function stripComments(sql) {
  return sql.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\n]*/g, " ");
}

function splitList(s) {
  return s.split(",").map((x) => x.trim()).filter(Boolean);
}

function kindOf(word) {
  const w = (word || "TABLE").toUpperCase();
  return { TABLE: "table", SEQUENCE: "sequence", SCHEMA: "schema", DATABASE: "database" }[w];
}

function checkObject(kind, object, where) {
  const ok = kind === "table" || kind === "sequence" ? QUALIFIED.test(object) : BARE.test(object);
  if (!ok) throw fail(`${where}: unsupported object name '${object}' for ${kind} (schema-qualified, lower case, unquoted)`);
}

function checkPrivs(kind, privs, where) {
  for (const p of privs) {
    if (!PRIVS[kind].includes(p)) throw fail(`${where}: unsupported privilege '${p}' on ${kind} (list privileges explicitly; ALL is not supported)`);
  }
}

// The insight_writer-relevant operations of one migration's SQL, in order:
// { op: "grant" | "revoke" | "drop", kind, objects, privs }.
function parseWriterOps(sql, where = "sql") {
  const ops = [];
  for (const raw of stripComments(sql).split(";")) {
    const st = raw.replace(/\s+/g, " ").trim();
    if (!st) continue;
    let m;
    if ((m = /^GRANT (.+?) ON (?:(TABLE|SEQUENCE|SCHEMA|DATABASE) )?(.+?) TO (.+?)( WITH GRANT OPTION)?$/i.exec(st))) {
      if (!splitList(m[4]).map((g) => g.toLowerCase()).includes(ROLE)) continue;
      if (/^ALL /i.test(m[3])) throw fail(`${where}: GRANT ... ON ALL ... IN SCHEMA is not supported; name the objects`);
      if (m[5]) throw fail(`${where}: insight_writer must not get WITH GRANT OPTION`);
      const kind = kindOf(m[2]);
      const privs = splitList(m[1]).map((p) => p.toUpperCase());
      const objects = splitList(m[3]);
      checkPrivs(kind, privs, where);
      objects.forEach((o) => checkObject(kind, o, where));
      ops.push({ op: "grant", kind, objects, privs });
    } else if ((m = /^REVOKE (?:GRANT OPTION FOR )?(.+?) ON (?:(TABLE|SEQUENCE|SCHEMA|DATABASE) )?(.+?) FROM (.+?)(?: (?:CASCADE|RESTRICT))?$/i.exec(st))) {
      if (!splitList(m[4]).map((g) => g.toLowerCase()).includes(ROLE)) continue;
      const kind = kindOf(m[2]);
      const privs = splitList(m[1]).map((p) => p.toUpperCase());
      const objects = splitList(m[3]);
      checkPrivs(kind, privs, where);
      objects.forEach((o) => checkObject(kind, o, where));
      ops.push({ op: "revoke", kind, objects, privs });
    } else if ((m = /^DROP (TABLE|VIEW|MATERIALIZED VIEW|FOREIGN TABLE|SEQUENCE) (?:IF EXISTS )?(.+?)(?: (?:CASCADE|RESTRICT))?$/i.exec(st))) {
      ops.push({ op: "drop", kind: m[1].toUpperCase() === "SEQUENCE" ? "sequence" : "table", objects: splitList(m[2]) });
    } else if ((m = /^DROP SCHEMA (?:IF EXISTS )?(.+?)(?: (?:CASCADE|RESTRICT))?$/i.exec(st))) {
      ops.push({ op: "drop", kind: "schema", objects: splitList(m[1]) });
    }
  }
  return ops;
}

// Map key -> { kind, object, priv, from } for the first `applied` migrations.
function expectedFromMigrations(migs, applied) {
  const exp = new Map();
  for (const m of migs.filter((x) => x.version <= applied)) {
    const from = String(m.version).padStart(3, "0");
    for (const o of parseWriterOps(m.upSql, m.upFile)) {
      for (const obj of o.objects) {
        if (o.op === "drop") {
          for (const [k, v] of exp) {
            if (v.object === obj || (o.kind === "schema" && v.object.startsWith(`${obj}.`))) exp.delete(k);
          }
          continue;
        }
        for (const priv of o.privs) {
          if (o.op === "grant") exp.set(key(o.kind, obj, priv), { kind: o.kind, object: obj, priv, from });
          else exp.delete(key(o.kind, obj, priv));
        }
      }
    }
  }
  return exp;
}

// The full expected set. present = Set of the SOURCES tables that exist here.
function expectedPrivileges({ migs, applied, database, presentSources }) {
  const exp = expectedFromMigrations(migs, applied);
  for (const s of SOURCES) {
    if (!presentSources.has(s.table)) continue;
    exp.set(key("table", s.table, "SELECT"), { kind: "table", object: s.table, priv: "SELECT", from: "sources" });
    const schema = s.table.split(".")[0];
    exp.set(key("schema", schema, "USAGE"), { kind: "schema", object: schema, priv: "USAGE", from: "sources" });
  }
  exp.set(key("database", database, "CONNECT"), { kind: "database", object: database, priv: "CONNECT", from: "login" });
  return exp;
}

// ------------------------------------------------------------ comparing
function inScope(e, { database, presentSources }) {
  if (e.kind === "table" || e.kind === "sequence") return e.object.startsWith("insight.") || (e.kind === "table" && presentSources.has(e.object));
  if (e.kind === "schema") return MANAGED_SCHEMAS.includes(e.object);
  if (e.kind === "database") return e.object === database;
  return false; // columns, functions, memberships, default ACLs
}

// current: rows { kind, object, priv, grantable } (direct grants to the role).
// existing: Set of the expected objects that exist (insight tables/sequences, schemas).
function diffPrivileges({ expected, current, existing, database, presentSources }) {
  const cur = new Map(current.map((r) => [key(r.kind, r.object, r.priv), r]));
  const missing = [];
  const absent = new Set();
  for (const [k, e] of expected) {
    if (e.kind !== "database" && !existing.has(e.object)) { absent.add(e.object); continue; }
    if (!cur.has(k)) missing.push(e);
  }
  const extra = [];
  const grantOption = [];
  const outside = [];
  for (const [k, r] of cur) {
    if (!inScope(r, { database, presentSources })) { outside.push(r); continue; }
    if (!expected.has(k)) extra.push(r);
    else if (r.grantable) grantOption.push(r);
  }
  const order = (a, b) => (a.kind + a.object + a.priv).localeCompare(b.kind + b.object + b.priv);
  return { missing: missing.sort(order), extra: extra.sort(order), grantOption: grantOption.sort(order), outside: outside.sort(order), absent: [...absent].sort() };
}

const clean = (d) => !d.missing.length && !d.extra.length && !d.grantOption.length && !d.outside.length && !d.absent.length;

// ------------------------------------------------------------ statements
const quoteIdent = (s) => `"${String(s).replace(/"/g, '""')}"`;
const onClause = (kind, object) => (kind === "database" ? `DATABASE ${quoteIdent(object)}` : `${kind.toUpperCase()} ${object}`);

function group(list) {
  const g = new Map();
  for (const e of list) {
    const k = `${e.kind}\u0000${e.object}`;
    if (!g.has(k)) g.set(k, { kind: e.kind, object: e.object, privs: [] });
    g.get(k).privs.push(e.priv);
  }
  return [...g.values()];
}

// GRANT what is missing, REVOKE what is extra in scope. Never touches OUTSIDE.
function planStatements(diff) {
  const out = [];
  for (const g of group(diff.missing)) out.push(`GRANT ${g.privs.join(", ")} ON ${onClause(g.kind, g.object)} TO ${ROLE}`);
  for (const g of group(diff.grantOption)) out.push(`REVOKE GRANT OPTION FOR ${g.privs.join(", ")} ON ${onClause(g.kind, g.object)} FROM ${ROLE}`);
  for (const g of group(diff.extra)) out.push(`REVOKE ${g.privs.join(", ")} ON ${onClause(g.kind, g.object)} FROM ${ROLE}`);
  return out;
}

// ------------------------------------------------------------ catalog SQL
// Direct privileges of $1 anywhere in this database (plus database-level ACLs).
const CURRENT_SQL = `
  WITH r AS (SELECT oid FROM pg_roles WHERE rolname = $1)
  SELECT CASE WHEN c.relkind = 'S' THEN 'sequence' ELSE 'table' END AS kind, n.nspname || '.' || c.relname AS object,
         a.privilege_type AS priv, a.is_grantable AS grantable
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace CROSS JOIN LATERAL aclexplode(c.relacl) a
  WHERE a.grantee = (SELECT oid FROM r)
  UNION ALL
  SELECT 'column', n.nspname || '.' || c.relname || '.' || att.attname, a.privilege_type, a.is_grantable
  FROM pg_attribute att JOIN pg_class c ON c.oid = att.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
  CROSS JOIN LATERAL aclexplode(att.attacl) a
  WHERE a.grantee = (SELECT oid FROM r) AND NOT att.attisdropped
  UNION ALL
  SELECT 'schema', n.nspname, a.privilege_type, a.is_grantable
  FROM pg_namespace n CROSS JOIN LATERAL aclexplode(n.nspacl) a WHERE a.grantee = (SELECT oid FROM r)
  UNION ALL
  SELECT 'database', d.datname, a.privilege_type, a.is_grantable
  FROM pg_database d CROSS JOIN LATERAL aclexplode(d.datacl) a WHERE a.grantee = (SELECT oid FROM r)
  UNION ALL
  SELECT 'function', p.oid::regprocedure::text, a.privilege_type, a.is_grantable
  FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) a WHERE a.grantee = (SELECT oid FROM r)
  UNION ALL
  SELECT 'member of', g.rolname, 'MEMBER', m.admin_option
  FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid WHERE m.member = (SELECT oid FROM r)
  UNION ALL
  SELECT 'default acl', pg_get_userbyid(d.defaclrole) || ' ' || d.defaclobjtype::text, a.privilege_type, a.is_grantable
  FROM pg_default_acl d CROSS JOIN LATERAL aclexplode(d.defaclacl) a WHERE a.grantee = (SELECT oid FROM r)`;

// Effective write/DDL privileges outside insight (direct, via PUBLIC or any
// route), as create_insight_writer.js has always checked. Must be empty.
const UNEXPECTED_EFFECTIVE_SQL = `
  WITH rels AS (
    SELECT c.oid, n.nspname, c.relname, c.relkind
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r','p','v','m','f','S')
      AND n.nspname NOT IN ('pg_catalog','information_schema','insight') AND n.nspname !~ '^pg_(toast|temp)'
  ), privs AS (
    SELECT r.nspname || '.' || r.relname AS obj, p.priv
    FROM rels r
    CROSS JOIN unnest(CASE WHEN r.relkind = 'S' THEN ARRAY['USAGE','UPDATE']
                           ELSE ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'] END) AS p(priv)
    WHERE CASE WHEN r.relkind = 'S' THEN has_sequence_privilege($1, r.oid, p.priv)
               ELSE has_table_privilege($1, r.oid, p.priv) END
  )
  SELECT obj, priv FROM privs
  WHERE NOT (priv = 'SELECT' AND obj = ANY($2::text[]))
  UNION ALL
  SELECT 'schema ' || nspname, 'CREATE' FROM pg_namespace
  WHERE has_schema_privilege($1, oid, 'CREATE') AND nspname NOT IN ('pg_catalog','information_schema') AND nspname !~ '^pg_(toast|temp)'
  ORDER BY 1, 2`;

// SECURITY DEFINER functions run with their owner's rights: EXECUTE on one
// could let the role write outside insight. Must be empty.
const DEFINER_FUNCS_SQL = `
  SELECT n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS fn,
         pg_get_userbyid(p.proowner) AS owner
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE p.prosecdef AND has_function_privilege($1, p.oid, 'EXECUTE')
    AND n.nspname NOT IN ('pg_catalog', 'information_schema')
  ORDER BY 1`;

// The statement statistics setting a session must have before it runs any
// GRANT / REVOKE / CREATE ROLE (pg_stat_statements must not record them).
// Only a superuser may set it: anyone else is refused at connect.
const TRACK_UTILITY_OPTION = "-c pg_stat_statements.track_utility=off";
async function assertTrackUtilityOff(c) {
  const r = await c.one("SELECT current_setting('pg_stat_statements.track_utility', true) AS v");
  if (r.v !== "off") throw fail(`pg_stat_statements.track_utility is '${r.v}' in this session, expected 'off': refusing to run GRANT / REVOKE / CREATE ROLE`);
}

// Does schema.relation exist? By catalog name, not to_regclass(): that
// needs USAGE on the schema, which a verifying role may not have.
const REL_EXISTS = (expr) => `EXISTS (SELECT 1 FROM pg_class rc JOIN pg_namespace rn ON rn.oid = rc.relnamespace
  WHERE rn.nspname = split_part(${expr}, '.', 1) AND rc.relname = split_part(${expr}, '.', 2))`;

// Read everything and compare. c: a connection or transaction.
// migs: loadMigrations(); checkApplied: migrations/lib/files.js checkApplied.
// The SOURCES tables that exist here, in SOURCES order.
async function presentSourceTables(c) {
  const src = await c.any(`SELECT t, ${REL_EXISTS("t")} AS x FROM unnest($1::text[]) t`, [SOURCES.map((s) => s.table)]);
  return src.filter((r) => r.x).map((r) => r.t);
}

async function evaluate(c, { migs, checkApplied, role = ROLE }) {
  const db = (await c.one("SELECT current_database() AS d")).d;
  const roleExists = (await c.one("SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1) AS x", [role])).x;
  const st = await c.one(`SELECT to_regnamespace('insight') IS NOT NULL AS has_schema,
                                 ${REL_EXISTS("'insight.schema_migrations'")} AS has_table`);
  if (st.has_schema && !st.has_table) throw fail("schema insight exists but insight.schema_migrations does not: unknown state, refusing");
  const who = (await c.one("SELECT current_user AS u")).u;
  let rows = [];
  if (st.has_table) {
    try {
      rows = await c.any("SELECT version, name, checksum, down_checksum FROM insight.schema_migrations ORDER BY version");
    } catch (e) {
      if (e.code === "42501") {
        throw fail(`cannot read insight.schema_migrations as ${who}, so the expected set is unknown (role ${role} ${roleExists ? "exists" : "does not exist"}): run as the insight schema owner (runbook 4.2.1 insight_admin)`);
      }
      throw e;
    }
  }
  const applied = checkApplied(rows, migs);
  const presentSources = new Set(await presentSourceTables(c));
  const absentSources = SOURCES.map((s) => s.table).filter((t) => !presentSources.has(t));
  const expected = expectedPrivileges({ migs, applied, database: db, presentSources });
  const objs = [...new Set([...expected.values()].filter((e) => e.kind !== "database").map((e) => `${e.kind}:${e.object}`))];
  const ex = objs.length
    ? await c.any(`SELECT o, CASE WHEN split_part(o, ':', 1) = 'schema' THEN to_regnamespace(split_part(o, ':', 2)) IS NOT NULL
                                  ELSE ${REL_EXISTS("split_part(o, ':', 2)")} END AS x
                   FROM unnest($1::text[]) o`, [objs])
    : [];
  const existing = new Set(ex.filter((r) => r.x).map((r) => r.o.split(":")[1]));
  const current = roleExists ? await c.any(CURRENT_SQL, [role]) : [];
  const diff = roleExists ? diffPrivileges({ expected, current, existing, database: db, presentSources }) : null;
  const effective = roleExists ? await c.any(UNEXPECTED_EFFECTIVE_SQL, [role, [...presentSources]]) : [];
  const definer = roleExists ? await c.any(DEFINER_FUNCS_SQL, [role]) : [];
  return {
    database: db, roleExists, applied, expected, presentSources, absentSources, current, diff,
    effectiveWrites: effective.filter((r) => r.priv !== "SELECT"),
    effectiveReads: effective.filter((r) => r.priv === "SELECT"),
    definer,
  };
}

// Problems that make verify fail (and apply refuse before changing anything,
// except missing/extra, which apply fixes).
function verdict(ev) {
  if (!ev.roleExists) return { ok: false, gaps: 1 };
  const d = ev.diff;
  const gaps = d.missing.length + d.extra.length + d.grantOption.length + d.outside.length + d.absent.length
    + ev.effectiveWrites.length + ev.definer.length;
  return { ok: gaps === 0, gaps };
}

// Human-readable report lines (no secrets exist in any of this).
function report(ev) {
  const lines = [];
  const fmt = (e) => `${e.priv} on ${e.kind} ${e.object}`;
  lines.push(`migrations applied: ${ev.applied ? `001..${String(ev.applied).padStart(3, "0")}` : "none"} (insight.schema_migrations)`);
  const byFrom = {};
  for (const e of ev.expected.values()) byFrom[e.from] = (byFrom[e.from] || 0) + 1;
  lines.push(`expected privileges: ${ev.expected.size} (${Object.entries(byFrom).map(([f, n]) => `${f}: ${n}`).join(", ")})`);
  for (const t of ev.absentSources) lines.push(`  NOTE source table absent here, not expected: ${t}`);
  if (!ev.roleExists) {
    lines.push(`  MISSING role ${ROLE} (create it with maintenance/create_insight_writer.js; it applies these grants)`);
    return lines;
  }
  const d = ev.diff;
  for (const e of d.missing) lines.push(`  MISSING ${fmt(e)}  (from ${e.from})`);
  for (const e of d.extra) lines.push(`  EXTRA ${fmt(e)}`);
  for (const e of d.grantOption) lines.push(`  EXTRA grant option on ${fmt(e)}`);
  for (const e of d.outside) lines.push(`  OUTSIDE ${e.priv}${e.grantable ? " (grantable)" : ""} on ${e.kind} ${e.object}  (not managed: revoke by hand)`);
  for (const o of d.absent) lines.push(`  ABSENT ${o}: an applied migration grants on it, but it does not exist`);
  for (const r of ev.effectiveWrites) lines.push(`  UNSAFE effective ${r.priv} on ${r.obj} outside insight (via PUBLIC or another route)`);
  for (const r of ev.definer) lines.push(`  UNSAFE EXECUTE on SECURITY DEFINER ${r.fn} (owner ${r.owner})`);
  if (ev.effectiveReads.length) lines.push(`  info read-only access outside the sources (PUBLIC): ${ev.effectiveReads.map((r) => r.obj).join(", ")}`);
  const have = ev.expected.size - d.missing.length - d.absent.length;
  lines.push(`present: ${have} of ${ev.expected.size} expected; ${d.extra.length + d.grantOption.length} extra in scope; ${d.outside.length} outside scope`);
  return lines;
}

// apply / create refuse before changing anything only on what the plan
// cannot fix: privileges outside the managed scope, absent objects an applied
// migration grants on, executable SECURITY DEFINER functions.
const refuseBeforePlan = (ev) => Boolean(ev.diff.outside.length || ev.diff.absent.length || ev.definer.length);

// Run the plan inside the caller's transaction. Refuses unless statement
// statistics are off for this session (checked before the first statement).
async function applyStatements(c, statements, log = () => {}) {
  await assertTrackUtilityOff(c);
  for (const s of statements) {
    await c.none(s);
    log(`  ok  ${s}`);
  }
}

module.exports = {
  ROLE, SOURCES, MANAGED_SCHEMAS, key, fail,
  parseWriterOps, expectedFromMigrations, expectedPrivileges, diffPrivileges, clean, planStatements,
  CURRENT_SQL, UNEXPECTED_EFFECTIVE_SQL, DEFINER_FUNCS_SQL, TRACK_UTILITY_OPTION, assertTrackUtilityOff,
  evaluate, presentSourceTables, verdict, report, applyStatements, refuseBeforePlan,
};
