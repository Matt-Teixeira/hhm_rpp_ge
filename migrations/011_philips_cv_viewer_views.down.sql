-- 011_philips_cv_viewer_views.down.sql
-- Reverts 011: drops the five Philips CV viewer views. No data changes.

DROP VIEW api.philips_cv_inventory_v;
DROP VIEW api.philips_cv_coverage_v;
DROP VIEW api.philips_cv_capabilities_v;
DROP VIEW api.philips_cv_codes_v;
DROP VIEW api.philips_cv_daily_v;
