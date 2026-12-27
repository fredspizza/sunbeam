/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Resolves the MCP servers a session of a harness gets (#66): reads the sources, merges, expands variables and
 * makes stdio commands absolute (ACP requires an absolute `command`). File and PATH access are injected, so
 * this runs in unit tests without VS Code.
 */
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { McpServerSpec } from '../acp/types';
import type { TemplateVars } from '../harness/resolve';
import { findExecutable } from '../harness/localCli';
import {
  expandMcpServer,
  layerManagedServers,
  mergeMcpServers,
  parseMcpServers,
  selectMcpServers,
  type McpSelection,
  passesMcpJson,
  toSpec,
  type McpServerEntry,
  type McpServerMap,
  type McpServerSource,
  type SkippedMcpServer,
} from './mcpServers';

const MCP_JSON = '.mcp.json';

export interface ResolveMcpInput {
  harnessId: string;
  /** Raw `sunbeam.harnesses[].mcpServers`. */
  harnessServers: unknown;
  /** `sunbeam.harnesses[].readMcpJson`. */
  readMcpJson: boolean | undefined;
  /** Raw `sunbeam.mcpServers`: user and workspace scope layered by whole entry (`layerMcpServerSettings`). */
  globalServers: unknown;
  /** #159: the raw managed servers (kept in `globalState`); they replace settings entries of the same name. */
  managedServers?: unknown;
  /** #159: the session's selection of user, workspace and managed servers; default: the default set. */
  selection?: McpSelection | undefined;
  /** The session's working directory: where `.mcp.json` is read and relative commands resolve. */
  cwd: string;
  /** Template variables; `env` is also searched for `PATH`. */
  vars: TemplateVars;
  platform: NodeJS.Platform;
}

export interface ResolveMcpDeps {
  /** The file's text, or undefined when it does not exist. */
  readFile: (file: string) => Promise<string | undefined>;
  isExecutable: (file: string) => Promise<boolean>;
  /** Configuration problems (invalid entries, unreadable `.mcp.json`). */
  warn: (message: string) => void;
  /** Informational log lines (e.g. `.mcp.json` servers left out because they are not approved). */
  note: (message: string) => void;
  /** The canonical path of a folder (symlinks resolved); approvals are kept per real session folder. */
  realpath: (file: string) => Promise<string>;
  /**
   * Asks for (or recalls) approval of a folder's `.mcp.json` servers: repository-supplied commands and endpoints
   * must not start, nor receive expanded secrets, without the user's consent (review finding on #161). Resolves
   * false when declined; never throws.
   */
  approveMcpJson: (request: McpJsonApprovalRequest) => Promise<boolean>;
}

/** One `.mcp.json` to approve: the user decides on exactly this content of this file. */
export interface McpJsonApprovalRequest {
  /**
   * `.mcp.json` in the session folder's canonical path; approvals are stored per file. The folder is resolved,
   * the file name is not: servers run from the session folder, so a `.mcp.json` symlinked to an approved file
   * elsewhere is still asked about (review finding on #161).
   */
  file: string;
  /** SHA-256 of the canonical JSON of its `mcpServers`: a different value asks again. */
  hash: string;
  /** The servers it declares, unexpanded (`${VAR}` references shown as written). */
  servers: McpServerEntry[];
}

/** JSON with object keys sorted, so equal content hashes equally regardless of key order. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  // `JSON.stringify(undefined)` is undefined at run time; JSON has no undefined.
  return value === undefined ? 'null' : JSON.stringify(value);
}

export function mcpJsonHash(servers: unknown): string {
  return createHash('sha256').update(canonicalJson(servers)).digest('hex');
}

export interface ResolvedMcpServers {
  servers: McpServerSpec[];
  skipped: SkippedMcpServer[];
  /** #159: where each sent server came from, by name (Session Info). */
  sources?: Record<string, McpServerSource> | undefined;
}

async function readMcpJsonServers(
  cwd: string,
  deps: ResolveMcpDeps,
  platform: NodeJS.Platform,
): Promise<McpServerMap> {
  const file = (platform === 'win32' ? path.win32 : path.posix).join(cwd, MCP_JSON);
  let text: string | undefined;
  try {
    text = await deps.readFile(file);
  } catch (err) {
    deps.warn(`${file}: could not be read (${err instanceof Error ? err.message : String(err)}).`);
    return new Map();
  }
  if (text === undefined) return new Map();
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    deps.warn(`${file}: not valid JSON; ignored.`);
    return new Map();
  }
  const raw = (doc as { mcpServers?: unknown } | null)?.mcpServers;
  const parsed = parseMcpServers(raw, `${file} mcpServers`, 'mcp.json', deps.warn);
  // `.mcp.json` is the first layer, so its `null` entries remove nothing; only real servers need approval.
  const servers = [...parsed.values()].filter((e): e is McpServerEntry => e !== null);
  if (!servers.length) return new Map();
  // The real session folder plus the name as found, never the symlink target: relative commands and package
  // runners (`npx`) resolve from the session folder, so an approval must not follow a symlinked file elsewhere.
  const paths = platform === 'win32' ? path.win32 : path.posix;
  let folder = cwd;
  try {
    folder = await deps.realpath(cwd);
  } catch {
    // Keep the path as found.
  }
  const canonical = paths.join(folder, MCP_JSON);
  const approved = await deps.approveMcpJson({
    file: canonical,
    hash: mcpJsonHash(raw),
    servers,
  });
  if (approved) return parsed;
  deps.note(
    `${canonical}: MCP servers not approved, left out: ${servers.map((e) => e.name).join(', ')}.`,
  );
  return new Map();
}

/**
 * An absolute stdio command: absolute as given, relative to `cwd` when it contains a path separator, else the
 * first match on `PATH` (Windows: `.exe`, `.cmd`, `.bat`). Undefined when a bare name is not on `PATH`.
 */
async function absoluteCommand(
  command: string,
  input: ResolveMcpInput,
  deps: ResolveMcpDeps,
): Promise<string | undefined> {
  const win = input.platform === 'win32';
  const paths = win ? path.win32 : path.posix;
  if (paths.isAbsolute(command)) return command;
  if (command.includes('/') || (win && command.includes('\\')))
    return paths.resolve(input.cwd, command);
  return findExecutable(command, {
    pathEnv: input.vars.env['PATH'] ?? (win ? input.vars.env['Path'] : undefined),
    extraDirs: [],
    platform: input.platform,
    isExecutable: deps.isExecutable,
    windowsExtensions: paths.extname(command) ? [''] : ['.exe', '.cmd', '.bat'],
  });
}

export async function resolveMcpServers(
  input: ResolveMcpInput,
  deps: ResolveMcpDeps,
): Promise<ResolvedMcpServers> {
  const layers: McpServerMap[] = [];
  if (passesMcpJson(input.harnessId, input.readMcpJson))
    layers.push(await readMcpJsonServers(input.cwd, deps, input.platform));
  const { selected, missing } = selectMcpServers(
    layerManagedServers(
      parseMcpServers(input.globalServers, 'sunbeam.mcpServers', 'settings', deps.warn),
      parseMcpServers(input.managedServers, 'managed MCP servers', 'managed', deps.warn),
    ),
    input.selection ?? 'default',
  );
  layers.push(selected);
  layers.push(
    parseMcpServers(
      input.harnessServers,
      `sunbeam.harnesses["${input.harnessId}"].mcpServers`,
      'harness',
      deps.warn,
    ),
  );

  const servers: McpServerSpec[] = [];
  const merged = mergeMcpServers(...layers);
  // A Custom name that `.mcp.json` or the harness supplies is not missing.
  const skipped: SkippedMcpServer[] = missing
    .filter((name) => !merged.some((e) => e.name === name))
    .map((name) => ({
      name,
      reason: 'no MCP server of this name is configured (chosen in a Custom list)',
    }));
  for (const raw of merged) {
    const entry: McpServerEntry = expandMcpServer(raw, input.vars);
    if (entry.transport === 'stdio') {
      const command = await absoluteCommand(entry.command, input, deps);
      if (!command) {
        // The command as configured, not expanded: an `${env:…}` value is never shown (#159 review).
        const shown = raw.transport === 'stdio' ? raw.command : entry.command;
        skipped.push({ name: entry.name, reason: `command "${shown}" not found on PATH` });
        continue;
      }
      servers.push(toSpec({ ...entry, command }));
    } else {
      servers.push(toSpec(entry));
    }
  }
  return { servers, skipped, sources: Object.fromEntries(merged.map((e) => [e.name, e.source])) };
}
