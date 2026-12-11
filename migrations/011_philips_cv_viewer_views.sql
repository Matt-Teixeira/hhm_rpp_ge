-- 011_philips_cv_viewer_views.sql
-- Philips CV-6 contract views (hhm_rpp_philips PLAN-PHILIPS-CV-INSIGHTS.md §11, Q59-Q67 AGREED 2026-12-11;
-- Q25: the api views come with the viewer). Views only: no table, no column, no grant, nothing the
-- PHILIPS_CV stage reads or writes. New names, so nothing is dropped. They read only insight.philips_cv_*:
-- no log.*, public.* or GE object. The internal viewer (reports sme_reports/philips_cv) reads them as
-- avantehs_admin, as GE CV, so there is no grant.
--
-- PHI / identifiers (§11.3, Q61): no view selects event_hash, source_id or source_capture_datetime; the
-- tube / generator serial hashes and the X-ray unit hashes never leave insight: they become per-system
-- ordinals ("tube 1", "generator 1", "unit 1"), numbered by first device time seen (ties: by the hash).
-- Every other text is a reviewed label, a closed-vocabulary dim, or an allow-listed procedure name (Q23, Q35).
-- Device wall-clock days and times throughout (Q45); no clock table.
--
-- coverage_v, capabilities_v and inventory_v are hhm_rpp_philips insight/philips_cv/derived_sql.js
-- (COVERAGE_SQL, CAPABILITIES_SQL, INVENTORY_SQL) with the parameters and ORDER BY taken out; inventory_v
-- also replaces serial values by ordinals. A filter on system_id reaches every PARTITION BY system_id.
--
-- Apply ONLY through migrations/run.js.

-- 1. Daily rows, as stored, without pcv.inventory (its values are in inventory_v) and with each tube-counter
--    dim's unit hash replaced by the unit's ordinal: '<hash>/<Counter>' -> 'unit <n>/<Counter>'. A tube-counter
--    dim of any other shape gives a NULL dim (fail closed; the writer's check_fact prevents it today).
--    Ordinals are per snapshot: data that surfaces an earlier first device time renumbers them.
CREATE VIEW api.philips_cv_daily_v AS
WITH u AS (
  SELECT d.system_id, split_part(d.dim, '/', 1) AS unit, min(d.first_at) AS first_at
  FROM insight.philips_cv_daily d
  WHERE d.metric_key = 'pcv.tube_counter'
  GROUP BY 1, 2),
o AS (
  SELECT u.system_id, u.unit, row_number() OVER (PARTITION BY u.system_id ORDER BY u.first_at, u.unit) AS ordinal
  FROM u)
SELECT d.system_id,
       d.local_day,
       d.metric_key,
       CASE WHEN d.metric_key <> 'pcv.tube_counter' THEN d.dim
            WHEN d.dim ~ '^[0-9a-f]{10}/[A-Za-z]+$' THEN 'unit ' || o.ordinal || '/' || split_part(d.dim, '/', 2) END AS dim,
       d.n,
       d.value_sum,
       d.value_min,
       d.value_max,
       d.value_last,
       d.first_at,
       d.last_at
FROM insight.philips_cv_daily d
LEFT JOIN o ON d.metric_key = 'pcv.tube_counter' AND o.system_id = d.system_id AND o.unit = split_part(d.dim, '/', 1)
WHERE d.metric_key <> 'pcv.inventory';
COMMENT ON VIEW api.philips_cv_daily_v IS
  'Philips CV daily rows per system, device wall-clock day, metric and dim (insight.philips_cv_daily), without pcv.inventory (see philips_cv_inventory_v). Tube-counter dims are ''unit <n>/<Counter>'': n numbers the system''s X-ray units by first device time seen (per snapshot; not the same numbering as inventory''s tube <n>). first_at / last_at are device wall-clock times.';

-- 2. Codes: the fleet-wide code table, with reviewed labels or '<group> code <n>' (Q35).
CREATE VIEW api.philips_cv_codes_v AS
SELECT c.code_key,
       c.category,
       c.viewer_group,
       c.error_type,
       c.label,
       c.label_reviewed,
       c.n,
       c.systems,
       c.first_seen,
       c.last_seen,
       c.rule_version
FROM insight.philips_cv_codes c;
COMMENT ON VIEW api.philips_cv_codes_v IS
  'Philips CV codes seen in the fleet: Philips category, viewer group, error type, label (reviewed, else ''<group> code <n>''), counts and first / last device time seen.';

-- 3. Capabilities: which metrics a system reports, first and last device day, days and rows (CAPABILITIES_SQL).
CREATE VIEW api.philips_cv_capabilities_v AS
SELECT d.system_id,
       d.metric_key,
       min(d.local_day)::text AS first_day,
       max(d.local_day)::text AS last_day,
       count(DISTINCT d.local_day)::int AS days,
       sum(d.n)::bigint AS n
FROM insight.philips_cv_daily d
GROUP BY 1, 2;
COMMENT ON VIEW api.philips_cv_capabilities_v IS
  'Philips CV metrics per system: first / last device day, days with the metric, and its rows (CAPABILITIES_SQL).';

-- 4. Coverage per system and device day (COVERAGE_SQL, Q41): the union of the day's export spans. no_data =
--    0 s (never a quiet day), full = 86,400 s and the device has logged past the day, else partial. Every
--    day from a system's first to its last covered day is listed. With the day's accuracy (philips_cv_days).
--    Same rows as COVERAGE_SQL; local_day is a date here (COVERAGE_SQL returns text), as in daily_v. The spans
--    table is read in two places, not through a shared CTE, so a system_id filter reaches its index.
CREATE VIEW api.philips_cv_coverage_v AS
WITH d AS (
  SELECT s.system_id, g::date AS day, greatest(s.lo, g) AS a, least(s.hi, g + interval '1 day' - interval '1 second') AS b
  FROM insight.philips_cv_export_spans s
  CROSS JOIN LATERAL generate_series(date_trunc('day', s.lo), date_trunc('day', s.hi), interval '1 day') AS g),
o AS (
  SELECT d.*, max(d.b) OVER (PARTITION BY d.system_id, d.day ORDER BY d.a, d.b ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS prev_b
  FROM d),
i AS (
  SELECT o.*, sum(CASE WHEN o.prev_b IS NULL OR o.a > o.prev_b + interval '1 second' THEN 1 ELSE 0 END)
                OVER (PARTITION BY o.system_id, o.day ORDER BY o.a, o.b ROWS UNBOUNDED PRECEDING) AS island
  FROM o),
u AS (SELECT i.system_id, i.day, i.island, min(i.a) AS a, max(i.b) AS b FROM i GROUP BY 1, 2, 3),
c AS (SELECT u.system_id, u.day, count(*)::int AS intervals, sum(extract(epoch FROM u.b - u.a)::int + 1)::int AS covered FROM u GROUP BY 1, 2),
cal AS (SELECT c.system_id, generate_series(min(c.day), max(c.day), interval '1 day')::date AS day FROM c GROUP BY 1),
mx AS (SELECT s.system_id, max(s.hi) AS hi FROM insight.philips_cv_export_spans s GROUP BY 1)
SELECT cal.system_id,
       cal.day AS local_day,
       coalesce(c.covered, 0) AS covered_seconds,
       coalesce(c.intervals, 0) AS intervals,
       CASE WHEN c.covered IS NULL THEN 'no_data' WHEN c.covered >= 86400 AND mx.hi >= cal.day + 1 THEN 'full' ELSE 'partial' END AS state,
       dy.n_exact,
       dy.n_resolved,
       dy.n_added,
       dy.n_split,
       dy.n_edge,
       coalesce(dy.frozen, false) AS frozen
FROM cal
JOIN mx ON mx.system_id = cal.system_id
LEFT JOIN c ON c.system_id = cal.system_id AND c.day = cal.day
LEFT JOIN insight.philips_cv_days dy ON dy.system_id = cal.system_id AND dy.local_day = cal.day;
COMMENT ON VIEW api.philips_cv_coverage_v IS
  'Philips CV coverage per system and device day (COVERAGE_SQL; local_day as a date): seconds covered by the day''s exports, state no_data / partial / full (full = 86,400 s and the device logged past the day), and the day''s seconds per counting status (exact, resolved, added; split and edge are lower bounds). A no_data day is never a quiet day.';

-- 5. Inventory per system, field and value (INVENTORY_SQL): first / last device time seen, facts, current.
--    tube_serial / generator_serial values become 'tube <n>' / 'generator <n>' (Q61); tube_type and
--    sw_version pass through. Only those four fields are read: a dim of any other shape is left out (fail
--    closed; the writer's check_fact prevents it today). Ordinals are per snapshot, as in daily_v.
CREATE VIEW api.philips_cv_inventory_v AS
WITH v AS (
  SELECT d.system_id, split_part(d.dim, '=', 1) AS field, substr(d.dim, strpos(d.dim, '=') + 1) AS value,
         min(d.first_at) AS first_seen, max(d.last_at) AS last_seen, sum(d.n)::bigint AS n
  FROM insight.philips_cv_daily d
  WHERE d.metric_key = 'pcv.inventory' AND split_part(d.dim, '=', 1) IN ('tube_type', 'tube_serial', 'generator_serial', 'sw_version')
  GROUP BY 1, 2, 3),
c AS (
  SELECT v.*,
         CASE WHEN v.field = 'sw_version' THEN v.last_seen = max(v.last_seen) OVER (PARTITION BY v.system_id, v.field)
              ELSE v.last_seen::date = max(v.last_seen::date) OVER (PARTITION BY v.system_id, v.field) END AS current,
         row_number() OVER (PARTITION BY v.system_id, v.field ORDER BY v.first_seen, v.value) AS ordinal
  FROM v)
SELECT c.system_id,
       c.field,
       CASE WHEN c.field IN ('tube_type', 'sw_version') THEN c.value
            WHEN c.field = 'tube_serial' THEN 'tube ' || c.ordinal
            WHEN c.field = 'generator_serial' THEN 'generator ' || c.ordinal END AS value,
       c.ordinal::int AS ordinal,
       to_char(c.first_seen, 'YYYY-MM-DD"T"HH24:MI:SS') AS first_seen,
       to_char(c.last_seen, 'YYYY-MM-DD"T"HH24:MI:SS') AS last_seen,
       c.n,
       c.current
FROM c;
COMMENT ON VIEW api.philips_cv_inventory_v IS
  'Philips CV inventory per system: field (tube_type, tube_serial, generator_serial, sw_version), value, ordinal by first seen, first / last device time seen, facts, current. Serials are never shown: their value is ''tube <n>'' / ''generator <n>'' (the ordinal, by first seen, per snapshot). current: hardware seen on the field''s last day; sw_version at its latest observation.';
