"use strict";
// C1-Philips (hhm_rpp_philips PLAN-PHILIPS-CV-INSIGHTS.md §8.3): GE CT's own rows in the shared
// catalogs (insight.metric_catalog, insight.finding_catalog), selected POSITIVELY by the key families
// of CT's own registries, instead of excluding each other modality's prefix (C1 for cv., C1-MRI for mri.).
//
// A family is a key's first segment: 'tube' in 'tube.mas_total' (metric keys, '.'), 'tube' in
// 'tube_rotor_instability' (finding keys, '_'). Every other modality keys its rows under its own
// prefix (GE CV cv. / cv_, GE MRI mri. / mri_, Philips CV pcv. / pcv_, Philips CT pct. / pct_, Philips MRI
// pmr. / pmr_), so their rows are outside CT's families and a new modality needs no change here.
//
// Why families and not CT's exact keys: a stale or stray row inside a CT family (e.g. a removed rule's
// 'tube.old_metric') is still counted, so the catalog checks still fail on it, as they did before.
// What is no longer checked: a row in a family CT never owned (e.g. 'cvx.x'); no modality owns it.
//
// The lists are WRITTEN OUT, not computed from the registries (review C1-PHILIPS P2-1): when the last rule
// of a family is retired, its family must stay here, so the retired rule's catalog row is still counted
// and the catalog checks fail until that row is cleaned up. A family leaves this list only by a reviewed
// edit, after its catalog rows are gone. ct_scope.test.js fails when a registry key's family is missing.
const CT_METRIC_FAMILIES = Object.freeze(["calibration", "compliance", "das", "env", "error", "exam", "inventory", "ipc", "op",
  "prep", "process", "scan", "service", "storage", "system", "tube", "ui", "xfer"]);
const CT_FINDING_FAMILIES = Object.freeze(["abort", "air", "env", "powered", "prep", "process", "safe", "tube", "warmup"]);

const metric_family = (key) => key.split(".")[0];
const finding_family = (key) => key.split("_")[0];

// The other modalities' prefixes known today. Not used to select anything: the tests assert they are
// disjoint from CT's families, so a CT rule can never be keyed into another modality's space.
const OTHER_PREFIXES = Object.freeze(["cv", "mri", "pcv", "pct", "pmr"]);

// SQL predicates, bound to a parameter holding the family list (pg-promise formats a JS array as ARRAY[...]).
// split_part, '=' and ANY: no LIKE, no backslash, nothing that depends on standard_conforming_strings.
const metric_scope = (param) => `split_part(metric_key, '.', 1) = ANY(${param})`;
const finding_scope = (param) => `split_part(finding_key, '_', 1) = ANY(${param})`;

module.exports = { CT_METRIC_FAMILIES, CT_FINDING_FAMILIES, OTHER_PREFIXES, metric_family, finding_family, metric_scope, finding_scope };
