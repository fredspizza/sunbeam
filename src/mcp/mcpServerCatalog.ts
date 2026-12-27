/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * #159 PR B: the rules of Manage MCP Servers without VS Code API. The user, workspace and managed servers as rows,
 * the edit form and its checks (the #158/#168 secret rules for every scope), the entry a form saves, which scope's
 * entry sessions get for a name, and the rename of a server in the presets that list it. The read-only rows
 * (`.mcp.json`, per-harness entries) and the transport hints are built here too.
 */
import type { McpSupport, McpTransport } from '../acp/types';
import {
  argsProblems,
  mapProblems,
  shownArgs,
  shownValue,
  textProblems,
} from './config/configSecrets';
import { type McpServerEntry, parseMcpServers } from './mcpServers';

export type McpScope = 'user' | 'workspace' | 'managed';
/** The transports a configured server can have (`acp` is only the built-in server's). */
export type ServerTransport = Exclude<McpTransport, 'acp'>;

/** The name of the built-in Sunbeam MCP server: no configured server may take it (#66). */
const RESERVED_NAME = 'sunbeam';
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** One name/value row of the form (env or headers). */
interface McpPair {
  name: string;
  value: string;
}

/** The edit form's fields. */
export interface McpServerForm {
  name: string;
  transport: ServerTransport;
  command: string;
  args: string[];
  env: McpPair[];
  url: string;
  headers: McpPair[];
  /** In the default set. */
  inDefault: boolean;
}

export const EMPTY_SERVER_FORM: McpServerForm = {
  name: '',
  transport: 'stdio',
  command: '',
  args: [],
  env: [],
  url: '',
  headers: [],
  inDefault: true,
};

const pairs = (v: unknown): McpPair[] =>
  isRecord(v)
    ? Object.entries(v).flatMap(([name, value]) =>
        typeof value === 'string' ? [{ name, value }] : [],
      )
    : [];

/** A stored entry as form fields; tolerant of invalid entries (the form shows what it can). */
export function formFromEntry(name: string, raw: unknown): McpServerForm {
  if (!isRecord(raw)) return { ...EMPTY_SERVER_FORM, name };
  const type = raw['type'];
  const transport: ServerTransport =
    type === 'http' || type === 'sse' || type === 'stdio'
      ? type
      : // As `parseMcpServers` decides: a `url` makes it http, even next to a `command`.
        raw['url'] !== undefined
        ? 'http'
        : 'stdio';
  return {
    name,
    transport,
    command: typeof raw['command'] === 'string' ? raw['command'] : '',
    args: Array.isArray(raw['args'])
      ? raw['args'].filter((a): a is string => typeof a === 'string')
      : [],
    env: pairs(raw['env']),
    url: typeof raw['url'] === 'string' ? raw['url'] : '',
    headers: pairs(raw['headers']),
    inDefault: raw['default'] !== false,
  };
}

const toMap = (rows: readonly McpPair[]): Record<string, string> =>
  Object.fromEntries(rows.map((r) => [r.name.trim(), r.value]));

/**
 * The entry a form saves: the fields of its transport only (`type` is written for http and sse; stdio is the
 * default), `default: false` when out of the default set. Empty `args`, `env` and `headers` are left out.
 */
export function entryFromForm(form: McpServerForm): Record<string, unknown> {
  const out: Record<string, unknown> =
    form.transport === 'stdio'
      ? {
          command: form.command.trim(),
          ...(form.args.length ? { args: [...form.args] } : {}),
          ...(form.env.length ? { env: toMap(form.env) } : {}),
        }
      : {
          type: form.transport,
          url: form.url.trim(),
          ...(form.headers.length ? { headers: toMap(form.headers) } : {}),
        };
  if (!form.inDefault) out['default'] = false;
  return out;
}

export interface FormCheck {
  scope: McpScope;
  /** Names already used in this scope (the server's own old name left out when editing). */
  taken: ReadonlySet<string>;
  /** The entry as stored before this edit: values carried forward unchanged are the user's own (#158). */
  before?: unknown;
}

/** Sunbeam's `${…}` templates (`${env:NAME}`, `${workspaceFolder}`, …), filled in at session setup. */
const TEMPLATE = /\$\{[^}]*\}/g;

/**
 * Why a URL cannot be saved: not a complete http(s) URL once its templates are filled in (a placeholder that is valid
 * as a host, a port and a path stands in for each), or a user name or password written into it (#159 review: secrets
 * only as `${env:NAME}` templates, so the user info may only be templates).
 */
export function urlProblems(url: string): string[] {
  if (/^\$\{[^}]*\}$/.test(url)) return [];
  let parsed: URL | undefined;
  try {
    parsed = new URL(url.replace(TEMPLATE, '0'));
  } catch {
    parsed = undefined;
  }
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:'))
    return ['The URL must be a complete http or https URL.'];
  if (userInfo(url).replace(TEMPLATE, '').replace(/:/g, ''))
    return [
      'The URL holds a user name or password. Put credentials in a header with an ${env:NAME} template instead.',
    ];
  return [];
}

/** The `user:password` part of a URL as written (empty when it has none). */
function userInfo(url: string): string {
  return /^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/?#]*)@/.exec(url)?.[1] ?? '';
}

/** A URL to show: written credentials hidden. */
function shownUrl(url: string): string {
  const info = userInfo(url);
  return info ? url.replace(`${info}@`, '•••@') : url;
}

function pairProblems(label: string, rows: readonly McpPair[], valid: RegExp): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    const n = r.name.trim();
    if (!n) problems.push(`${label}: a name is empty.`);
    else if (!valid.test(n)) problems.push(`${label}: "${n}" is not a valid name.`);
    else if (seen.has(n)) problems.push(`${label}: "${n}" is given twice.`);
    seen.add(n);
  }
  return problems;
}

/** Why a form cannot be saved (empty when it can). */
export function formProblems(form: McpServerForm, check: FormCheck): string[] {
  const name = form.name.trim();
  if (!name) return ['The server needs a name.'];
  if (name.toLowerCase() === RESERVED_NAME)
    return [`"${RESERVED_NAME}" is the built-in Sunbeam MCP server's name; choose another.`];
  if (check.taken.has(name)) return [`A ${check.scope} server named "${name}" already exists.`];
  const problems: string[] = [];
  const before = formFromEntry(name, check.before);
  const at = `"${name}"`;
  if (form.transport === 'stdio') {
    if (!form.command.trim()) problems.push('A stdio server needs a command.');
    problems.push(...pairProblems('Environment', form.env, ENV_NAME));
    problems.push(
      ...argsProblems(
        `${at} command`,
        [form.command.trim(), ...form.args],
        check.before === undefined ? undefined : [before.command, ...before.args],
      ),
      ...mapProblems(
        `${at} env`,
        toMap(form.env),
        check.before === undefined ? undefined : toMap(before.env),
      ),
    );
  } else {
    const url = form.url.trim();
    if (!url) problems.push(`An ${form.transport} server needs a URL.`);
    else problems.push(...urlProblems(url));
    problems.push(...pairProblems('Headers', form.headers, HEADER_NAME));
    problems.push(
      ...textProblems(`${at} url`, url, check.before === undefined ? undefined : before.url.trim()),
      ...mapProblems(
        `${at} headers`,
        toMap(form.headers),
        check.before === undefined ? undefined : toMap(before.headers),
      ),
    );
  }
  return problems;
}

/** Which scope's entry sessions get for `name`: managed over workspace over user (`layerMcpServerSettings`). */
export function winningScope(
  name: string,
  user: unknown,
  workspace: unknown,
  managed: unknown,
): McpScope | undefined {
  const quiet = () => undefined;
  if (parseMcpServers(managed, 'managed', 'managed', quiet).get(name)) return 'managed';
  if (workspace !== undefined && workspace !== null && !isRecord(workspace)) return 'workspace';
  if (isRecord(workspace) && Object.keys(workspace).some((k) => k.trim() === name))
    return 'workspace';
  if (isRecord(user) && Object.keys(user).some((k) => k.trim() === name)) return 'user';
  return undefined;
}

/**
 * The raw `sunbeam.harnesses` list with `from` renamed to `to` in every preset's Custom MCP list (no name twice);
 * undefined when no preset lists `from`.
 */
export function renameInPresets(
  harnesses: unknown,
  from: string,
  to: string,
): unknown[] | undefined {
  if (!Array.isArray(harnesses)) return undefined;
  // An object, not a `let`: TypeScript does not see the callback set it (no-unnecessary-condition).
  const changed = { any: false };
  const out = harnesses.map((h: unknown) => {
    if (!isRecord(h) || !Array.isArray(h['presets'])) return h;
    const presets = (h['presets'] as unknown[]).map((p) => {
      if (!isRecord(p) || !Array.isArray(p['mcpServers'])) return p;
      const names = p['mcpServers'] as unknown[];
      if (!names.some((n) => typeof n === 'string' && n.trim() === from)) return p;
      changed.any = true;
      const next: unknown[] = [];
      for (const n of names) {
        const value = typeof n === 'string' && n.trim() === from ? to : n;
        if (!next.includes(value)) next.push(value);
      }
      return { ...p, mcpServers: next };
    });
    return { ...h, presets };
  });
  return changed.any ? out : undefined;
}

/** A parser warning without its location prefix (`x["name"]: `), as a row shows it. */
function plainProblem(message: string): string {
  return message
    .replace(/^.*?\["[^"]*"\]/, '')
    .replace(/^\.?/, '')
    .replace(/^: /, '');
}

/** What a row shows of a server: its command line or URL (secret-looking values hidden), env and header names. */
function serverSummary(e: McpServerEntry): string {
  if (e.transport === 'stdio') {
    const line = shownArgs([e.command, ...e.args]).join(' ');
    const env = Object.keys(e.env);
    return env.length ? `${line} · env: ${env.join(', ')}` : line;
  }
  const headers = Object.keys(e.headers);
  const url = shownValue('url', shownUrl(e.url));
  return headers.length ? `${url} · headers: ${headers.join(', ')}` : url;
}

/** One configured user, workspace or managed server. */
export interface ConfiguredServer {
  scope: McpScope;
  /** The key exactly as stored (it may have spaces around the name); edits and removals use it. */
  key: string;
  name: string;
  /** Undefined for an invalid entry or a `null` (removing) entry. */
  transport?: ServerTransport | undefined;
  summary: string;
  inDefault: boolean;
  /** A workspace `null` entry: it removes the user server of that name in this workspace. */
  removes?: boolean | undefined;
  /** The scope whose entry of the same name sessions get instead. */
  replacedBy?: McpScope | undefined;
  /** Why the entry is ignored (invalid). */
  problems: string[];
  form: McpServerForm;
}

/** The user, workspace and managed servers, each scope in its own order (managed first, as it wins). */
export function configuredServers(
  user: unknown,
  workspace: unknown,
  managed: unknown,
): ConfiguredServer[] {
  const rows: ConfiguredServer[] = [];
  const add = (raw: unknown, scope: McpScope) => {
    if (!isRecord(raw)) return;
    for (const [rawName, value] of Object.entries(raw)) {
      const name = rawName.trim();
      if (!name) continue;
      const problems: string[] = [];
      const parsed = parseMcpServers(
        { [rawName]: value },
        scope,
        scope === 'managed' ? 'managed' : 'settings',
        (m) => problems.push(m),
      ).get(name);
      const winner = winningScope(name, user, workspace, managed);
      rows.push({
        scope,
        key: rawName,
        name,
        transport: parsed?.transport,
        summary: parsed ? serverSummary(parsed) : value === null ? '' : 'Invalid entry',
        inDefault: parsed?.inDefault ?? false,
        ...(value === null ? { removes: true } : {}),
        ...(winner && winner !== scope ? { replacedBy: winner } : {}),
        problems: value === null ? [] : problems.map(plainProblem),
        form: formFromEntry(name, value),
      });
    }
  };
  add(managed, 'managed');
  add(workspace, 'workspace');
  add(user, 'user');
  return rows;
}

/** A read-only server row from a `.mcp.json` file or a harness entry. */
export interface ReadOnlyServer {
  name: string;
  transport?: ServerTransport | undefined;
  summary: string;
  /** A harness `null` entry: removes the server of that name for that harness. */
  removes?: boolean | undefined;
}

/** The servers of a raw `mcpServers` object as read-only rows (invalid entries show their problem). */
export function readOnlyServers(raw: unknown): ReadOnlyServer[] {
  if (!isRecord(raw)) return [];
  return Object.entries(raw).flatMap(([rawName, value]): ReadOnlyServer[] => {
    const name = rawName.trim();
    if (!name) return [];
    if (value === null) return [{ name, summary: '', removes: true }];
    const problems: string[] = [];
    const e = parseMcpServers({ [rawName]: value }, name, 'harness', (m) => problems.push(m)).get(
      name,
    );
    return [
      e
        ? { name, transport: e.transport, summary: serverSummary(e) }
        : { name, summary: plainProblem(problems[0] ?? 'Invalid entry') },
    ];
  });
}

/** The `.mcp.json` text's `mcpServers` value, or an error in words. */
export function mcpJsonServers(text: string): { servers: unknown } | { error: string } {
  try {
    const doc: unknown = JSON.parse(text);
    return { servers: isRecord(doc) ? doc['mcpServers'] : undefined };
  } catch {
    return { error: 'Not valid JSON.' };
  }
}

/** The harnesses that would not get a server of `transport` (their probe says the agent lacks it). */
export function unsupportedBy(
  transport: ServerTransport | undefined,
  harnesses: readonly { name: string; mcp?: McpSupport | undefined }[],
): string[] {
  if (!transport) return [];
  return harnesses.filter((h) => h.mcp && !h.mcp[transport]).map((h) => h.name);
}
