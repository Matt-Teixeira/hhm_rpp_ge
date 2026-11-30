"use strict";
// The C1-Philips order, enforced (hhm_rpp_philips PLAN-PHILIPS-CV-INSIGHTS.md §8.2, §8.3, Q26):
// migration 010 writes the 17 pcv.* rows of insight.metric_catalog. GE CT's three catalog verifiers
// must select CT's own rows positively first (insight/ct_scope.js), or the first pcv.* row fails CT's
// verify gate. Each declares that with PHILIPS_AWARE = true. The runner reads them from ITS OWN
// checkout, which is the code that runs the GE CT stage when 010 is applied from the prod checkout.
const PHILIPS_VERSION = 10;
const CT_VERIFIERS = ["../../insight/verify_facts", "../../insight/derive/verify", "../../insight/findings/verify"];

// The verifier modules that don't declare PHILIPS_AWARE = true (a module that fails to load counts as not aware).
function ct_verifiers_not_philips_aware(load = require) {
  return CT_VERIFIERS.filter((m) => {
    try { return load(m).PHILIPS_AWARE !== true; } catch (e) { return true; }
  });
}

// null, or why the planned "up" steps must be refused.
function philips_gate(ups, load = require) {
  if (!ups.some((m) => m.version === PHILIPS_VERSION)) return null;
  const missing = ct_verifiers_not_philips_aware(load);
  if (!missing.length) return null;
  return `refusing up ${PHILIPS_VERSION}: GE CT's catalog verifiers in this checkout don't declare PHILIPS_AWARE = true `
    + `(${missing.map((m) => m.replace("../../", "")).join(", ")}). Deploy C1-Philips first (PLAN-PHILIPS-CV-INSIGHTS.md §8.3).`;
}

module.exports = { PHILIPS_VERSION, CT_VERIFIERS, ct_verifiers_not_philips_aware, philips_gate };
