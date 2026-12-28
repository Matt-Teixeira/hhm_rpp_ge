-- 013_philips_mri_schema.down.sql
-- Reverts 013: the grants, the six tables (partitions go with their parent; the sequence is owned by
-- philips_mri_facts.id; tallies before captures), then the 16 pmr.* catalog rows (after the tables that
-- reference them).
-- Apply ONLY through migrations/run.js.
-- The Philips MRI job_state rows go too (Codex MRI round 2 P2-3): their checkpoints (extract and magnet watermarks,
-- backfill progress, reconcile, derive pending) vouch for rows these tables held. Kept, a re-applied 013 would start
-- with empty tables and old checkpoints: the backfill would skip the days it lists as done. The writers also refuse
-- such checkpoints (preflight), so a row recreated by hand cannot slip through.
DELETE FROM insight.job_state WHERE job_name LIKE 'philips\_mri\_%';
REVOKE USAGE, SELECT ON SEQUENCE insight.philips_mri_facts_id_seq FROM insight_writer;
REVOKE SELECT, INSERT, UPDATE, DELETE ON insight.philips_mri_facts, insight.philips_mri_captures, insight.philips_mri_tallies,
  insight.philips_mri_magnet_facts, insight.philips_mri_daily, insight.philips_mri_families FROM insight_writer;
DROP TABLE insight.philips_mri_families;
DROP TABLE insight.philips_mri_daily;
DROP TABLE insight.philips_mri_magnet_facts;
DROP TABLE insight.philips_mri_tallies;
DROP TABLE insight.philips_mri_captures;
DROP TABLE insight.philips_mri_facts;
DELETE FROM insight.metric_catalog WHERE metric_key IN ('pmr.error', 'pmr.warning', 'pmr.fatal', 'pmr.spectrometer', 'pmr.hw', 'pmr.coil', 'pmr.physio', 'pmr.connectivity', 'pmr.magnet_event', 'pmr.magnet_selftest', 'pmr.scan', 'pmr.scan_aborted', 'pmr.image', 'pmr.trace', 'pmr.gradient_load', 'pmr.gradient_temp');
