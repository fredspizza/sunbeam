/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Manage Harnesses (#160), the parts without VS Code: the ACP Registry catalog the panel browses, and the edits
 * it makes to the raw `sunbeam.harnesses` list (user settings). Entries are user input: unknown keys are kept.
 */
import { parseMcpServers } from '../mcp/mcpServers';
import { resolveRegistryLaunch } from './resolve';
import { parseStartPresets } from './startOptions';
import { type HarnessDefinition, type RegistryAgent, type RegistryDocument } from './types';

/** Pinned at the top of the registry browser (user decision on #160), in this order. */
const POPULAR_REGISTRY_IDS: readonly string[] = [
  'opencode',
  'goose',
  'github-copilot-cli',
  'gemini',
];

/** Where an agent is listed: Popular, the rest, or at the bottom (legacy, or no build for this platform). */
type CatalogGroup = 'popular' | 'available' | 'other';

export interface CatalogEntry {
  agentId: string;
  name: string;
  version?: string | undefined;
  description?: string | undefined;
  /** Distribution kinds the registry lists (`npx`, `binary`, `uvx`, …). */
  kinds: string[];
  group: CatalogGroup;
  /** Why it is at the bottom: legacy, or no distribution for this platform. */
  note?: string | undefined;
  /** False when it cannot run on this platform. */
  addable: boolean;
  /** The configured harness that already launches this agent. */
  addedAs?: { id: string; name: string; builtin: boolean } | undefined;
}

type ConfiguredHarness = Pick<HarnessDefinition, 'id' | 'displayName' | 'builtin' | 'registry'>;

/** A registry entry kept only for old installations: named "(Legacy …)" or "legacy ID", or archived. */
function legacyNote(agent: RegistryAgent): string | undefined {
  if (/\blegacy\b/i.test(agent.name) || /^archived\b/i.test(agent.description ?? ''))
    return `Legacy${agent.description ? `: ${agent.description}` : ''}`;
  return undefined;
}

/**
 * The registry's agents for the browser: Popular first (in `POPULAR_REGISTRY_IDS` order), then the others by
 * name, then legacy agents and those without a distribution for `platform`, each with the reason.
 */
export function registryCatalog(
  doc: RegistryDocument | undefined,
  platform: string | undefined,
  configured: readonly ConfiguredHarness[],
): CatalogEntry[] {
  if (!doc) return [];
  const entries = doc.agents.map((agent): CatalogEntry => {
    const launch = resolveRegistryLaunch(agent, platform);
    const legacy = legacyNote(agent);
    const added = configured.find((h) => h.registry?.agentId === agent.id);
    const popular = POPULAR_REGISTRY_IDS.includes(agent.id);
    return {
      agentId: agent.id,
      name: agent.name,
      version: agent.version,
      description: agent.description,
      kinds: Object.keys(agent.distribution ?? {}),
      group: launch.error || legacy ? 'other' : popular ? 'popular' : 'available',
      note: launch.error ?? legacy,
      addable: !launch.error,
      addedAs: added && { id: added.id, name: added.displayName, builtin: added.builtin === true },
    };
  });
  const rank = { popular: 0, available: 1, other: 2 };
  const popularIndex = (e: CatalogEntry) => POPULAR_REGISTRY_IDS.indexOf(e.agentId);
  return entries.sort(
    (a, b) =>
      rank[a.group] - rank[b.group] ||
      (a.group === 'popular' ? popularIndex(a) - popularIndex(b) : 0) ||
      a.name.localeCompare(b.name),
  );
}

// ---------------- edits to the raw sunbeam.harnesses list ----------------

export type RawEntry = Record<string, unknown>;

/** Harness ids: letters, digits, `.`, `_` or `-` (at most 64), like the MCP config tools. */
const ID = /^[A-Za-z0-9._-]{1,64}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The raw list's object entries (anything else in it is dropped on write, as VS Code would ignore it). */
export function rawEntries(value: unknown): RawEntry[] {
  return Array.isArray(value)
    ? value.filter((e): e is RawEntry => typeof e === 'object' && e !== null && !Array.isArray(e))
    : [];
}

const idOf = (e: RawEntry) => (typeof e['id'] === 'string' ? e['id'].trim() : '');

export function findEntry(list: readonly RawEntry[], id: string): RawEntry | undefined {
  return list.find((e) => idOf(e) === id);
}

/** A harness id for registry agent `agentId` that no harness uses yet: the agent id, else `-2`, `-3` … */
export function newHarnessId(agentId: string, taken: ReadonlySet<string>): string {
  const base = agentId.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 60) || 'agent';
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
}

/** Adds `{id, registryId}` (#160) at the end. */
export function addRegistryEntry(
  list: readonly RawEntry[],
  agentId: string,
  taken: ReadonlySet<string>,
): { list: RawEntry[]; id: string } {
  const id = newHarnessId(agentId, taken);
  return { list: [...list, { id, registryId: agentId }], id };
}

export function removeEntry(list: readonly RawEntry[], id: string): RawEntry[] {
  return list.filter((e) => idOf(e) !== id);
}

/**
 * Turns a harness on or off: `"enabled": false`, or the key removed. An entry left with only its id is removed
 * (a built-in without overrides needs no entry).
 */
export function setEnabledEntry(
  list: readonly RawEntry[],
  id: string,
  enabled: boolean,
): RawEntry[] {
  const existing = findEntry(list, id);
  if (!existing) return enabled ? [...list] : [...list, { id, enabled: false }];
  const { enabled: _old, ...rest } = existing;
  const next: RawEntry = enabled ? rest : { ...rest, enabled: false };
  if (Object.keys(next).every((k) => k === 'id')) return removeEntry(list, id);
  return list.map((e) => (e === existing ? next : e));
}

// ---------------- the edit form ----------------

/** Agent instructions (#55): the global setting, this harness's own text, or none. */
type InstructionsMode = 'global' | 'custom' | 'off';
type CwdChoice = '' | 'session' | 'workspace' | 'home';

/** What the panel's form edits; presets and MCP servers as JSON text (user decision on #160). */
export interface HarnessForm {
  displayName: string;
  command: string;
  /**
   * One argument per item, exactly as typed (empty and space-padded ones too). Null: not set, so a built-in or
   * registry harness keeps its default arguments (#160 review).
   */
  args: string[] | null;
  env: { name: string; value: string }[];
  cwdPolicy: CwdChoice;
  instructionsMode: InstructionsMode;
  agentInstructions: string;
  /** JSON text of the `presets` array; empty for none. */
  presets: string;
  /** JSON text of the `mcpServers` object; empty for none. */
  mcpServers: string;
}

const json = (v: unknown) => (v === undefined ? '' : JSON.stringify(v, null, 2));

/** The form for an entry (an empty one for a harness without an entry). */
export function formFromEntry(entry: RawEntry | undefined): HarnessForm {
  const e = entry ?? {};
  const str = (k: string) => (typeof e[k] === 'string' ? e[k] : '');
  const env = e['env'];
  const instructions = e['agentInstructions'];
  const cwd = e['cwdPolicy'];
  return {
    displayName: str('displayName'),
    command: str('command'),
    args: Array.isArray(e['args'])
      ? e['args'].filter((a): a is string => typeof a === 'string')
      : null,
    env:
      typeof env === 'object' && env !== null && !Array.isArray(env)
        ? Object.entries(env).flatMap(([name, value]) =>
            typeof value === 'string' ? [{ name, value }] : [],
          )
        : [],
    cwdPolicy: cwd === 'session' || cwd === 'workspace' || cwd === 'home' ? cwd : '',
    instructionsMode:
      typeof instructions !== 'string' ? 'global' : instructions === '' ? 'off' : 'custom',
    agentInstructions: typeof instructions === 'string' ? instructions : '',
    presets: json(e['presets']),
    mcpServers: json(e['mcpServers']),
  };
}

/** What the form may change for a harness. */
interface FormTarget {
  /** Set for a new custom harness: its id, checked against `taken`. */
  newId?: string | undefined;
  taken: ReadonlySet<string>;
  /** A built-in or registry harness launches without a command; a custom one needs it. */
  needsCommand: boolean;
}

/** The form's problems, in the order the fields appear; empty when it can be saved. */
export function formErrors(form: HarnessForm, target: FormTarget): string[] {
  const errors: string[] = [];
  if (target.newId !== undefined) {
    const id = target.newId.trim();
    if (!ID.test(id)) errors.push('The id uses letters, digits, ".", "_" or "-" (at most 64).');
    else if (target.taken.has(id)) errors.push(`A harness with the id "${id}" already exists.`);
  }
  if (target.needsCommand && !form.command.trim()) errors.push('Enter the command to launch.');
  const names = new Set<string>();
  for (const { name } of form.env) {
    const n = name.trim();
    if (!ENV_NAME.test(n))
      errors.push(
        n ? `"${n}" is not an environment variable name.` : 'An environment variable has no name.',
      );
    else if (names.has(n)) errors.push(`The environment variable ${n} is listed twice.`);
    names.add(n);
  }
  if (form.presets.trim()) {
    const parsed = parseJson(form.presets);
    if (parsed.error) errors.push(`Presets: ${parsed.error}`);
    else if (!Array.isArray(parsed.value))
      errors.push('Presets: expected a JSON array of presets.');
    // A template is kept and only logged when the settings load (#168), so it must not block saving.
    else
      parseStartPresets(
        parsed.value,
        'Presets',
        (m) => errors.push(m),
        () => undefined,
      );
  }
  if (form.mcpServers.trim()) {
    const parsed = parseJson(form.mcpServers);
    if (parsed.error) errors.push(`MCP servers: ${parsed.error}`);
    else if (
      typeof parsed.value !== 'object' ||
      parsed.value === null ||
      Array.isArray(parsed.value)
    )
      errors.push('MCP servers: expected a JSON object of servers by name.');
    // The parser sessions use: an entry it would leave out is an error here (#160 review).
    else
      parseMcpServers(parsed.value, 'MCP servers', 'harness', (m) =>
        errors.push(m.replace(/; ignored\.$/, '.')),
      );
  }
  return errors;
}

function parseJson(text: string): { value?: unknown; error?: string } {
  try {
    return { value: JSON.parse(text) as unknown };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * The entry with the form's values (call `formErrors` first). Keys the form does not edit (`registryId`,
 * `enabled`, `icon`, `startOptions`, …) are kept; an emptied field removes its key, so the harness falls back
 * to its default.
 */
export function entryFromForm(
  id: string,
  before: RawEntry | undefined,
  form: HarnessForm,
): RawEntry {
  const edited: RawEntry = {
    displayName: form.displayName.trim() || undefined,
    command: form.command.trim() || undefined,
    args: form.args ? [...form.args] : undefined,
    env: form.env.length
      ? Object.fromEntries(form.env.map(({ name, value }) => [name.trim(), value]))
      : undefined,
    cwdPolicy: form.cwdPolicy || undefined,
    agentInstructions:
      form.instructionsMode === 'global'
        ? undefined
        : form.instructionsMode === 'off'
          ? ''
          : form.agentInstructions,
    presets: form.presets.trim() ? (JSON.parse(form.presets) as unknown) : undefined,
    mcpServers: form.mcpServers.trim() ? (JSON.parse(form.mcpServers) as unknown) : undefined,
  };
  const kept = Object.entries(before ?? {}).filter(([key]) => key !== 'id' && !(key in edited));
  const set = Object.entries(edited).filter(([, value]) => value !== undefined);
  return Object.fromEntries([['id', id], ...kept, ...set]);
}

/** Replaces entry `id` (or appends it). */
export function putEntry(list: readonly RawEntry[], entry: RawEntry): RawEntry[] {
  const id = idOf(entry);
  return findEntry(list, id) ? list.map((e) => (idOf(e) === id ? entry : e)) : [...list, entry];
}
