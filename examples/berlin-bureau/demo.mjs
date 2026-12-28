// Shared by the seed and documentation build. Only these fictional documents
// belong in a fresh copy or download. Never copy local logs or game materials.
export const exhibits = [
  "field-reports/fr-014-nightingale-amber-genuine", "directives/amber-exfil-go",
  "field-reports/fr-021-magpie-amber-dangle", "field-reports/fr-027-station-chief-amber-hold",
  "assessments/amber-bona-fides", "assessments/glass-curtain-integrity",
  "assets/magpie", "assets/nightingale", "dossiers/amber", "dossiers/glass-curtain-crossing",
  "dossiers/nightingale", "dossiers/weathervane", "field-reports/fr-009-nightingale-curtain-watch",
  "field-reports/fr-018-internal-anomaly-weathervane", "field-reports/fr-022-cartographer-amber-signal-route",
  "operations/amber-signal", "operations/glass-curtain", "tensions/amber-genuine-vs-dangle"
];

const sourceA = "field-reports/fr-014-nightingale-amber-genuine.md";
const sourceB = "field-reports/fr-021-magpie-amber-dangle.md";

export const disagreement = {
  title: "AMBER: genuine vs dangle",
  sourceA,
  claimA: "AMBER is a genuine defector (NIGHTINGALE, B2)",
  sourceB,
  claimB: "AMBER is a dangle/plant (MAGPIE, C3)",
  kind: "factual",
  loggedBy: "agent:berlin-bureau-seed",
};
