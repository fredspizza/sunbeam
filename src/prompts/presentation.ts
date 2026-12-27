/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/** How Prompt Library prompts (#131) are shown in the composer's `//` list and the Prompt Library view. Pure. */
import {
  activePrompts,
  type EffectiveLibrary,
  isGitHubPrompt,
  isTransformPrompt,
} from './libraryModel';
import { type IgnoredPrompt, type LibraryPrompt } from './types';
import { bodySummary } from './variables';

/** Where a prompt comes from, in words. */
export function sourceLabel(p: LibraryPrompt): string {
  switch (p.source) {
    case 'builtin':
      return p.edited ? 'Built-in (edited)' : 'Built-in';
    case 'user':
      return p.builtinId ? 'User (replaces a built-in)' : 'User';
    case 'workspace':
      return p.builtinId ? 'Repository (replaces a built-in)' : 'Repository';
  }
}

/** The description, or the start of the body when there is none. */
function promptDescription(p: LibraryPrompt): string {
  return p.description.trim() || bodySummary(p.body);
}

/**
 * The composer's `//` list: the prompts in use, not those hidden by a repository prompt, nor transforms (#134:
 * they need the prompt editor's text), nor GitHub prompts (#154: they need an issue or pull request row).
 */
export function composerPrompts(
  lib: EffectiveLibrary,
): { id: string; name: string; description: string; source: string }[] {
  return activePrompts(lib)
    .filter((p) => !isTransformPrompt(p) && !isGitHubPrompt(p))
    .map((p) => ({
      id: p.id,
      name: p.name,
      description: promptDescription(p),
      source: sourceLabel(p),
    }));
}

/** A row of the Prompt Library view. */
export interface PromptRow {
  id: string;
  label: string;
  description: string;
  tooltip: string;
  /** Codicon id. */
  icon: string;
  /** `sunbeam.prompt.<source>[.deletable]`, or `sunbeam.prompt.ignored`. */
  contextValue: string;
}

/** The row's source tag; none when grouped, as the group says it (an edited built-in keeps `edited`). */
function sourceTag(p: LibraryPrompt, grouped: boolean): string | undefined {
  if (p.source === 'builtin') {
    if (p.edited) return grouped ? 'edited' : 'built-in, edited';
    return grouped ? undefined : 'built-in';
  }
  if (grouped) return undefined;
  return p.source === 'user' ? 'user' : 'repository';
}

/**
 * A row of the view. `grouped` (#146): the row sits under its source's group, so the plain source tag is left out
 * (`edited` stays).
 */
export function promptRow(p: LibraryPrompt, lib: EffectiveLibrary, grouped = false): PromptRow {
  const tags = [
    p.required ? 'required' : undefined,
    sourceTag(p, grouped),
    Object.keys(p.overrides).length ? `${Object.keys(p.overrides).length} override(s)` : undefined,
  ].filter((t): t is string => t !== undefined);
  const shadow = p.shadowedBy ? lib.prompts.find((q) => q.id === p.shadowedBy) : undefined;
  const shadowKind = shadow?.source === 'user' ? 'your prompt' : 'the repository prompt';
  if (shadow) tags.unshift(`replaced by ${shadowKind}`);
  const tooltip = [
    p.name,
    promptDescription(p),
    `From: ${sourceLabel(p)}${p.file ? ` (${p.file})` : ''}`,
    p.required ? 'Required: used by Sunbeam, so it can be edited but not deleted.' : undefined,
    Object.keys(p.overrides).length
      ? `Overrides for: ${Object.keys(p.overrides).join(', ')}`
      : undefined,
    shadow ? `Not used here: ${shadowKind} "${shadow.name}" replaces it.` : undefined,
  ]
    .filter((l): l is string => l !== undefined && l !== '')
    .join('\n');
  return {
    id: p.id,
    label: p.name,
    description: tags.join(' · '),
    tooltip,
    icon: shadow
      ? 'circle-slash'
      : p.required
        ? 'lock'
        : p.source === 'workspace'
          ? 'repo'
          : p.source === 'user'
            ? 'account'
            : 'book',
    contextValue: `sunbeam.prompt.${p.source}${p.required ? '' : '.deletable'}`,
  };
}

export function ignoredRow(i: IgnoredPrompt): PromptRow {
  return {
    id: `ignored:${i.file}`,
    label: i.name,
    description: 'not used',
    tooltip: `${i.file}\n${i.reason}`,
    icon: 'warning',
    contextValue: 'sunbeam.prompt.ignored',
  };
}

/** A group of the view when grouped by source (#146). */
type PromptGroupKind = LibraryPrompt['source'] | 'ignored';

export interface PromptGroup {
  kind: PromptGroupKind;
  /** Tree item id, stable so VS Code keeps the collapse state. */
  id: string;
  label: string;
  prompts: LibraryPrompt[];
  ignored: IgnoredPrompt[];
}

const GROUPS: readonly { kind: PromptGroupKind; label: string }[] = [
  { kind: 'builtin', label: 'Built-in' },
  { kind: 'user', label: 'User' },
  { kind: 'workspace', label: 'Repository' },
  { kind: 'ignored', label: 'Not used' },
];

/**
 * The view's groups, in order: Built-in, User, Repository, then Not used (repository prompt files that are
 * ignored). Empty groups are left out; prompts keep the library's order (by name).
 */
export function promptGroups(lib: EffectiveLibrary): PromptGroup[] {
  return GROUPS.map(({ kind, label }) => ({
    kind,
    id: `group:${kind}`,
    label,
    prompts: kind === 'ignored' ? [] : lib.prompts.filter((p) => p.source === kind),
    ignored: kind === 'ignored' ? lib.ignored : [],
  })).filter((g) => g.prompts.length + g.ignored.length > 0);
}
