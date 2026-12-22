-- 010_philips_cv_schema.down.sql
-- Reverts 010: the grants, the six tables (partitions go with their parent; the sequence is owned by
-- philips_cv_facts.id), then the 17 pcv.* catalog rows (after the tables that reference them).
-- Apply ONLY through migrations/run.js.
REVOKE USAGE, SELECT ON SEQUENCE insight.philips_cv_facts_id_seq FROM insight_writer;
REVOKE SELECT, INSERT, UPDATE, DELETE ON insight.philips_cv_facts, insight.philips_cv_exports, insight.philips_cv_export_spans,
  insight.philips_cv_days, insight.philips_cv_daily, insight.philips_cv_codes FROM insight_writer;
DROP TABLE insight.philips_cv_codes;
DROP TABLE insight.philips_cv_daily;
DROP TABLE insight.philips_cv_days;
DROP TABLE insight.philips_cv_export_spans;
DROP TABLE insight.philips_cv_exports;
DROP TABLE insight.philips_cv_facts;
DELETE FROM insight.metric_catalog WHERE metric_key IN ('pcv.error', 'pcv.warning', 'pcv.event', 'pcv.run', 'pcv.exposure_run', 'pcv.fluoro_start', 'pcv.procedure', 'pcv.xray_not_possible', 'pcv.user_msg', 'pcv.generator_fault', 'pcv.temperature', 'pcv.collision', 'pcv.connectivity', 'pcv.remote_link', 'pcv.ippc', 'pcv.inventory', 'pcv.tube_counter');
