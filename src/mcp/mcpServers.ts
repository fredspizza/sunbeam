/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * MCP servers passed to agents on session setup (#66). Three sources, later ones winning on a name clash:
 * the workspace `.mcp.json` (skipped for harnesses that read it themselves), the session's selection (#159) of the
 * user, workspace and managed servers (`sunbeam.mcpServers` in user and workspace settings, and the managed servers
 * kept in `globalState`; managed replaces workspace, workspace replaces user, each as a whole entry, see
 * `layerMcpServerSettings` and `layerManagedServers`), and a harness's own `sunbeam.harnesses[].mcpServers`. A `null`
 * entry removes a server of the same name from the earlier sources. Pure: no VS Code API, no file system.
 */
import type { McpServerSpec, McpSupport, McpTransport } from '../acp/types';
import { expandTemplate, type TemplateVars } from '../harness/resolve';

export type McpServerSource = 'mcp.json' | 'settings' | 'managed' | 'harness';

/** A parsed, not yet expanded server entry. */
export type McpServerEntry =
  | {
      transport: 'stdio';
      name: string;
      source: McpServerSource;
      /** #159: in the default set (the entry's `default` field; absent = in). */
      inDefault: boolean;
      command: string;
      args: string[];
      env: Record<string, string>;
    }
  | {
      transport: 'http' | 'sse';
      name: string;
      source: McpServerSource;
      /** #159: in the default set (the entry's `default` field; absent = in). */
      inDefault: boolean;
      url: string;
      headers: Record<string, string>;
    };

/** Name → entry, or `null` to remove a server of that name from an earlier source. */
export type McpServerMap = ReadonlyMap<string, McpServerEntry | null>;

/** A configured server that is not sent, and why (logged; shown once per harness and server). */
export interface SkippedMcpServer {
  name: string;
  reason: string;
}

/** Harnesses that load the workspace `.mcp.json` themselves; they don't get it again by default. */
const READS_MCP_JSON_NATIVELY = new Set(['claude-agent']);

/** Whether a harness gets the `.mcp.json` servers: its `readMcpJson` setting, else all but Claude Agent. */
export function passesMcpJson(harnessId: string, readMcpJson: boolean | undefined): boolean {
  return readMcpJson ?? !READS_MCP_JSON_NATIVELY.has(harnessId);
}

const TRANSPORTS: readonly string[] = ['stdio', 'http', 'sse'];

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** A `{NAME: value}` map of strings, or undefined (with a warning) when it is anything else. */
function stringMap(
  raw: unknown,
  at: string,
  warn: (m: string) => void,
): Record<string, string> | undefined {
  if (raw === undefined || raw === null) return {};
  if (isRecord(raw) && Object.values(raw).every((v) => typeof v === 'string'))
    return raw as Record<string, string>;
  warn(`${at}: expected an object of strings; server ignored.`);
  return undefined;
}

/**
 * `sunbeam.mcpServers` from the user and workspace scopes, by name: a workspace entry replaces the user entry of the
 * same name as a whole. VS Code's own merge (`getConfiguration().get`) is deep, so a workspace entry would inherit the
 * user entry's `args`, `env` or `headers` it does not set, and launch with values nobody saw together (review
 * finding on #158). A workspace value that is not an object is passed on as is (the parser reports it).
 */
export function layerMcpServerSettings(user: unknown, workspace: unknown): unknown {
  if (workspace === undefined || workspace === null) return user;
  if (!isRecord(workspace) || !isRecord(user)) return workspace;
  return { ...user, ...workspace };
}

/**
 * #159: the managed servers (kept in `globalState`) over the user and workspace `sunbeam.mcpServers` (already layered
 * by `layerMcpServerSettings`): a managed entry replaces a settings entry of the same name as a whole.
 */
export function layerManagedServers(
  settings: ReadonlyMap<string, McpServerEntry | null>,
  managed: ReadonlyMap<string, McpServerEntry | null>,
): Map<string, McpServerEntry | null> {
  const out = new Map(settings);
  for (const [name, entry] of managed) out.set(name, entry);
  return out;
}

/**
 * #159: which user, workspace and managed servers a session gets: `'default'` (the servers in the default set as they
 * are now) or an explicit list of names (a Custom list of a preset or a session).
 */
export type McpSelection = 'default' | readonly string[];

/**
 * #159: the selected servers of `servers` (user, workspace and managed, layered). `null` entries are kept (they
 * remove a `.mcp.json` server of that name, as before #159). A Custom name that no server has is reported in
 * `missing`, in list order.
 */
export function selectMcpServers(
  servers: ReadonlyMap<string, McpServerEntry | null>,
  selection: McpSelection,
): { selected: Map<string, McpServerEntry | null>; missing: string[] } {
  const selected = new Map<string, McpServerEntry | null>();
  if (selection === 'default') {
    for (const [name, entry] of servers) if (!entry || entry.inDefault) selected.set(name, entry);
    return { selected, missing: [] };
  }
  const wanted = new Set(selection);
  const missing: string[] = [];
  for (const [name, entry] of servers) if (!entry || wanted.has(name)) selected.set(name, entry);
  for (const name of wanted) if (!servers.get(name)) missing.push(name);
  return { selected, missing };
}

/** #159: a user, workspace or managed server as Manage Presets and New Session offer it. */
export interface McpServerChoice {
  name: string;
  scope: 'user' | 'workspace' | 'managed';
  /** In the default set. */
  inDefault: boolean;
  transport: McpTransport;
}

/**
 * #159: the servers a Default/Custom list chooses from, by name, layered exactly as session setup layers them
 * (`layerMcpServerSettings`, then `layerManagedServers`): managed replaces workspace, which replaces user. So a `null`
 * or invalid workspace entry hides the user entry of that name, and a workspace value that is not an object hides all
 * user entries, as it does when a session starts. Invalid entries are left out (session setup reports them). Sorted by
 * name.
 */
export function mcpServerChoices(
  user: unknown,
  workspace: unknown,
  managed: unknown,
): McpServerChoice[] {
  const quiet = () => undefined;
  const fromWorkspace = new Set(
    isRecord(workspace) ? Object.keys(workspace).map((k) => k.trim()) : [],
  );
  const settings = parseMcpServers(
    layerMcpServerSettings(user, workspace),
    'settings',
    'settings',
    quiet,
  );
  const servers = layerManagedServers(
    settings,
    parseMcpServers(managed, 'managed', 'managed', quiet),
  );
  const choices: McpServerChoice[] = [];
  for (const [name, e] of servers) {
    if (!e) continue;
    const scope =
      e.source === 'managed' ? 'managed' : fromWorkspace.has(name) ? 'workspace' : 'user';
    choices.push({ name, scope, inDefault: e.inDefault, transport: e.transport });
  }
  return choices.sort((a, b) => a.name.localeCompare(b.name));
}

/** The `default` field of an entry: a boolean, else (with a warning) in the default set. */
function inDefault(value: Record<string, unknown>, at: string, warn: (m: string) => void): boolean {
  const raw = value['default'];
  if (raw === undefined || typeof raw === 'boolean') return raw !== false;
  warn(`${at}.default: expected true or false; the server stays in the default set.`);
  return true;
}

/**
 * Parses one `mcpServers` object (`{name: {type?, command, args, env} | {type, url, headers} | null}`), the shape
 * of `.mcp.json`, `sunbeam.mcpServers` and `sunbeam.harnesses[].mcpServers`. `type` defaults to `stdio` with a
 * `command`, `http` with a `url`. Invalid entries are warned about and left out.
 */
export function parseMcpServers(
  raw: unknown,
  at: string,
  source: McpServerSource,
  warn: (message: string) => void,
): Map<string, McpServerEntry | null> {
  const out = new Map<string, McpServerEntry | null>();
  if (raw === undefined || raw === null) return out;
  if (!isRecord(raw)) {
    warn(`${at}: expected an object of servers by name; ignored.`);
    return out;
  }
  for (const [rawName, value] of Object.entries(raw)) {
    const name = rawName.trim();
    const here = `${at}["${rawName}"]`;
    if (!name) {
      warn(`${here}: the server name is empty; ignored.`);
      continue;
    }
    if (value === null) {
      out.set(name, null);
      continue;
    }
    if (!isRecord(value)) {
      warn(`${here}: expected an object; ignored.`);
      continue;
    }
    const type =
      value['type'] ??
      (value['url'] !== undefined ? 'http' : value['command'] !== undefined ? 'stdio' : undefined);
    if (typeof type !== 'string' || !TRANSPORTS.includes(type)) {
      warn(
        type === undefined
          ? `${here}: needs a "command" (stdio) or a "url" (http, sse); ignored.`
          : `${here}: unknown type ${JSON.stringify(type)} (expected stdio, http or sse); ignored.`,
      );
      continue;
    }
    if (type === 'stdio') {
      const { command, args } = value;
      if (typeof command !== 'string' || !command.trim()) {
        warn(`${here}: "command" must be a non-empty string; ignored.`);
        continue;
      }
      if (
        args !== undefined &&
        !(Array.isArray(args) && args.every((a) => typeof a === 'string'))
      ) {
        warn(`${here}.args: expected an array of strings; ignored.`);
        continue;
      }
      const env = stringMap(value['env'], `${here}.env`, warn);
      if (!env) continue;
      out.set(name, {
        transport: 'stdio',
        name,
        source,
        inDefault: inDefault(value, here, warn),
        command: command.trim(),
        args: args ?? [],
        env,
      });
    } else {
      const url = value['url'];
      if (typeof url !== 'string' || !url.trim()) {
        warn(`${here}: "url" must be a non-empty string; ignored.`);
        continue;
      }
      const headers = stringMap(value['headers'], `${here}.headers`, warn);
      if (!headers) continue;
      out.set(name, {
        transport: type as 'http' | 'sse',
        name,
        source,
        inDefault: inDefault(value, here, warn),
        url: url.trim(),
        headers,
      });
    }
  }
  return out;
}

/** Layers the sources in order (later wins by name; `null` removes) and returns the servers left, by name. */
export function mergeMcpServers(...layers: McpServerMap[]): McpServerEntry[] {
  const merged = new Map<string, McpServerEntry>();
  for (const layer of layers) {
    for (const [name, entry] of layer) {
      merged.delete(name);
      if (entry) merged.set(name, entry);
    }
  }
  return [...merged.values()];
}

/**
 * Expands `.mcp.json` variables the way Claude Code does: `${VAR}` and `${VAR:-default}` from the environment.
 * An unset variable without a default expands to an empty string.
 */
export function expandMcpJsonVars(
  value: string,
  env: Readonly<Record<string, string | undefined>>,
): string {
  return value.replace(
    /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g,
    (_m, name: string, def?: string) => {
      const v = env[name];
      return v !== undefined && v !== '' ? v : (def ?? '');
    },
  );
}

function mapValues(
  record: Record<string, string>,
  f: (v: string) => string,
): Record<string, string> {
  return Object.fromEntries(Object.entries(record).map(([k, v]) => [k, f(v)]));
}

/**
 * Expands variables in every string of an entry: Sunbeam templates (`${env:NAME}`, `${userHome}`,
 * `${workspaceFolder}`, `${cwd}`) for settings, Claude Code's `${VAR}` / `${VAR:-default}` for `.mcp.json`.
 */
export function expandMcpServer(entry: McpServerEntry, vars: TemplateVars): McpServerEntry {
  const x =
    entry.source === 'mcp.json'
      ? (v: string) => expandMcpJsonVars(v, vars.env)
      : (v: string) => expandTemplate(v, vars);
  return entry.transport === 'stdio'
    ? {
        ...entry,
        command: x(entry.command),
        args: entry.args.map(x),
        env: mapValues(entry.env, x),
      }
    : { ...entry, url: x(entry.url), headers: mapValues(entry.headers, x) };
}

/** The version-neutral spec sent to the protocol driver (drops `source`). */
export function toSpec(entry: McpServerEntry): McpServerSpec {
  return entry.transport === 'stdio'
    ? {
        transport: 'stdio',
        name: entry.name,
        command: entry.command,
        args: entry.args,
        env: entry.env,
      }
    : { transport: entry.transport, name: entry.name, url: entry.url, headers: entry.headers };
}

const TRANSPORT_LABEL: Record<McpTransport, string> = {
  stdio: 'stdio',
  http: 'HTTP',
  sse: 'SSE',
  acp: 'MCP over ACP',
};

/** Splits servers into those the agent accepts and those it doesn't advertise a transport for. */
export function filterBySupport(
  servers: readonly McpServerSpec[],
  support: McpSupport,
): { sent: McpServerSpec[]; skipped: SkippedMcpServer[] } {
  const sent: McpServerSpec[] = [];
  const skipped: SkippedMcpServer[] = [];
  for (const s of servers) {
    if (support[s.transport]) sent.push(s);
    else
      skipped.push({
        name: s.name,
        reason: `the agent does not support ${TRANSPORT_LABEL[s.transport]} MCP servers`,
      });
  }
  return { sent, skipped };
}
