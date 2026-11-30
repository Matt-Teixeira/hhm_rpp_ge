-- 010_philips_cv_schema.sql
-- Philips CV insights schema (hhm_rpp_philips PLAN-PHILIPS-CV-INSIGHTS.md §8.2; counting rule §8.4,
-- Q36-Q38). New objects only: no CT, CV or MRI table, view, column or grant changes. Philips CV shares
-- insight.metric_catalog (keys pcv.*), and later insight.finding_catalog, insight.findings and
-- insight.job_state. Unlike GE CV / MRI, this migration WRITES the 17 pcv.* metric_catalog rows (Q26:
-- one writer, reviewed version changes); the extract only checks them against its registry.
--
-- Order (§8.3): GE CT's three catalog verifiers must select CT's rows positively (C1-Philips,
-- PHILIPS_AWARE) before these rows exist; migrations/run.js refuses 010 otherwise.
--
-- No text column anywhere (Q6, §8.6): no description, memo or attrs. No api views yet (CV-6, Q25).
-- Source: log.philips_cv_eventlog and public.logfile_event_history_metadata, read by the extract, not
-- referenced here (no FK, no view; the grants on them are run separately by the owner).
--
-- Apply ONLY through migrations/run.js.

-- 1. Facts: one row per counted occurrence x metric x dim (§8.4). An event's identity is event_hash
--    (sha256 of its normalised fields; the extract never stores the fields). occurrence numbers the
--    repeats of one identity in one second (1 .. count). status = how the count of that second was
--    established (§8.4, Q36). A system-day's facts are rebuilt by the extract (Q37), diffed against
--    the stored rows. host_local is in the key because a unique key on a partitioned table must
--    contain the partition column.
CREATE SEQUENCE insight.philips_cv_facts_id_seq AS bigint;

CREATE TABLE insight.philips_cv_facts (
  id                      bigint      NOT NULL DEFAULT nextval('insight.philips_cv_facts_id_seq'),
  system_id               text        NOT NULL,
  host_local              timestamp   NOT NULL,     -- device wall clock = host_date + host_time
  event_hash              bytea       NOT NULL CHECK (octet_length(event_hash) = 32),
  occurrence              integer     NOT NULL CHECK (occurrence >= 1),
  metric_key              text        NOT NULL REFERENCES insight.metric_catalog (metric_key),
  dim                     text        NOT NULL DEFAULT '',
  code_key                text        NOT NULL,     -- technical_event_id, or os:<source> for uncoded rows
  error_type              text        CHECK (error_type IN ('Error','Warning','Information')),
  value_num               double precision,
  status                  text        NOT NULL CHECK (status IN ('exact','resolved','added','split','edge')),
  rule_version            integer     NOT NULL CHECK (rule_version > 0),
  source_id               bigint      NOT NULL,     -- log.philips_cv_eventlog.id of a row of the view it came from (no FK)
  source_capture_datetime timestamptz NOT NULL,     -- with source_id = that table's primary key
  extracted_at            timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id, host_local),
  CONSTRAINT philips_cv_facts_key UNIQUE (system_id, host_local, event_hash, occurrence, metric_key, dim),
  CONSTRAINT philips_cv_facts_pcv_metric CHECK (metric_key LIKE 'pcv.%')
) PARTITION BY RANGE (host_local);
ALTER SEQUENCE insight.philips_cv_facts_id_seq OWNED BY insight.philips_cv_facts.id;
CREATE INDEX philips_cv_facts_sys_metric_local_idx ON insight.philips_cv_facts (system_id, metric_key, host_local);
COMMENT ON TABLE insight.philips_cv_facts IS
  'Philips CV: one row per counted occurrence x metric x dim of a log.philips_cv_eventlog event (PLAN-PHILIPS-CV-INSIGHTS.md §8.4). A system-day is rebuilt from all its source views when a new export touches it. Monthly partitions on host_local (device wall clock) 2026-05 through 2028-12; later months come by migration. No text column.';
COMMENT ON COLUMN insight.philips_cv_facts.event_hash IS
  'sha256 of the normalised event fields (§8.4). Internal identity only: never shown, never in an api view, never a key outside the extract.';
COMMENT ON COLUMN insight.philips_cv_facts.status IS
  'How the count of this second was established (§8.4, Q36): exact, resolved (largest of nested views), added (non-nested whole views summed: may overcount), split / edge (a lower bound).';

-- Partitions 2026-05 (history start, Q11, Q28) to 2028-12. Bounds are device wall-clock times. No
-- default partition: a fact outside the range is skipped and counted by the extract.
CREATE TABLE insight.philips_cv_facts_2026_05 PARTITION OF insight.philips_cv_facts
  FOR VALUES FROM ('2026-05-01 00:00:00') TO ('2026-06-01 00:00:00');
CREATE TABLE insight.philips_cv_facts_2026_06 PARTITION OF insight.philips_cv_facts
  FOR VALUES FROM ('2026-06-01 00:00:00') TO ('2026-07-01 00:00:00');
CREATE TABLE insight.philips_cv_facts_2026_07 PARTITION OF insight.philips_cv_facts
  FOR VALUES FROM ('2026-07-01 00:00:00') TO ('2026-08-01 00:00:00');
CREATE TABLE insight.philips_cv_facts_2026_08 PARTITION OF insight.philips_cv_facts
  FOR VALUES FROM ('2026-08-01 00:00:00') TO ('2026-09-01 00:00:00');
CREATE TABLE insight.philips_cv_facts_2026_09 PARTITION OF insight.philips_cv_facts
  FOR VALUES FROM ('2026-09-01 00:00:00') TO ('2026-10-01 00:00:00');
CREATE TABLE insight.philips_cv_facts_2026_10 PARTITION OF insight.philips_cv_facts
  FOR VALUES FROM ('2026-10-01 00:00:00') TO ('2026-11-01 00:00:00');
CREATE TABLE insight.philips_cv_facts_2026_11 PARTITION OF insight.philips_cv_facts
  FOR VALUES FROM ('2026-11-01 00:00:00') TO ('2026-12-01 00:00:00');
CREATE TABLE insight.philips_cv_facts_2026_12 PARTITION OF insight.philips_cv_facts
  FOR VALUES FROM ('2026-12-01 00:00:00') TO ('2027-01-01 00:00:00');
CREATE TABLE insight.philips_cv_facts_2027_01 PARTITION OF insight.philips_cv_facts
  FOR VALUES FROM ('2027-01-01 00:00:00') TO ('2027-02-01 00:00:00');
CREATE TABLE insight.philips_cv_facts_2027_02 PARTITION OF insight.philips_cv_facts
  FOR VALUES FROM ('2027-02-01 00:00:00') TO ('2027-03-01 00:00:00');
CREATE TABLE insight.philips_cv_facts_2027_03 PARTITION OF insight.philips_cv_facts
  FOR VALUES FROM ('2027-03-01 00:00:00') TO ('2027-04-01 00:00:00');
CREATE TABLE insight.philips_cv_facts_2027_04 PARTITION OF insight.philips_cv_facts
  FOR VALUES FROM ('2027-04-01 00:00:00') TO ('2027-05-01 00:00:00');
CREATE TABLE insight.philips_cv_facts_2027_05 PARTITION OF insight.philips_cv_facts
  FOR VALUES FROM ('2027-05-01 00:00:00') TO ('2027-06-01 00:00:00');
CREATE TABLE insight.philips_cv_facts_2027_06 PARTITION OF insight.philips_cv_facts
  FOR VALUES FROM ('2027-06-01 00:00:00') TO ('2027-07-01 00:00:00');
CREATE TABLE insight.philips_cv_facts_2027_07 PARTITION OF insight.philips_cv_facts
  FOR VALUES FROM ('2027-07-01 00:00:00') TO ('2027-08-01 00:00:00');
CREATE TABLE insight.philips_cv_facts_2027_08 PARTITION OF insight.philips_cv_facts
  FOR VALUES FROM ('2027-08-01 00:00:00') TO ('2027-09-01 00:00:00');
CREATE TABLE insight.philips_cv_facts_2027_09 PARTITION OF insight.philips_cv_facts
  FOR VALUES FROM ('2027-09-01 00:00:00') TO ('2027-10-01 00:00:00');
CREATE TABLE insight.philips_cv_facts_2027_10 PARTITION OF insight.philips_cv_facts
  FOR VALUES FROM ('2027-10-01 00:00:00') TO ('2027-11-01 00:00:00');
CREATE TABLE insight.philips_cv_facts_2027_11 PARTITION OF insight.philips_cv_facts
  FOR VALUES FROM ('2027-11-01 00:00:00') TO ('2027-12-01 00:00:00');
CREATE TABLE insight.philips_cv_facts_2027_12 PARTITION OF insight.philips_cv_facts
  FOR VALUES FROM ('2027-12-01 00:00:00') TO ('2028-01-01 00:00:00');
CREATE TABLE insight.philips_cv_facts_2028_01 PARTITION OF insight.philips_cv_facts
  FOR VALUES FROM ('2028-01-01 00:00:00') TO ('2028-02-01 00:00:00');
CREATE TABLE insight.philips_cv_facts_2028_02 PARTITION OF insight.philips_cv_facts
  FOR VALUES FROM ('2028-02-01 00:00:00') TO ('2028-03-01 00:00:00');
CREATE TABLE insight.philips_cv_facts_2028_03 PARTITION OF insight.philips_cv_facts
  FOR VALUES FROM ('2028-03-01 00:00:00') TO ('2028-04-01 00:00:00');
CREATE TABLE insight.philips_cv_facts_2028_04 PARTITION OF insight.philips_cv_facts
  FOR VALUES FROM ('2028-04-01 00:00:00') TO ('2028-05-01 00:00:00');
CREATE TABLE insight.philips_cv_facts_2028_05 PARTITION OF insight.philips_cv_facts
  FOR VALUES FROM ('2028-05-01 00:00:00') TO ('2028-06-01 00:00:00');
CREATE TABLE insight.philips_cv_facts_2028_06 PARTITION OF insight.philips_cv_facts
  FOR VALUES FROM ('2028-06-01 00:00:00') TO ('2028-07-01 00:00:00');
CREATE TABLE insight.philips_cv_facts_2028_07 PARTITION OF insight.philips_cv_facts
  FOR VALUES FROM ('2028-07-01 00:00:00') TO ('2028-08-01 00:00:00');
CREATE TABLE insight.philips_cv_facts_2028_08 PARTITION OF insight.philips_cv_facts
  FOR VALUES FROM ('2028-08-01 00:00:00') TO ('2028-09-01 00:00:00');
CREATE TABLE insight.philips_cv_facts_2028_09 PARTITION OF insight.philips_cv_facts
  FOR VALUES FROM ('2028-09-01 00:00:00') TO ('2028-10-01 00:00:00');
CREATE TABLE insight.philips_cv_facts_2028_10 PARTITION OF insight.philips_cv_facts
  FOR VALUES FROM ('2028-10-01 00:00:00') TO ('2028-11-01 00:00:00');
CREATE TABLE insight.philips_cv_facts_2028_11 PARTITION OF insight.philips_cv_facts
  FOR VALUES FROM ('2028-11-01 00:00:00') TO ('2028-12-01 00:00:00');
CREATE TABLE insight.philips_cv_facts_2028_12 PARTITION OF insight.philips_cv_facts
  FOR VALUES FROM ('2028-12-01 00:00:00') TO ('2029-01-01 00:00:00');

-- 2. Export groups read: one row per (system_id, capture_datetime) group of the source. The daily
--    reconciliation compares (rows_read, max_id) with the source (§8.4, Q34).
CREATE TABLE insight.philips_cv_exports (
  system_id        text        NOT NULL,
  capture_datetime timestamptz NOT NULL,
  rows_read        integer     NOT NULL CHECK (rows_read >= 0),
  max_id           bigint      NOT NULL,
  stretches        integer     NOT NULL CHECK (stretches >= 0),
  days_touched     integer     NOT NULL CHECK (days_touched >= 0),
  skipped          jsonb       NOT NULL DEFAULT '{}'::jsonb,
  rule_version     integer     NOT NULL CHECK (rule_version > 0),
  extracted_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (system_id, capture_datetime)
);
COMMENT ON TABLE insight.philips_cv_exports IS
  'Philips CV: one row per export group read by the extract. skipped = counts by reason (no time, before 2026-05-01, outside partitions, lod, frozen day). Counts only.';

-- 3. Spans: one row per newest-first stretch of an export group. The coverage source (union of spans,
--    never one window per group) and the map from a source id to its stretch when a day is rebuilt.
CREATE TABLE insight.philips_cv_export_spans (
  system_id        text        NOT NULL,
  capture_datetime timestamptz NOT NULL,
  stretch          integer     NOT NULL CHECK (stretch >= 0),
  lo               timestamp   NOT NULL,     -- device wall clock, clipped to device days >= 2026-05-01
  hi               timestamp   NOT NULL,
  id_lo            bigint      NOT NULL,
  id_hi            bigint      NOT NULL,
  PRIMARY KEY (system_id, capture_datetime, stretch),
  FOREIGN KEY (system_id, capture_datetime) REFERENCES insight.philips_cv_exports (system_id, capture_datetime),
  CHECK (hi >= lo),
  CHECK (id_hi >= id_lo)
);
CREATE INDEX philips_cv_export_spans_sys_lo_idx ON insight.philips_cv_export_spans (system_id, lo);
COMMENT ON TABLE insight.philips_cv_export_spans IS
  'Philips CV: the device-time span and source-id range of each newest-first stretch of an export group (§8.2, §8.4). Coverage = the union of spans.';

-- 4. Days: one row per (system, device day) the extract has built. The accuracy source (Q36).
CREATE TABLE insight.philips_cv_days (
  system_id      text        NOT NULL,
  local_day      date        NOT NULL,
  n_exact        integer     NOT NULL DEFAULT 0 CHECK (n_exact >= 0),
  n_resolved     integer     NOT NULL DEFAULT 0 CHECK (n_resolved >= 0),
  n_added        integer     NOT NULL DEFAULT 0 CHECK (n_added >= 0),
  n_split        integer     NOT NULL DEFAULT 0 CHECK (n_split >= 0),
  n_edge         integer     NOT NULL DEFAULT 0 CHECK (n_edge >= 0),
  views          integer     NOT NULL DEFAULT 0 CHECK (views >= 0),
  frozen         boolean     NOT NULL DEFAULT false,
  frozen_touches integer     NOT NULL DEFAULT 0 CHECK (frozen_touches >= 0),
  rule_version   integer     NOT NULL CHECK (rule_version > 0),
  rebuilt_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (system_id, local_day)
);
COMMENT ON TABLE insight.philips_cv_days IS
  'Philips CV: per system and device day, the seconds per counting status (§8.4, Q36), the views read, and whether the day is frozen (a capture month holding one of its views was detached: never rebuilt again, Q37).';

-- 5. Daily rollup per system, device day, metric and dim (built in CV-3; created here as GE).
CREATE TABLE insight.philips_cv_daily (
  system_id   text        NOT NULL,
  local_day   date        NOT NULL,
  metric_key  text        NOT NULL REFERENCES insight.metric_catalog (metric_key),
  dim         text        NOT NULL DEFAULT '',
  n           bigint      NOT NULL CHECK (n > 0),
  value_sum   double precision,
  value_min   double precision,
  value_max   double precision,
  value_last  double precision,
  first_at    timestamp   NOT NULL,
  last_at     timestamp   NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (system_id, local_day, metric_key, dim),
  CONSTRAINT philips_cv_daily_pcv_metric CHECK (metric_key LIKE 'pcv.%'),
  CHECK (last_at >= first_at),
  CHECK (first_at::date = local_day AND last_at::date = local_day)
);
CREATE INDEX philips_cv_daily_metric_day_idx ON insight.philips_cv_daily (metric_key, local_day);
COMMENT ON TABLE insight.philips_cv_daily IS
  'Philips CV: per system, device wall-clock day, metric and dim. n = facts; a row exists only when n > 0. Built in CV-3.';

-- 6. Codes seen. label fails closed (Q35): a reviewed label from the codes plan, else '<group> code <n>';
--    never text taken from the data.
CREATE TABLE insight.philips_cv_codes (
  code_key      text        PRIMARY KEY,
  category      text        NOT NULL,          -- normalised Philips category (Q21)
  viewer_group  text        NOT NULL,          -- generator, detector, mechanics, connectivity, ...
  error_type    text        CHECK (error_type IN ('Error','Warning','Information')),
  label         text        NOT NULL,
  label_reviewed boolean    NOT NULL,
  n             bigint      NOT NULL CHECK (n > 0),
  systems       integer     NOT NULL CHECK (systems > 0),
  first_seen    timestamp   NOT NULL,
  last_seen     timestamp   NOT NULL,
  rule_version  integer     NOT NULL CHECK (rule_version > 0),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (last_seen >= first_seen)
);
COMMENT ON TABLE insight.philips_cv_codes IS
  'Philips CV codes seen. label = the reviewed label (label_reviewed true) or the generic <group> code <n>; never text from the data (Q35). first_seen / last_seen are device wall-clock times. Internal wording.';

-- 7. The 17 v1 metrics (codes plan §1). category is metric_catalog's fixed vocabulary; the viewer group
--    of each code is in philips_cv_codes.viewer_group. Internal only (customer_visible false).
INSERT INTO insight.metric_catalog (metric_key, label, unit, category, value_kind, description, customer_visible, model_specific, rule_version) VALUES
  ('pcv.error', 'Error log entries', NULL, 'reliability', 'event', 'Every counted Philips CV EventLog row of type Error (reviewed ignore list excluded), by code (dim; os:<source> for uncoded Windows rows).', false, false, 1),
  ('pcv.warning', 'Warning log entries', NULL, 'reliability', 'event', 'Every counted Philips CV EventLog row of type Warning (reviewed ignore list excluded), by code (dim; os:<source> for uncoded Windows rows).', false, false, 1),
  ('pcv.event', 'Reviewed events', NULL, 'reliability', 'event', 'Information codes reviewed as events, by code (dim).', false, false, 1),
  ('pcv.run', 'X-ray runs', NULL, 'utilization', 'event', 'One per X-ray run (510020541, X-Ray started).', false, false, 1),
  ('pcv.exposure_run', 'Exposure runs', NULL, 'utilization', 'event', 'X-ray runs with an exposure duration (510020541); the other runs are fluoroscopy.', false, false, 1),
  ('pcv.fluoro_start', 'Fluoroscopy starts', NULL, 'utilization', 'event', 'The StartFluoroscopy command (510999921).', false, false, 1),
  ('pcv.procedure', 'Runs by application', NULL, 'utilization', 'event', 'The per-run record (510020540): the application name (dim) when it is on the reviewed allow-list, else other. Exam IDs, series UIDs and dose are never read.', false, false, 1),
  ('pcv.xray_not_possible', 'X-ray not possible', NULL, 'reliability', 'event', '510032770 X-ray not possible (Error); no cause is recorded.', false, false, 1),
  ('pcv.user_msg', 'User fault messages', NULL, 'reliability', 'event', 'User messages that report a fault, X-ray not possible, or geometry movements partly available (dim).', false, false, 1),
  ('pcv.generator_fault', 'Generator faults', NULL, 'reliability', 'event', 'Generator and tube supply faults: grid leakage, mains or ADU undervoltage, MIU phase, arcing, generator exceptions, tube adaptation required (dim).', false, false, 1),
  ('pcv.temperature', 'Detector and ambient temperature', '°C', 'environment', 'gauge', '50001060: value in degrees Celsius; dim detector or ambient.', false, true, 1),
  ('pcv.collision', 'Collisions', NULL, 'reliability', 'event', '63001127 collision detected; dim = the axis.', false, false, 1),
  ('pcv.connectivity', 'Connectivity faults', NULL, 'reliability', 'event', 'DICOM association and protocol, archive configuration and job, and storage commit faults (dim).', false, false, 1),
  ('pcv.remote_link', 'Remote service link', NULL, 'reliability', 'event', 'Remote service link down and up, and remote service agent crashes (dim).', false, false, 1),
  ('pcv.ippc', 'Imaging PC faults', NULL, 'reliability', 'event', 'Imaging PC disk and power-on self-test failures (dim).', false, false, 1),
  ('pcv.inventory', 'Inventory', NULL, 'inventory', 'text', 'Tube type, tube and generator serial hashes (first 10 hex of sha256) and software version (dim). A changed hash means a part changed.', false, false, 1),
  ('pcv.tube_counter', 'Tube counters', NULL, 'tube', 'counter', 'X-Segment Statistics lifetime counters (10000015); dim = <unit hash>/<counter>; value = the counter.', false, true, 1);

-- 8. insight_writer: the same rights as on the GE pipeline tables.
GRANT SELECT, INSERT, UPDATE, DELETE ON insight.philips_cv_facts, insight.philips_cv_exports, insight.philips_cv_export_spans,
  insight.philips_cv_days, insight.philips_cv_daily, insight.philips_cv_codes TO insight_writer;
GRANT USAGE, SELECT ON SEQUENCE insight.philips_cv_facts_id_seq TO insight_writer;
