-- 012_philips_cv_findings.down.sql
-- Reverts 012: drops the view, deletes the philips_cv findings (derived rows, rebuilt by
-- `cli.js findings --apply` after a re-apply; they reference the catalog rows), then the 8 pcv_* catalog rows.
-- Apply ONLY through migrations/run.js.
DROP VIEW api.philips_cv_findings_v;
DELETE FROM insight.findings WHERE source = 'philips_cv';
DELETE FROM insight.finding_catalog WHERE finding_key IN ('pcv_error_storm', 'pcv_warning_storm', 'pcv_xray_not_possible', 'pcv_tube_generator_fault', 'pcv_mains_power_fault', 'pcv_ippc_disk_failures', 'pcv_archive_failures', 'pcv_tube_changed');
