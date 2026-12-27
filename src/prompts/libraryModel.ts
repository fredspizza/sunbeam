/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * The effective Prompt Library (#131) from its three sources, and the edits to the user's library. Pure.
 *
 * - Built-ins ship with Sunbeam. An edited built-in is stored in the user library under the built-in's id and
 *   always wins over the shipped text; an unedited one follows the shipped text. Optional built-ins can be
 *   deleted (remembered), required ones cannot.
 * - The user's own prompts live in the user library (VS Code extension state, synced). One with an optional
 *   built-in's name (compared case-insensitively) replaces that built-in (#223).
 * - Repository prompts (`.sunbeam/prompts/*.md`) win over a user-level prompt with the same name (compared
 *   case-insensitively). One that would replace a required prompt is used only in a trusted workspace.
 */
import { BUILTIN_PROMPTS, type BuiltinPrompt, RENAMED_BUILTIN_IDS } from './builtins';
import { type IgnoredPrompt, type LibraryPrompt, type PromptContent } from './types';
import { isGitHubBody, isTransformBody } from './variables';

/** A prompt in the user library: an edited built-in (`id` = the built-in's id) or the user's own. */
interface StoredPrompt extends PromptContent {
  id: string;
}

export interface UserLibraryState {
  prompts: StoredPrompt[];
  /** Optional built-ins the user deleted. */
  deletedBuiltins: string[];
}

export const EMPTY_USER_LIBRARY: UserLibraryState = { prompts: [], deletedBuiltins: [] };

/** A file in `.sunbeam/prompts/`: parsed, or why it could not be. */
export type WorkspacePromptFile =
  { file: string; prompt: PromptContent } | { file: string; error: string };

export interface EffectiveLibrary {
  /** Every prompt, sorted by name; shadowed user-level prompts included (`shadowedBy`). */
  prompts: LibraryPrompt[];
  ignored: IgnoredPrompt[];
  /** The workspace is trusted: repository prompts may replace required ones. */
  trusted: boolean;
}

const USER_PREFIX = 'user:';
const WORKSPACE_PREFIX = 'workspace:';

function isUserPromptId(id: string): boolean {
  return id.startsWith(USER_PREFIX);
}

export function workspacePromptId(file: string): string {
  return `${WORKSPACE_PREFIX}${file}`;
}

function isStringRecord(v: unknown): v is Record<string, string> {
  return (
    typeof v === 'object' &&
    v !== null &&
    !Array.isArray(v) &&
    Object.values(v).every((x) => typeof x === 'string')
  );
}

/** A stored id under its current name: a renamed built-in's old id becomes the new one (#223). */
function currentId(id: string): string {
  return Object.hasOwn(RENAMED_BUILTIN_IDS, id) ? (RENAMED_BUILTIN_IDS[id] ?? id) : id;
}

/** A current id as it is stored: a renamed built-in keeps its old id in extension state (#223). */
function storedId(id: string): string {
  return Object.entries(RENAMED_BUILTIN_IDS).find(([, to]) => to === id)?.[0] ?? id;
}

/**
 * The user library as written to extension state: renamed built-ins under their old ids (#223), which every
 * Sunbeam version knows. `parseUserLibrary` maps them back.
 */
export function storedUserLibrary(state: UserLibraryState): UserLibraryState {
  return {
    prompts: state.prompts.map((p) => ({ ...p, id: storedId(p.id) })),
    deletedBuiltins: state.deletedBuiltins.map(storedId),
  };
}

/**
 * The user library from extension state (untrusted: anything malformed is dropped). Renamed built-ins' old ids
 * are read as the new ones.
 */
export function parseUserLibrary(raw: unknown): UserLibraryState {
  if (typeof raw !== 'object' || raw === null) return EMPTY_USER_LIBRARY;
  const r = raw as Record<string, unknown>;
  const prompts: StoredPrompt[] = [];
  const seen = new Set<string>();
  for (const p of Array.isArray(r['prompts']) ? (r['prompts'] as unknown[]) : []) {
    if (typeof p !== 'object' || p === null) continue;
    const o = p as Record<string, unknown>;
    const id = typeof o['id'] === 'string' ? currentId(o['id']) : undefined;
    const name = o['name'];
    const body = o['body'];
    if (typeof id !== 'string' || typeof name !== 'string' || typeof body !== 'string') continue;
    if (!name.trim() || seen.has(id)) continue;
    if (!isUserPromptId(id) && !BUILTIN_PROMPTS.some((b) => b.id === id)) continue;
    seen.add(id);
    const description = o['description'];
    const overrides = o['overrides'];
    prompts.push({
      id,
      name,
      description: typeof description === 'string' ? description : '',
      body,
      overrides: isStringRecord(overrides) ? { ...overrides } : {},
    });
  }
  const deleted = Array.isArray(r['deletedBuiltins'])
    ? (r['deletedBuiltins'] as unknown[])
        .filter((id): id is string => typeof id === 'string')
        .map(currentId)
        .filter((id) => BUILTIN_PROMPTS.some((b) => b.id === id && !b.required))
    : [];
  return { prompts, deletedBuiltins: [...new Set(deleted)] };
}

const key = (name: string) => name.trim().toLocaleLowerCase();

function sameContent(a: PromptContent, b: PromptContent): boolean {
  const entries = (o: Record<string, string>) =>
    Object.entries(o)
      .filter(([, v]) => v.trim() !== '')
      .sort(([x], [y]) => x.localeCompare(y));
  return (
    a.name === b.name &&
    a.description === b.description &&
    a.body.trimEnd() === b.body.trimEnd() &&
    JSON.stringify(entries(a.overrides)) === JSON.stringify(entries(b.overrides))
  );
}

function userLevel(user: UserLibraryState, builtins: readonly BuiltinPrompt[]): LibraryPrompt[] {
  const out: LibraryPrompt[] = [];
  for (const b of builtins) {
    if (!b.required && user.deletedBuiltins.includes(b.id)) continue;
    const edit = user.prompts.find((p) => p.id === b.id);
    const content = edit ?? b;
    out.push({
      id: b.id,
      name: content.name,
      description: content.description,
      body: content.body,
      overrides: { ...content.overrides },
      source: 'builtin',
      required: b.required,
      builtinId: b.id,
      edited: edit !== undefined,
    });
  }
  for (const p of user.prompts) {
    if (!isUserPromptId(p.id)) continue;
    // The user's own prompt with an optional built-in's name replaces it (#223), like a repository prompt does:
    // it may predate the built-in, and `/<command>` should reach the user's prompt.
    const replaced = out.find(
      (b) => b.source === 'builtin' && !b.required && !b.shadowedBy && key(b.name) === key(p.name),
    );
    if (replaced) replaced.shadowedBy = p.id;
    out.push({
      ...p,
      overrides: { ...p.overrides },
      source: 'user',
      required: false,
      builtinId: replaced?.builtinId,
      edited: false,
    });
  }
  return out;
}

export function effectiveLibrary(input: {
  user: UserLibraryState;
  workspace: readonly WorkspacePromptFile[];
  trusted: boolean;
  builtins?: readonly BuiltinPrompt[] | undefined;
}): EffectiveLibrary {
  const prompts = userLevel(input.user, input.builtins ?? BUILTIN_PROMPTS);
  const ignored: IgnoredPrompt[] = [];
  const workspaceNames = new Set<string>();
  const files = [...input.workspace].sort((a, b) => a.file.localeCompare(b.file));
  for (const f of files) {
    if ('error' in f) {
      ignored.push({ name: f.file, file: f.file, reason: f.error });
      continue;
    }
    const k = key(f.prompt.name);
    if (workspaceNames.has(k)) {
      ignored.push({
        name: f.prompt.name,
        file: f.file,
        reason: 'Another repository prompt has the same name.',
      });
      continue;
    }
    const replaced = prompts.find(
      (p) => p.source !== 'workspace' && !p.shadowedBy && key(p.name) === k,
    );
    if (replaced?.required && !input.trusted) {
      ignored.push({
        name: f.prompt.name,
        file: f.file,
        reason: `It would replace the required prompt "${replaced.name}", which repository prompts may do only in a trusted workspace.`,
      });
      continue;
    }
    workspaceNames.add(k);
    const id = workspacePromptId(f.file);
    if (replaced) replaced.shadowedBy = id;
    prompts.push({
      ...f.prompt,
      overrides: { ...f.prompt.overrides },
      id,
      source: 'workspace',
      required: false,
      builtinId: replaced?.builtinId,
      edited: false,
      file: f.file,
    });
  }
  prompts.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  return { prompts, ignored, trusted: input.trusted };
}

/** The prompts the composer offers: not hidden by a repository prompt. */
export function activePrompts(lib: EffectiveLibrary): LibraryPrompt[] {
  return lib.prompts.filter((p) => !p.shadowedBy);
}

/** The prompt that stands for built-in `builtinId` now (a repository replacement, an edited or the shipped one). */
export function promptForBuiltin(
  lib: EffectiveLibrary,
  builtinId: string,
): LibraryPrompt | undefined {
  return activePrompts(lib).find((p) => p.builtinId === builtinId);
}

/** A transform (#134): its default body or an override uses `{{input}}`. */
export function isTransformPrompt(prompt: PromptContent): boolean {
  return [prompt.body, ...Object.values(prompt.overrides)].some(isTransformBody);
}

/** #154: its default body or an override quotes a GitHub issue or pull request (the GitHub views fill those). */
export function isGitHubPrompt(prompt: PromptContent): boolean {
  return [prompt.body, ...Object.values(prompt.overrides)].some(isGitHubBody);
}

/** The prompts the prompt editor's Improve menu lists (#134): the transforms in use. */
export function transformPrompts(lib: EffectiveLibrary): LibraryPrompt[] {
  return activePrompts(lib).filter(isTransformPrompt);
}

/** The body for a session of `harnessId`: its override when it has text, else the default. */
export function bodyFor(prompt: PromptContent, harnessId: string | undefined): string {
  const override = harnessId === undefined ? undefined : prompt.overrides[harnessId];
  return override?.trim() ? override : prompt.body;
}

/**
 * Why `name` cannot be used for a prompt saved to `target`, or undefined. Names are unique within a library
 * (case-insensitively); `exceptId` is the prompt being edited.
 */
export function nameError(
  lib: EffectiveLibrary,
  name: string,
  target: 'user' | 'workspace',
  exceptId?: string,
): string | undefined {
  if (!name.trim()) return 'Enter a name.';
  if (/[\n\r]/.test(name)) return 'The name must be one line.';
  // The user's own prompt may take an optional built-in's name: it replaces the built-in (#223).
  const editing = exceptId === undefined ? undefined : lib.prompts.find((p) => p.id === exceptId);
  const own = target === 'user' && (editing === undefined || editing.source === 'user');
  const optionalBuiltin = editing?.source === 'builtin' && !editing.required;
  const clash = lib.prompts.find(
    (p) =>
      p.id !== exceptId &&
      (target === 'workspace' ? p.source === 'workspace' : p.source !== 'workspace') &&
      !(own && p.source === 'builtin' && !p.required) &&
      !(optionalBuiltin && p.source === 'user') &&
      key(p.name) === key(name),
  );
  return clash
    ? `A ${target === 'workspace' ? 'repository' : 'user'} prompt named "${clash.name}" already exists.`
    : undefined;
}

/**
 * #133: the active repository prompt that would hide a user-level prompt saved as `name` in this workspace, or
 * undefined. Only a new clash counts: a new prompt, or one renamed to that name (`exceptId` is the prompt being
 * edited). Ignored repository prompts are not in `lib.prompts`, so they never count, and neither does one that
 * would replace a required prompt renamed to its name in an untrusted workspace: `effectiveLibrary` ignores it then.
 */
export function repositoryReplacement(
  lib: EffectiveLibrary,
  name: string,
  target: 'user' | 'workspace',
  exceptId?: string,
): LibraryPrompt | undefined {
  if (target !== 'user') return undefined;
  const k = key(name);
  const editing = exceptId === undefined ? undefined : lib.prompts.find((p) => p.id === exceptId);
  if (editing && key(editing.name) === k) return undefined;
  if (editing?.required && !lib.trusted) return undefined;
  return lib.prompts.find((p) => p.source === 'workspace' && !p.shadowedBy && key(p.name) === k);
}

/**
 * Saves a user-level prompt: an edited built-in under its id (unedited again when it equals the shipped text),
 * or the user's own prompt (`user:` id).
 */
export function saveUserPrompt(
  state: UserLibraryState,
  id: string,
  content: PromptContent,
  builtins: readonly BuiltinPrompt[] = BUILTIN_PROMPTS,
): UserLibraryState {
  const builtin = builtins.find((b) => b.id === id);
  if (!builtin && !isUserPromptId(id)) throw new Error(`Not a user-level prompt: ${id}`);
  const rest = state.prompts.filter((p) => p.id !== id);
  const stored: StoredPrompt = {
    id,
    name: content.name.trim(),
    description: content.description.trim(),
    body: content.body,
    overrides: Object.fromEntries(
      Object.entries(content.overrides).filter(([, v]) => v.trim() !== ''),
    ),
  };
  const unchanged = builtin && sameContent(stored, builtin);
  return { ...state, prompts: unchanged ? rest : [...rest, stored] };
}

/** Deletes a user-level prompt; required built-ins cannot be deleted. */
export function deleteUserPrompt(
  state: UserLibraryState,
  id: string,
  builtins: readonly BuiltinPrompt[] = BUILTIN_PROMPTS,
): UserLibraryState {
  const builtin = builtins.find((b) => b.id === id);
  if (builtin?.required) throw new Error(`"${builtin.name}" is required and cannot be deleted.`);
  const prompts = state.prompts.filter((p) => p.id !== id);
  return builtin
    ? { prompts, deletedBuiltins: [...new Set([...state.deletedBuiltins, id])] }
    : { ...state, prompts };
}

/** Discards the user's edits of a built-in: the shipped text applies again. */
export function resetBuiltin(state: UserLibraryState, id: string): UserLibraryState {
  return { ...state, prompts: state.prompts.filter((p) => p.id !== id) };
}
