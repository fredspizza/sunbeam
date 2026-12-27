/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

// SBOM of what ships (`npm run sbom`, part of `npm run release`, #333). The `sbom` script first has cyclonedx-npm
// write a CycloneDX SBOM of the production dependencies to out/sbom.raw.cdx.json; this script keeps only the
// packages with code in a production bundle (esbuild's metafile, the same source as THIRD_PARTY_NOTICES.md), so
// type-only packages and tree-shaken modules are not listed, and writes sunbeam-<version>.cdx.json next to the VSIX.
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { shippedInputs } from './bundles.mjs';

const root = path.resolve(import.meta.dirname, '..');
const raw = path.join(root, 'out', 'sbom.raw.cdx.json');
const { version } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const target = path.join(root, `sunbeam-${version}.cdx.json`);

/** @type {{ packages: Record<string, { name?: string, version?: string }> }} */
const lock = JSON.parse(readFileSync(path.join(root, 'package-lock.json'), 'utf8'));

// `name@version` of every shipped package. The lockfile key is the input path up to its innermost package folder,
// so a nested copy (node_modules/mermaid/node_modules/katex) gets its own version.
const shipped = new Set();
for (const input of await shippedInputs(root)) {
  const match = /^(?:.*\/)?node_modules\/(?:@[^/]+\/)?[^/]+/.exec(input);
  if (!match) continue;
  const key = match[0].slice(match[0].indexOf('node_modules/'));
  const entry = lock.packages[key];
  if (entry === undefined) throw new Error(`${key}: not in package-lock.json`);
  const name = entry.name ?? key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);
  shipped.add(`${name}@${String(entry.version)}`);
}

/**
 * @typedef {{ 'bom-ref': string, group?: string, name: string, version?: string, components?: unknown[] }} Component
 * @typedef {{ ref: string, dependsOn?: string[] }} Dependency
 */
/** @type {{ metadata: { component: Component }, components?: Component[], dependencies?: Dependency[] }} */
const bom = JSON.parse(readFileSync(raw, 'utf8'));
const all = bom.components ?? [];
if (all.some((c) => c.components !== undefined)) {
  throw new Error('Nested components: run cyclonedx-npm with --flatten-components.');
}

/** @param {Component} c */
const idOf = (c) => `${c.group === undefined ? '' : `${c.group}/`}${c.name}@${String(c.version)}`;
const kept = all.filter((c) => shipped.has(idOf(c)));
const keptRefs = new Set([bom.metadata.component['bom-ref'], ...kept.map((c) => c['bom-ref'])]);

// The dependency graph keeps only kept nodes; an edge through a dropped package (one with no code in the bundles)
// becomes a direct edge to the kept packages behind it.
const edges = new Map((bom.dependencies ?? []).map((d) => [d.ref, d.dependsOn ?? []]));
/** @param {string} ref */
function keptDependencies(ref) {
  const found = new Set();
  const seen = new Set([ref]);
  const queue = [...(edges.get(ref) ?? [])];
  while (queue.length > 0) {
    const next = /** @type {string} */ (queue.shift());
    if (seen.has(next)) continue;
    seen.add(next);
    if (keptRefs.has(next)) found.add(next);
    else queue.push(...(edges.get(next) ?? []));
  }
  return [...found].sort();
}

bom.components = kept;
bom.dependencies = [...keptRefs].sort().map((ref) => ({ ref, dependsOn: keptDependencies(ref) }));

const keptIds = new Set(kept.map(idOf));
const missing = [...shipped].filter((id) => !keptIds.has(id));
if (missing.length > 0) {
  throw new Error(`Shipped packages missing from the cyclonedx-npm SBOM: ${missing.join(', ')}`);
}

writeFileSync(target, `${JSON.stringify(bom, null, 2)}\n`, 'utf8');
console.log(
  `Wrote ${path.basename(target)}: ${String(kept.length)} shipped packages (of ${String(all.length)} production dependencies).`,
);
