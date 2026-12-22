-- 012_philips_cv_findings.sql
-- Philips CV-4 findings (hhm_rpp_philips PLAN-PHILIPS-CV-INSIGHTS.md §12, Q68-Q86 AGREED 2026-12-22): the 8 pcv_*
-- rows of insight.finding_catalog and the view api.philips_cv_findings_v (Q82). No table, no column, no grant:
-- insight.findings already takes any source (no CHECK), and insight_writer already has DML on it (005).
--
-- The catalog rows are the Philips registry's (hhm_rpp_philips insight/philips_cv/findings/rules.js), printed by
-- its tools/build_findings_catalog_sql.js; hhm_rpp_philips findings.test.js checks this file holds exactly them.
-- The runtime never writes the catalog (Q82: one writer, reviewed versions, as 010's pcv.* metric rows, Q26);
-- its verify-findings checks catalog = registry. They must exist before the first finding (the findings'
-- foreign key). pcv_ keys are outside GE CT's key families (insight/ct_scope.js OTHER_PREFIXES) and the GE CV /
-- MRI verifiers select cv_ / mri_ only, so no GE check sees them; every GE view on insight.findings filters its
-- own source.
--
-- Apply ONLY through migrations/run.js.

-- 1. The 8 Philips CV finding rules (§12.2). Internal only (customer_visible false, Q80).
INSERT INTO insight.finding_catalog (finding_key, label, description, category, default_severity, rule_version, customer_visible) VALUES
  ('pcv_error_storm', 'Philips CV error storm', 'Errors not explained by another Philips CV finding (pcv.error minus X-ray not possible, generator, IP-PC and archive codes, and minus 620000008 DICOM DUL violations). Spike: a covered day with >= 100 such errors and >= 10x the median of the 28 days before (needs >= 7 covered days) in the last 7; high with >= 3 such days in the last 28. Persistent: one such code at >= 50 a day on >= 5 of the last 7 covered days (medium).', 'reliability', 'medium', 1, false),
  ('pcv_warning_storm', 'Philips CV warning storm', 'Warnings not explained by another Philips CV finding or by connectivity, remote link or collisions: a covered day with >= 1,000 such warnings and >= 10x the median of the 28 days before (needs >= 7 covered days) in the last 7; high with >= 3 such days in the last 28.', 'reliability', 'medium', 1, false),
  ('pcv_xray_not_possible', 'Philips CV X-ray not possible: jump', 'A covered day with >= 10 "X-ray not possible" (510032770) and >= 5x the median of the 28 days before (the absolute threshold alone while there are fewer than 7 covered days before), in the last 7.', 'reliability', 'medium', 1, false),
  ('pcv_tube_generator_fault', 'Philips CV tube / generator fault', 'Grid leakage, tube arcing, tube adaptation required or generator exception on >= 2 of the last 7 covered days, or >= 20 on one of them; high with >= 7 such days in the last 28.', 'reliability', 'medium', 1, false),
  ('pcv_mains_power_fault', 'Philips CV generator: mains power', 'Mains undervoltage, MIU phase or ADU undervoltage reported by the generator on >= 2 of the last 7 covered days (low; site power, often several systems of one site the same day).', 'environment', 'low', 1, false),
  ('pcv_ippc_disk_failures', 'Philips CV IP-PC disk failures', 'An IP-PC disk failure (POST disk, image disk or OS disk) on >= 3 of the last 7 covered days. Observed = the number of such days.', 'reliability', 'medium', 1, false),
  ('pcv_archive_failures', 'Philips CV archive failures', 'Archive job failed or storage commit failed on >= 3 of the last 7 covered days (low).', 'reliability', 'low', 1, false),
  ('pcv_tube_changed', 'Philips CV tube or generator changed', 'A tube or generator serial first reported after the system''s first serial report: opens on that device day, resolves 30 days later or at the next change. Evidence: the field and the serial''s ordinal, never the serial.', 'tube', 'info', 1, false);

-- 2. Findings with catalog labels, source philips_cv only (Q59 scope: views come with the viewer).
CREATE VIEW api.philips_cv_findings_v AS
SELECT f.system_id,
       f.finding_key,
       c.label,
       c.category,
       c.description,
       c.customer_visible,
       f.source,
       f.status,
       f.severity,
       f.opened_at,
       f.resolved_at,
       f.data_through,
       f.window_start,
       f.window_end,
       f.observed,
       f.baseline,
       f.evidence,
       f.rule_version,
       f.last_evaluated
FROM insight.findings f
JOIN insight.finding_catalog c ON c.finding_key = f.finding_key
WHERE f.source = 'philips_cv';
COMMENT ON VIEW api.philips_cv_findings_v IS
  'Philips CV open and resolved findings (source philips_cv) with catalog labels. Philips has only the device wall clock (Q85): opened_at, resolved_at, window_start / window_end and last_evaluated are device wall-clock times written as UTC (a device day''s 00:00 is that day at 00:00+00), not instants; data_through and the evidence days are device days. A system that stopped sending keeps its findings as they were, with its data_through. evidence holds codes, closed-vocabulary dims, counts, device days and, for a serial change, the field and its ordinal: never a serial or hash.';
