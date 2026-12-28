-- 013_philips_mri_schema.sql
-- Philips MRI insights schema (hhm_rpp_philips PLAN-PHILIPS-MRI-INSIGHTS.md §8; Q1-Q25). New objects only:
-- no CT, CV, MRI or Philips CV table, view, column or grant changes. Philips MRI shares
-- insight.metric_catalog (keys pmr.*), and later insight.finding_catalog, insight.findings and
-- insight.job_state. As Philips CV (010, Q26 there), this migration WRITES the 16 pmr.* metric_catalog rows;
-- the extract only checks them against its registry.
--
-- No text column anywhere (Q5, Q21): no message, template, group, code_1 / code_2 (Q11) column. No api views
-- yet (MRI-6). Sources: log.philips_mri_logcurrent, mag.philips_mri_rmmu_magnet and log.stt_magnet, read by
-- the extract, not referenced here (no FK, no view; the grants on them are run separately by the owner).
--
-- Apply ONLY through migrations/run.js.

-- 1. Facts: one row per log.philips_mri_logcurrent line x named metric x dim (§8.2). The source row's own
--    key (id, capture_datetime) is the identity: logcurrent is ingested exactly (plan §1.3, §7), so there is
--    no hash and no occurrence count. host_local is in the key only because a unique key on a partitioned
--    table must contain the partition column; it is fixed by the source row.
CREATE SEQUENCE insight.philips_mri_facts_id_seq AS bigint;

CREATE TABLE insight.philips_mri_facts (
  id                      bigint      NOT NULL DEFAULT nextval('insight.philips_mri_facts_id_seq'),
  system_id               text        NOT NULL,
  host_local              timestamp   NOT NULL,     -- device wall clock = host_date + host_time (centiseconds)
  metric_key              text        NOT NULL REFERENCES insight.metric_catalog (metric_key),
  dim                     text        NOT NULL DEFAULT '',
  value_num               double precision,
  rule_version            integer     NOT NULL CHECK (rule_version > 0),
  source_id               bigint      NOT NULL,     -- log.philips_mri_logcurrent.id (no FK: protected, partitioned)
  source_capture_datetime timestamptz NOT NULL,     -- with source_id = that table's primary key
  extracted_at            timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id, host_local),
  CONSTRAINT philips_mri_facts_key UNIQUE (source_id, source_capture_datetime, metric_key, dim, host_local),
  CONSTRAINT philips_mri_facts_metric CHECK (metric_key IN ('pmr.error','pmr.warning','pmr.fatal','pmr.scan','pmr.scan_aborted',
    'pmr.gradient_temp','pmr.gradient_load','pmr.spectrometer','pmr.hw','pmr.coil','pmr.physio','pmr.connectivity')),
  CONSTRAINT philips_mri_facts_value CHECK ((metric_key IN ('pmr.gradient_temp','pmr.gradient_load')) = (value_num IS NOT NULL))
) PARTITION BY RANGE (host_local);
ALTER SEQUENCE insight.philips_mri_facts_id_seq OWNED BY insight.philips_mri_facts.id;
CREATE INDEX philips_mri_facts_sys_metric_local_idx ON insight.philips_mri_facts (system_id, metric_key, host_local);
CREATE INDEX philips_mri_facts_sys_capture_idx ON insight.philips_mri_facts (system_id, source_capture_datetime);
COMMENT ON TABLE insight.philips_mri_facts IS
  'Philips MRI: one row per log.philips_mri_logcurrent line x named metric x dim (PLAN-PHILIPS-MRI-INSIGHTS.md §8.2). Severity dims are <subsystem>|<family> from an allow-list, else <subsystem>|other (Q19). Monthly partitions on host_local (device wall clock) 2026-07 through 2028-12; later months come by migration. No text column.';
COMMENT ON COLUMN insight.philips_mri_facts.value_num IS
  'The line''s maximum: degrees Celsius for pmr.gradient_temp, percent for pmr.gradient_load (Q17). NULL for every other metric.';

-- Partitions 2026-07 (history start, Q9) to 2028-12. Bounds are device wall-clock times. No default
-- partition: a fact outside the range is skipped and counted by the extract (philips_mri_captures.skipped).
CREATE TABLE insight.philips_mri_facts_2026_07 PARTITION OF insight.philips_mri_facts
  FOR VALUES FROM ('2026-07-01 00:00:00') TO ('2026-08-01 00:00:00');
CREATE TABLE insight.philips_mri_facts_2026_08 PARTITION OF insight.philips_mri_facts
  FOR VALUES FROM ('2026-08-01 00:00:00') TO ('2026-09-01 00:00:00');
CREATE TABLE insight.philips_mri_facts_2026_09 PARTITION OF insight.philips_mri_facts
  FOR VALUES FROM ('2026-09-01 00:00:00') TO ('2026-10-01 00:00:00');
CREATE TABLE insight.philips_mri_facts_2026_10 PARTITION OF insight.philips_mri_facts
  FOR VALUES FROM ('2026-10-01 00:00:00') TO ('2026-11-01 00:00:00');
CREATE TABLE insight.philips_mri_facts_2026_11 PARTITION OF insight.philips_mri_facts
  FOR VALUES FROM ('2026-11-01 00:00:00') TO ('2026-12-01 00:00:00');
CREATE TABLE insight.philips_mri_facts_2026_12 PARTITION OF insight.philips_mri_facts
  FOR VALUES FROM ('2026-12-01 00:00:00') TO ('2027-01-01 00:00:00');
CREATE TABLE insight.philips_mri_facts_2027_01 PARTITION OF insight.philips_mri_facts
  FOR VALUES FROM ('2027-01-01 00:00:00') TO ('2027-02-01 00:00:00');
CREATE TABLE insight.philips_mri_facts_2027_02 PARTITION OF insight.philips_mri_facts
  FOR VALUES FROM ('2027-02-01 00:00:00') TO ('2027-03-01 00:00:00');
CREATE TABLE insight.philips_mri_facts_2027_03 PARTITION OF insight.philips_mri_facts
  FOR VALUES FROM ('2027-03-01 00:00:00') TO ('2027-04-01 00:00:00');
CREATE TABLE insight.philips_mri_facts_2027_04 PARTITION OF insight.philips_mri_facts
  FOR VALUES FROM ('2027-04-01 00:00:00') TO ('2027-05-01 00:00:00');
CREATE TABLE insight.philips_mri_facts_2027_05 PARTITION OF insight.philips_mri_facts
  FOR VALUES FROM ('2027-05-01 00:00:00') TO ('2027-06-01 00:00:00');
CREATE TABLE insight.philips_mri_facts_2027_06 PARTITION OF insight.philips_mri_facts
  FOR VALUES FROM ('2027-06-01 00:00:00') TO ('2027-07-01 00:00:00');
CREATE TABLE insight.philips_mri_facts_2027_07 PARTITION OF insight.philips_mri_facts
  FOR VALUES FROM ('2027-07-01 00:00:00') TO ('2027-08-01 00:00:00');
CREATE TABLE insight.philips_mri_facts_2027_08 PARTITION OF insight.philips_mri_facts
  FOR VALUES FROM ('2027-08-01 00:00:00') TO ('2027-09-01 00:00:00');
CREATE TABLE insight.philips_mri_facts_2027_09 PARTITION OF insight.philips_mri_facts
  FOR VALUES FROM ('2027-09-01 00:00:00') TO ('2027-10-01 00:00:00');
CREATE TABLE insight.philips_mri_facts_2027_10 PARTITION OF insight.philips_mri_facts
  FOR VALUES FROM ('2027-10-01 00:00:00') TO ('2027-11-01 00:00:00');
CREATE TABLE insight.philips_mri_facts_2027_11 PARTITION OF insight.philips_mri_facts
  FOR VALUES FROM ('2027-11-01 00:00:00') TO ('2027-12-01 00:00:00');
CREATE TABLE insight.philips_mri_facts_2027_12 PARTITION OF insight.philips_mri_facts
  FOR VALUES FROM ('2027-12-01 00:00:00') TO ('2028-01-01 00:00:00');
CREATE TABLE insight.philips_mri_facts_2028_01 PARTITION OF insight.philips_mri_facts
  FOR VALUES FROM ('2028-01-01 00:00:00') TO ('2028-02-01 00:00:00');
CREATE TABLE insight.philips_mri_facts_2028_02 PARTITION OF insight.philips_mri_facts
  FOR VALUES FROM ('2028-02-01 00:00:00') TO ('2028-03-01 00:00:00');
CREATE TABLE insight.philips_mri_facts_2028_03 PARTITION OF insight.philips_mri_facts
  FOR VALUES FROM ('2028-03-01 00:00:00') TO ('2028-04-01 00:00:00');
CREATE TABLE insight.philips_mri_facts_2028_04 PARTITION OF insight.philips_mri_facts
  FOR VALUES FROM ('2028-04-01 00:00:00') TO ('2028-05-01 00:00:00');
CREATE TABLE insight.philips_mri_facts_2028_05 PARTITION OF insight.philips_mri_facts
  FOR VALUES FROM ('2028-05-01 00:00:00') TO ('2028-06-01 00:00:00');
CREATE TABLE insight.philips_mri_facts_2028_06 PARTITION OF insight.philips_mri_facts
  FOR VALUES FROM ('2028-06-01 00:00:00') TO ('2028-07-01 00:00:00');
CREATE TABLE insight.philips_mri_facts_2028_07 PARTITION OF insight.philips_mri_facts
  FOR VALUES FROM ('2028-07-01 00:00:00') TO ('2028-08-01 00:00:00');
CREATE TABLE insight.philips_mri_facts_2028_08 PARTITION OF insight.philips_mri_facts
  FOR VALUES FROM ('2028-08-01 00:00:00') TO ('2028-09-01 00:00:00');
CREATE TABLE insight.philips_mri_facts_2028_09 PARTITION OF insight.philips_mri_facts
  FOR VALUES FROM ('2028-09-01 00:00:00') TO ('2028-10-01 00:00:00');
CREATE TABLE insight.philips_mri_facts_2028_10 PARTITION OF insight.philips_mri_facts
  FOR VALUES FROM ('2028-10-01 00:00:00') TO ('2028-11-01 00:00:00');
CREATE TABLE insight.philips_mri_facts_2028_11 PARTITION OF insight.philips_mri_facts
  FOR VALUES FROM ('2028-11-01 00:00:00') TO ('2028-12-01 00:00:00');
CREATE TABLE insight.philips_mri_facts_2028_12 PARTITION OF insight.philips_mri_facts
  FOR VALUES FROM ('2028-12-01 00:00:00') TO ('2029-01-01 00:00:00');

-- 2. Capture groups read: one row per (system_id, capture_datetime) group of logcurrent. The reconciliation
--    compares (rows_read, max_id) with the source; [lo, hi] is the coverage span (§8.2).
CREATE TABLE insight.philips_mri_captures (
  system_id        text        NOT NULL,
  capture_datetime timestamptz NOT NULL,
  rows_read        integer     NOT NULL CHECK (rows_read > 0),
  min_id           bigint      NOT NULL,
  max_id           bigint      NOT NULL,
  lo               timestamp,                -- device wall clock of the first / last dated row read; NULL if none
  hi               timestamp,
  skipped          jsonb       NOT NULL DEFAULT '{}'::jsonb,
  rule_version     integer     NOT NULL CHECK (rule_version > 0),
  extracted_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (system_id, capture_datetime),
  CHECK (max_id >= min_id),
  CHECK ((lo IS NULL) = (hi IS NULL)),
  CHECK (hi >= lo)
);
CREATE INDEX philips_mri_captures_sys_lo_idx ON insight.philips_mri_captures (system_id, lo);
COMMENT ON TABLE insight.philips_mri_captures IS
  'Philips MRI: one row per logcurrent capture group read by the extract. Coverage = the union of [lo, hi]. skipped = counts by reason (no time, before 2026-07-01, outside partitions, row type, continuation, dump, ignore list, console). Counts only.';

-- 3. Tallies: per capture group x device day, counts that are not stored per line (§8.2): the I / S totals
--    (pmr.trace, dim <I|S>|<subsystem>, Q20) and reconstructed images (pmr.image). Re-reading a group
--    replaces its rows.
CREATE TABLE insight.philips_mri_tallies (
  system_id        text        NOT NULL,
  capture_datetime timestamptz NOT NULL,
  local_day        date        NOT NULL,
  metric_key       text        NOT NULL REFERENCES insight.metric_catalog (metric_key),
  dim              text        NOT NULL DEFAULT '',
  n                bigint      NOT NULL CHECK (n > 0),
  PRIMARY KEY (system_id, capture_datetime, local_day, metric_key, dim),
  FOREIGN KEY (system_id, capture_datetime) REFERENCES insight.philips_mri_captures (system_id, capture_datetime),
  CONSTRAINT philips_mri_tallies_metric CHECK (metric_key IN ('pmr.trace','pmr.image'))
);
CREATE INDEX philips_mri_tallies_sys_day_idx ON insight.philips_mri_tallies (system_id, local_day);
COMMENT ON TABLE insight.philips_mri_tallies IS
  'Philips MRI: per logcurrent capture group and device day, line counts not stored as facts: pmr.trace (I / S rows by subsystem, Q20) and pmr.image. Counts only.';

-- 4. Magnet facts: content-deduped RMMU magnet events and STT self-tests (§8.2, Q22, Q23). One row per
--    distinct content; event_hash = sha256 of the content fields MRI-1b proved lossless (plan §7). History
--    is kept back to the files' start (2013 / 2020), so this table is not partitioned.
CREATE TABLE insight.philips_mri_magnet_facts (
  system_id              text        NOT NULL,
  source                 text        NOT NULL CHECK (source IN ('rmmu_magnet','stt_magnet')),
  event_hash             bytea       NOT NULL CHECK (octet_length(event_hash) = 32),
  host_local             timestamp   NOT NULL,     -- device wall clock of the event / test
  metric_key             text        NOT NULL REFERENCES insight.metric_catalog (metric_key),
  dim                    text        NOT NULL,     -- RMMU event name (fixed list) / STT test key (allow-list, else other)
  value_num              double precision,
  rule_version           integer     NOT NULL CHECK (rule_version > 0),
  first_source_id        bigint      NOT NULL,     -- id of the first source row read with this content (no FK)
  first_capture_datetime timestamptz NOT NULL,
  extracted_at           timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (system_id, source, event_hash),
  CONSTRAINT philips_mri_magnet_facts_kind CHECK (
    (source = 'rmmu_magnet' AND metric_key = 'pmr.magnet_event' AND value_num IS NULL) OR
    (source = 'stt_magnet' AND metric_key = 'pmr.magnet_selftest' AND value_num IS NOT NULL AND value_num IN (0, 1)))
);
CREATE INDEX philips_mri_magnet_facts_sys_local_idx ON insight.philips_mri_magnet_facts (system_id, metric_key, host_local);
COMMENT ON TABLE insight.philips_mri_magnet_facts IS
  'Philips MRI: one row per distinct RMMU magnet event (pmr.magnet_event, events 01-11) or STT self-test result (pmr.magnet_selftest, value 1 = Error, 0 = Passed). The sources repeat whole files every capture; this keeps each content once. No text column.';
COMMENT ON COLUMN insight.philips_mri_magnet_facts.event_hash IS
  'sha256 of the normalised content fields (plan §7). Internal identity only: never shown, never in an api view.';

-- 5. Daily rollup per system, device day, metric and dim (built in MRI-3; created here as GE and Philips CV).
CREATE TABLE insight.philips_mri_daily (
  system_id   text        NOT NULL,
  local_day   date        NOT NULL,
  metric_key  text        NOT NULL REFERENCES insight.metric_catalog (metric_key),
  dim         text        NOT NULL DEFAULT '',
  n           bigint      NOT NULL CHECK (n > 0),
  value_sum   double precision,
  value_min   double precision,
  value_max   double precision,
  value_p95   double precision,
  value_last  double precision,
  first_at    timestamp,
  last_at     timestamp,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (system_id, local_day, metric_key, dim),
  CONSTRAINT philips_mri_daily_pmr_metric CHECK (metric_key LIKE 'pmr.%'),
  CHECK ((first_at IS NULL) = (last_at IS NULL)),
  CHECK (last_at >= first_at),
  CHECK (first_at::date = local_day AND last_at::date = local_day)
);
CREATE INDEX philips_mri_daily_metric_day_idx ON insight.philips_mri_daily (metric_key, local_day);
COMMENT ON TABLE insight.philips_mri_daily IS
  'Philips MRI: per system, device wall-clock day, metric and dim. n = facts (or tallied lines); a row exists only when n > 0. first_at / last_at are NULL for tallied metrics (no per-line time). value_p95 for the gradient series (Q17). Built in MRI-3.';

-- 6. Dims seen. label fails closed (as Philips CV Q35): the allow-list's reviewed wording, else the bare
--    family; never text taken from a row.
CREATE TABLE insight.philips_mri_families (
  dim_key        text        PRIMARY KEY,       -- <subsystem>|<family>, or <subsystem>|other
  label          text        NOT NULL,
  label_reviewed boolean     NOT NULL,
  n              bigint      NOT NULL CHECK (n > 0),
  systems        integer     NOT NULL CHECK (systems > 0),
  first_seen     timestamp   NOT NULL,
  last_seen      timestamp   NOT NULL,
  rule_version   integer     NOT NULL CHECK (rule_version > 0),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CHECK (dim_key LIKE '%|%'),
  CHECK (last_seen >= first_seen)
);
COMMENT ON TABLE insight.philips_mri_families IS
  'Philips MRI severity dims seen (Q11, Q19). label = the reviewed label (label_reviewed true) or the family itself; never text from a row. first_seen / last_seen are device wall-clock times. Internal wording.';

-- 7. The 16 v1 metrics (codes plan §1, Q25, plus pmr.trace for Q20; plan §8.3). category is metric_catalog's fixed vocabulary.
--    Internal only (customer_visible false).
INSERT INTO insight.metric_catalog (metric_key, label, unit, category, value_kind, description, customer_visible, model_specific, rule_version) VALUES
  ('pmr.error', 'Error log lines', NULL, 'reliability', 'event', 'Every counted Philips MRI system-log line of type E (ignore list, console echo, continuation and dump lines excluded), by subsystem and family (dim).', false, false, 1),
  ('pmr.warning', 'Warning log lines', NULL, 'reliability', 'event', 'Every counted Philips MRI system-log line of type W (ignore list and continuation lines excluded), by subsystem and family (dim).', false, false, 1),
  ('pmr.fatal', 'Fatal log lines', NULL, 'reliability', 'event', 'Every counted system-log line of type F; a spectrometer dump counts once. By subsystem and family (dim).', false, false, 1),
  ('pmr.spectrometer', 'Spectrometer faults', NULL, 'reliability', 'event', 'Spectrometer task suspended or exception (dim).', false, false, 1),
  ('pmr.hw', 'Hardware faults', NULL, 'reliability', 'event', 'DAS hardware errors and front-end powered down (dim).', false, false, 1),
  ('pmr.coil', 'Receivers not warmed up', NULL, 'reliability', 'event', 'Receivers not warmed up at scan start.', false, false, 1),
  ('pmr.physio', 'Physiology battery low', NULL, 'reliability', 'event', 'ECG / PPU module battery low.', false, false, 1),
  ('pmr.connectivity', 'Connectivity faults', NULL, 'reliability', 'event', 'Worklist, DICOM export and other DICOM failures, from E / W lines (dim).', false, false, 1),
  ('pmr.magnet_event', 'Magnet events', NULL, 'reliability', 'event', 'RMMU magnet events 01-11 (field on / off, pressure high / low, heater, ERDU), content-deduped; dim = the event name.', false, false, 1),
  ('pmr.magnet_selftest', 'Magnet self-tests', NULL, 'reliability', 'event', 'STT magnet self-test results, content-deduped; dim = the test key; value 1 = Error, 0 = Passed.', false, false, 1),
  ('pmr.scan', 'Acquired scans', NULL, 'utilization', 'event', 'One per acquired scan (scan engine: measuring to acquisition completed).', false, false, 1),
  ('pmr.scan_aborted', 'Aborted scans', NULL, 'utilization', 'event', 'Scans that went to acquisition aborted or aborted.', false, false, 1),
  ('pmr.image', 'Reconstructed images', NULL, 'utilization', 'event', 'Images produced by reconstruction, counted per day.', false, false, 1),
  ('pmr.trace', 'Information and status lines', NULL, 'utilization', 'event', 'System-log lines of type I and S, counted per day by type and subsystem (dim); not stored per line.', false, false, 1),
  ('pmr.gradient_load', 'Gradient load', '%', 'utilization', 'gauge', 'The maximum of a scan-engine max loads line, in percent.', false, true, 1),
  ('pmr.gradient_temp', 'Gradient hotspot temperature', '°C', 'environment', 'gauge', 'The maximum of a scan-engine hotspot max temps line, in degrees Celsius.', false, true, 1);

-- 8. insight_writer: the same rights as on the other pipeline tables.
GRANT SELECT, INSERT, UPDATE, DELETE ON insight.philips_mri_facts, insight.philips_mri_captures, insight.philips_mri_tallies,
  insight.philips_mri_magnet_facts, insight.philips_mri_daily, insight.philips_mri_families TO insight_writer;
GRANT USAGE, SELECT ON SEQUENCE insight.philips_mri_facts_id_seq TO insight_writer;
