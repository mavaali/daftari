#!/usr/bin/env node
// Hollow King. Log the original dispute independently of the mole hunt.
import { seedCase } from "../seed-case.mjs";

const folders = [
  "field-reports", "assets", "dossiers", "directives", "operations", "assessments", "tensions",
];
await seedCase("01", folders, {
  title: "AMBER: genuine vs dangle",
  date: "1971-04-15",
  sourceA: "field-reports/fr-014-nightingale-amber-genuine.md",
  claimA: "AMBER is a genuine defector (NIGHTINGALE, B2)",
  sourceB: "field-reports/fr-021-magpie-amber-dangle.md",
  claimB: "AMBER is a dangle/plant (MAGPIE, C3)",
});
