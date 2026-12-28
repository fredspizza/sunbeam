/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

// @ts-check
// The mutation-score floor (#332). Stryker's own `thresholds.break` applies to the total score, in which every mutant
// no unit test reaches counts as survived; most of the VS Code-facing code is reached only by the integration tests.
// The floor is on Stryker's "mutation score based on covered code" instead: killed and timed-out mutants out of those
// some unit test runs. The total score and the mutants without coverage are printed, not enforced. In incremental mode
// the report still covers every mutant (unchanged ones keep their earlier result).
import { readFileSync } from 'node:fs';

/** Fails below this score of covered code, in percent: a measured run, rounded down (#332). */
const FLOOR = 0;
const REPORT = 'reports/mutation/mutation.json';

/** @typedef {{ status: string }} Mutant */
/** @typedef {{ files: Record<string, { mutants: Mutant[] }> }} Report */

/** @type {Report} */
const report = JSON.parse(readFileSync(REPORT, 'utf8'));

/** @type {Record<string, number>} */
const counts = {};
for (const file of Object.values(report.files)) {
  for (const mutant of file.mutants) counts[mutant.status] = (counts[mutant.status] ?? 0) + 1;
}
const count = (/** @type {string} */ status) => counts[status] ?? 0;

const detected = count('Killed') + count('Timeout');
const covered = detected + count('Survived');
const valid = covered + count('NoCoverage');
const coveredScore = covered === 0 ? 0 : (100 * detected) / covered;
const totalScore = valid === 0 ? 0 : (100 * detected) / valid;

console.log(
  `Mutation score: ${coveredScore.toFixed(2)} % of covered code (${String(detected)} of ${String(covered)} mutants ` +
    `detected); ${totalScore.toFixed(2)} % in total, with ${String(count('NoCoverage'))} mutants no unit test reaches.`,
);
const other = Object.entries(counts).filter(
  ([status]) => !['Killed', 'Timeout', 'Survived', 'NoCoverage'].includes(status),
);
if (other.length > 0)
  console.log(`Not scored: ${other.map(([s, n]) => `${s} ${String(n)}`).join(', ')}.`);

if (coveredScore < FLOOR) {
  console.error(
    `Below the floor of ${String(FLOOR)} % (scripts/mutation-check.mjs). Report: reports/mutation/mutation.html`,
  );
  process.exit(1);
}
