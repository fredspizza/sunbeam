/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';

/** Golden files live in the source tree (`test/golden/`); test bundles run from `out/test/<suite>/`. */
const GOLDEN_DIR = path.resolve(__dirname, '..', '..', '..', 'test', 'golden');

/** Replaces run-specific values so dumps are comparable across runs and machines. */
export function normalizeDump(dump: unknown, replacements: [string, string][]): unknown {
  let text = JSON.stringify(dump, null, 2);
  for (const [from, to] of replacements) text = text.split(from).join(to);
  text = text.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, '<time>');
  // Local message ids count per process and request keys are random: number them in order of appearance instead.
  const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
  for (const [prefix, id] of [
    ['local', '(?:[a-z0-9]+-)?\\d+'],
    ['permission', uuid],
    ['elicitation', uuid],
  ] as const) {
    const seen = new Map<string, string>();
    text = text.replace(new RegExp(`"${prefix}-${id}"`, 'g'), (m) => {
      if (!seen.has(m)) seen.set(m, `"${prefix}-<${seen.size + 1}>"`);
      return seen.get(m) ?? m;
    });
  }
  return JSON.parse(text);
}

/** Compares with `test/golden/<name>.json`; `UPDATE_GOLDEN=1` rewrites the file instead. */
export async function assertGolden(name: string, actual: unknown): Promise<void> {
  const file = path.join(GOLDEN_DIR, `${name}.json`);
  if (process.env['UPDATE_GOLDEN'] === '1') {
    await fs.mkdir(GOLDEN_DIR, { recursive: true });
    await fs.writeFile(file, `${JSON.stringify(actual, null, 2)}\n`, 'utf8');
    return;
  }
  const expected: unknown = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.deepEqual(
    actual,
    expected,
    `store dump differs from ${file} (run with UPDATE_GOLDEN=1 to accept)`,
  );
}
