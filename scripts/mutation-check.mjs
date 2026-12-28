/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

// @ts-check
// The mutation-score floor (#332). Stryker's own `thresholds.break` applies to the total score, in which every mutant
// no unit test reaches counts as survived; most of the VS Code-facing code is reached only by the integration tests.
// The floor is on Stryker's "mutation score based on covered code" instead: killed and timed-out mutants out of those
// some unit test runs. The total score and the mutants without coverage are printed, not enforced.
//
// A kill whose only reason is a failed loopback `listen` (`listen EACCES`) says nothing about the mutant: some Stryker
// workers start refusing to listen and then fail every built-in MCP test, between about 100 and 1,800 mutants a run.
// Those count as undecided, outside the score; without this the score moved between 77 % and 79 % on the same code.
// Not in the file that listens (src/mcp/LoopbackMcpServer.ts): a mutant there can make the listen fail for real (#358).
import { readFileSync } from 'node:fs';

/** Fails below this score of covered code, in percent: a measured run, rounded down (#332). */
const FLOOR = 76;
const REPORT = 'reports/mutation/mutation.json';

/** @typedef {{ status: string, statusReason?: string }} Mutant */
/** @typedef {{ files: Record<string, { mutants: Mutant[] }> }} Report */

/** @type {Report} */
const report = JSON.parse(readFileSync(REPORT, 'utf8'));

/** A kill by an environment error, not by an assertion about the mutant's behavior. */
const ENVIRONMENT_KILL = /^listen E[A-Z]+$/;
/** Where a listen error can be the mutant's own doing, so it stays a kill. */
const LISTENS = 'src/mcp/LoopbackMcpServer.ts';

/** @type {Record<string, number>} */
const counts = {};
for (const [name, file] of Object.entries(report.files)) {
  const listens = name.replaceAll('\\', '/').endsWith(LISTENS);
  for (const mutant of file.mutants) {
    const status =
      mutant.status === 'Killed' && !listens && ENVIRONMENT_KILL.test(mutant.statusReason ?? '')
        ? 'Undecided (listen error)'
        : mutant.status;
    counts[status] = (counts[status] ?? 0) + 1;
  }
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
