/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

// Vulnerability gate (`npm run vulns`, part of `check:full`, #333): OSV-Scanner on package-lock.json.
// Fails on High or Critical vulnerabilities in production dependencies; everything else (lower severities,
// devDependencies) is reported but passes. A finding with no severity in a production dependency fails, so an
// unrated advisory is looked at rather than missed.
// To accept a finding, add it to osv-scanner.toml next to the lockfile ([[IgnoredVulns]] with id, effectiveUntil
// and reason); OSV-Scanner loads that file itself.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { requireTool } from './require-tool.mjs';

const root = path.resolve(import.meta.dirname, '..');
// Optional argument: another lockfile (used to try the gate on a known-vulnerable one).
const lockfile = path.resolve(process.argv[2] ?? path.join(root, 'package-lock.json'));

requireTool('osv-scanner');

const run = spawnSync(
  'osv-scanner',
  ['scan', 'source', '--lockfile', lockfile, '--format', 'json'],
  {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  },
);
// Exit 0: nothing found; 1: vulnerabilities found. Anything else is an error (network, parse, …).
if (run.status !== 0 && run.status !== 1) {
  console.error(run.stderr);
  console.error(`osv-scanner failed (exit ${String(run.status)}).`);
  process.exit(1);
}

/** `name@version` of every package that is installed for production (not only as a devDependency). */
const production = productionPackages(JSON.parse(readFileSync(lockfile, 'utf8')));

const report = JSON.parse(run.stdout);
const failing = [];
const reported = [];
for (const result of report.results ?? []) {
  for (const pkg of result.packages ?? []) {
    const { name, version } = pkg.package;
    const prod = production.has(`${name}@${version}`);
    const vulns = pkg.vulnerabilities ?? [];
    // Fail closed if the output format changes: a vulnerability in no group (or no `groups` at all) counts as its own
    // group, so a finding is never skipped.
    /** @type {{ ids: string[], max_severity?: string }[]} */
    const groups = Array.isArray(pkg.groups) ? [...pkg.groups] : [];
    for (const vuln of vulns) {
      if (!groups.some((g) => Array.isArray(g.ids) && g.ids.includes(vuln.id))) {
        groups.push({ ids: [vuln.id] });
      }
    }
    for (const group of groups) {
      const severity = rate(group, vulns);
      const line = `${name}@${version} ${prod ? 'prod' : 'dev '} ${severity.padEnd(8)} ${group.ids.join(', ')}`;
      if (prod && (severity === 'HIGH' || severity === 'CRITICAL' || severity === 'UNKNOWN')) {
        failing.push(line);
      } else {
        reported.push(line);
      }
    }
  }
}

if (reported.length > 0) {
  console.log(`Reported (not failing), ${String(reported.length)}:\n  ${reported.join('\n  ')}`);
}
if (failing.length > 0) {
  console.error(
    `High, Critical or unrated vulnerabilities in production dependencies, ${String(failing.length)}:\n  ${failing.join('\n  ')}`,
  );
  console.error(
    'Update the dependency, or accept the finding in osv-scanner.toml with a reason and an end date.',
  );
  process.exit(1);
}
console.log('No High or Critical vulnerabilities in production dependencies.');

/**
 * Severity of one advisory group: the GitHub label when an advisory has one, else from the CVSS score.
 * @param {{ ids: string[], max_severity?: string }} group
 * @param {{ id: string, database_specific?: { severity?: string } }[]} vulns
 */
function rate(group, vulns) {
  const order = ['LOW', 'MODERATE', 'HIGH', 'CRITICAL'];
  let best = -1;
  for (const vuln of vulns) {
    if (!group.ids.includes(vuln.id)) continue;
    const label = vuln.database_specific?.severity?.toUpperCase();
    const index = label === 'MEDIUM' ? 1 : order.indexOf(label ?? '');
    best = Math.max(best, index);
  }
  const score = Number.parseFloat(group.max_severity ?? '');
  if (!Number.isNaN(score)) {
    // CVSS v3/v4 bands: 9.0 critical, 7.0 high, 4.0 medium.
    best = Math.max(best, score >= 9 ? 3 : score >= 7 ? 2 : score >= 4 ? 1 : 0);
  }
  return best === -1 ? 'UNKNOWN' : order[best];
}

/**
 * @param {{ packages: Record<string, { name?: string, version?: string, dev?: boolean, link?: boolean }> }} lock
 */
function productionPackages(lock) {
  const names = new Set();
  for (const [key, entry] of Object.entries(lock.packages)) {
    // Only `dev` is development-only. `devOptional` (a devDependency that is also an optional dependency of a
    // production package) is still installed with `--omit dev`, so it counts as production.
    if (key === '' || entry.link === true || entry.dev === true) continue;
    const name = entry.name ?? key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);
    names.add(`${name}@${String(entry.version)}`);
  }
  return names;
}
