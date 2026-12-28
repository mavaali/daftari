#!/usr/bin/env node
// The Dead Drop. Keep the worked solution in the author pack. Players get
// the three original reports plus the live, unresolved disagreement.
import { seedCase } from "../seed-case.mjs";

await seedCase("00", ["field-reports"], {
  title: "Tonight's drop: site-7 vs site-4",
  date: "1971-03-02",
  sourceA: "field-reports/fr-t01-sparrow-site7.md",
  claimA: "the drop is site-7 (SPARROW, B2)",
  sourceB: "field-reports/fr-t02-wren-site4.md",
  claimB: "the drop is site-4 (WREN, D4)",
});
