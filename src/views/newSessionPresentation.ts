/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Pure QuickPick contents of the New Session flow (phase 7). No VS Code API; unit-tested in plain Node.
 */
import path from 'node:path';
import { type StartOptionsSpec, type StartPreset } from '../harness/startOptions';
import { type SessionRecord } from '../model/types';
import { type PickItem } from './sessionPresentation';

export const BROWSE_VALUE = '$browse';
const ISOLATION_CURRENT = 'current';
export const ISOLATION_WORKTREE = 'worktree';
/** Harnesses remembered as recently used (most recent first). */
const MAX_RECENT_HARNESSES = 10;
const MAX_RECENT_FOLDERS = 5;

export interface HarnessChoice {
  id: string;
  displayName: string;
  launchError?: string | undefined;
}

/** Most recently used first, then the rest in registry order. */
export function harnessItems(
  harnesses: readonly HarnessChoice[],
  recent: readonly string[],
): PickItem[] {
  const rank = (id: string) => {
    const i = recent.indexOf(id);
    return i < 0 ? Number.MAX_SAFE_INTEGER : i;
  };
  const sorted = harnesses
    .map((h, i) => ({ h, i }))
    .sort((a, b) => rank(a.h.id) - rank(b.h.id) || a.i - b.i);
  return sorted.map(({ h }, i) => ({
    label: h.displayName,
    description: [
      h.id,
      i === 0 && recent.includes(h.id) ? 'last used' : undefined,
      h.launchError ? `⚠ ${h.launchError}` : undefined,
    ]
      .filter(Boolean)
      .join(' · '),
    value: h.id,
    picked: i === 0,
  }));
}

/** Moves `id` to the front of the recently-used list. */
export function pushRecent(
  recent: readonly string[],
  id: string,
  max = MAX_RECENT_HARNESSES,
): string[] {
  return [id, ...recent.filter((r) => r !== id)].slice(0, max);
}

/**
 * Folder step: workspace folders, then recent session working directories that are not workspace folders
 * (most recent first, existing ones only — the caller filters), then "Browse…".
 */
export function folderItems(
  workspaceFolders: readonly { name: string; path: string }[],
  recentCwds: readonly string[],
): PickItem[] {
  const items: PickItem[] = workspaceFolders.map((f, i) => ({
    label: `$(root-folder) ${f.name}`,
    description: f.path,
    value: f.path,
    picked: i === 0,
  }));
  const folderPaths = new Set(workspaceFolders.map((f) => path.resolve(f.path)));
  const recent = recentCwds.filter((c) => !folderPaths.has(path.resolve(c)));
  if (recent.length) {
    items.push({ label: 'Recent', separator: true });
    for (const cwd of recent) {
      items.push({
        label: `$(history) ${path.basename(cwd) || cwd}`,
        description: cwd,
        value: cwd,
        ...(items.length === 1 ? { picked: true } : {}),
      });
    }
  }
  items.push({ label: '', separator: true });
  items.push({ label: '$(folder-opened) Browse…', value: BROWSE_VALUE });
  return items;
}

/** Distinct working directories of earlier sessions, most recent first. */
export function recentCwds(records: readonly SessionRecord[], max = MAX_RECENT_FOLDERS): string[] {
  const sorted = [...records].sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const r of sorted) {
    const key = path.resolve(r.cwd);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r.cwd);
    if (out.length >= max) break;
  }
  return out;
}

export function isolationItems(branch: string | undefined, head: string | undefined): PickItem[] {
  const where = branch ? `on ${branch}` : `detached at ${head?.slice(0, 7) ?? 'HEAD'}`;
  return [
    {
      label: '$(git-branch) Current branch',
      description: where,
      detail: 'Work in the folder as it is.',
      value: ISOLATION_CURRENT,
      picked: true,
    },
    {
      label: '$(list-tree) New worktree',
      description: 'new branch in its own folder',
      detail: 'git worktree add -b <branch> <path> <source>',
      value: ISOLATION_WORKTREE,
    },
  ];
}

/** Source branch step: the chosen (default: current) branch first, then the other local branches. */
export function sourceItems(
  branches: readonly string[],
  current: string | undefined,
  head: string | undefined,
  chosen: string | undefined,
): PickItem[] {
  const items: PickItem[] = [];
  if (!current && head) {
    items.push({ label: `HEAD`, description: `detached at ${head.slice(0, 7)}`, value: head });
  }
  const ordered = current ? [current, ...branches.filter((b) => b !== current)] : [...branches];
  for (const b of ordered) {
    items.push({ label: b, ...(b === current ? { description: 'current' } : {}), value: b });
  }
  const active = chosen ?? current ?? head;
  return items.map((i) => (i.value === active ? { ...i, picked: true } : i));
}

/** A session the harness reported through `session/list` (Import Sessions from Harness…). */
export interface ImportCandidate {
  sessionId: string;
  cwd: string;
  title?: string | undefined;
  updatedAt?: string | undefined;
}

/**
 * Multi-select items for importing harness sessions: most recently updated first, labelled by title (else the
 * short id), with the folder relative to its workspace folder when inside one. Nothing is preselected.
 */
export function importItems(
  candidates: readonly ImportCandidate[],
  workspaceFolders: readonly string[],
): PickItem[] {
  const folderLabel = (cwd: string) => {
    for (const root of workspaceFolders) {
      const rel = path.relative(root, cwd);
      if (!rel) return path.basename(root);
      if (!rel.startsWith('..') && !path.isAbsolute(rel))
        return path.join(path.basename(root), rel);
    }
    return cwd;
  };
  return [...candidates]
    .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
    .map((c) => ({
      label: c.title?.trim() || c.sessionId.slice(0, 8),
      description: [
        folderLabel(c.cwd),
        c.updatedAt ? c.updatedAt.slice(0, 16).replace('T', ' ') : '',
      ]
        .filter(Boolean)
        .join(' · '),
      detail: c.sessionId,
      value: c.sessionId,
    }));
}

/** The "no preset" choice of the Start Options step (#28): only the harness defaults. */
export const DEFAULTS_PRESET = '';

/** One line describing start options, e.g. `mode = plan · /remote-control (again on reconnect) · _meta`. */
export function describeStartOptions(o: StartOptionsSpec | undefined): string {
  if (!o) return '';
  return [
    ...o.configOptions.map((c) => `${c.configId} = ${String(c.value)}`),
    ...o.startupCommands.map((c) =>
      c.rerunOnReconnect ? `${c.text} (again on reconnect)` : c.text,
    ),
    ...(o.meta && Object.keys(o.meta).length ? ['_meta'] : []),
    // #159: a Custom MCP list (absent: Default, the default set).
    ...(o.mcpServers
      ? [`MCP servers: ${o.mcpServers.length ? o.mcpServers.join(', ') : 'none'}`]
      : []),
  ].join(' · ');
}

/** Start Options step: the harness defaults first, then its presets; `active` is picked. */
export function presetItems(
  harness: {
    startDefaults?: StartOptionsSpec | undefined;
    startPresets?: readonly StartPreset[] | undefined;
  },
  active: string | undefined,
): PickItem[] {
  const defaults = describeStartOptions(harness.startDefaults);
  return [
    {
      label: 'Defaults',
      description: defaults || 'start as configured',
      value: DEFAULTS_PRESET,
      picked: !active,
    },
    ...(harness.startPresets ?? []).map((p) => ({
      label: p.label,
      description: p.description,
      detail:
        [defaults && `${defaults} +`, describeStartOptions(p)].filter(Boolean).join(' ') ||
        undefined,
      value: p.id,
      picked: active === p.id,
    })),
  ];
}
