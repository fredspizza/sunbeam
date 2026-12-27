/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * The `configuration` tools of the built-in Sunbeam MCP server (#158): MCP servers (`sunbeam.mcpServers`), harnesses
 * and start presets (`sunbeam.harnesses`). Rules (decisions on #158):
 * - Reads run directly; they show env and header names, never their values.
 * - Every write and removal asks the user first, showing everything it changes: the command line, URL, env and
 *   header values, `_meta`. Declining changes nothing and answers cancelled.
 * - Secret-looking values in MCP servers and harness launches must be `${env:NAME}` templates (`configSecrets`);
 *   literal ones are refused. Presets are sent as stored (no expansion), so they take neither secrets nor templates.
 *   Values the user typed into the settings are kept and masked in dialogs and listings.
 * - MCP servers go to user settings, or the workspace's on request; harnesses and presets only to user settings,
 *   because VS Code does not merge the `sunbeam.harnesses` list across scopes.
 * - Writes are serialized and re-read the setting after the confirmation: when the entry changed meanwhile (another
 *   session, the user in another window), nothing is written.
 */
import { type McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import {
  idIndexes,
  isRecord,
  PRESET_ID as ID,
  serializedSettingsWrite as serialized,
} from '../../harness/presetSettings';
import { parseStartPresets, type StartPreset } from '../../harness/startOptions';
import { parseMcpServers, type McpServerEntry } from '../mcpServers';
import { json, toolError } from '../toolResults';
import {
  argsProblems,
  mapProblems,
  presetSecrets,
  shownArgs,
  shownValue,
  textProblems,
} from './configSecrets';
import { type ConfigControlPort, type SettingsScope } from './configControl';

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;
const REMOVE = { readOnlyHint: false, destructiveHint: true, openWorldHint: false } as const;

/** The built-in server's own name: a configured server with it is never sent (#66). */
const RESERVED_SERVER = 'sunbeam';
type Raw = Record<string, unknown>;

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

const ok = (message: string) => json({ ok: true, message });
const cancelled = () =>
  json({ ok: false, cancelled: true, message: 'The user declined. Nothing changed.' });
const changedMeanwhile = (what: string) =>
  toolError(
    `${what} changed while the user was being asked, so nothing was written. Read it again and retry.`,
  );

const scopeLabel = (scope: SettingsScope) =>
  scope === 'user' ? 'User settings' : 'Workspace settings';

/** Values joined as the user would type them, quoted where needed. */
const quoted = (values: readonly string[]) =>
  values.map((a) => (/[\s"'\\]/.test(a) || !a ? JSON.stringify(a) : a)).join(' ');

/** A command line for display; secret flag values the user typed are masked. */
const commandLine = (command: string, args: readonly string[]) =>
  quoted(shownArgs([command, ...args]));

/** Env or header entries, one per line, values shown (secret-named literals masked). */
function describeMap(label: string, map: Readonly<Record<string, string>>): string[] {
  const entries = Object.entries(map);
  return entries.length
    ? [`${label}:`, ...entries.map(([k, v]) => `  ${k} = ${shownValue(k, v)}`)]
    : [`${label}: none`];
}

/** The confirmation lines for an MCP server entry. */
function describeServer(e: McpServerEntry): string[] {
  return e.transport === 'stdio'
    ? [
        'Type: stdio (Sunbeam starts this command for every session)',
        `Command: ${commandLine(e.command, e.args)}`,
        ...describeMap('Environment variables', e.env),
      ]
    : [
        `Type: ${e.transport}`,
        `URL: ${shownValue('url', e.url)}`,
        ...describeMap('Headers', e.headers),
      ];
}

/** What `list_mcp_servers` shows for an entry: names only for env and headers, secret text redacted. */
/** `inDefaultSet` is left out for harness servers: they apply to every session of their harness. */
function serverSummary(e: McpServerEntry) {
  const inDefaultSet = e.source === 'harness' ? {} : { inDefaultSet: e.inDefault };
  return e.transport === 'stdio'
    ? {
        name: e.name,
        ...inDefaultSet,
        type: e.transport,
        command: shownArgs([e.command])[0],
        args: shownArgs([e.command, ...e.args]).slice(1),
        envNames: Object.keys(e.env),
      }
    : {
        name: e.name,
        ...inDefaultSet,
        type: e.transport,
        url: shownValue('url', e.url),
        headerNames: Object.keys(e.headers),
      };
}

/** Parses one raw server; the warnings say what is wrong with it. */
function parseServer(name: string, raw: unknown): { entry?: McpServerEntry; problems: string[] } {
  const problems: string[] = [];
  const parsed = parseMcpServers({ [name]: raw }, 'server', 'settings', (m) => problems.push(m));
  const entry = parsed.get(name.trim());
  return entry ? { entry, problems } : { problems: problems.length ? problems : ['invalid'] };
}

/** Secret problems of an MCP server entry; values unchanged from `before` (the settings now) are not checked. */
function serverSecrets(e: McpServerEntry, before: McpServerEntry | undefined): string[] {
  if (e.transport === 'stdio') {
    const b = before?.transport === 'stdio' ? before : undefined;
    return [
      ...argsProblems('command line', [e.command, ...e.args], b && [b.command, ...b.args]),
      ...mapProblems('env', e.env, b?.env),
    ];
  }
  const b = before && before.transport !== 'stdio' ? before : undefined;
  return [...textProblems('url', e.url, b?.url), ...mapProblems('headers', e.headers, b?.headers)];
}

/** A harness entry's launch fields (settings JSON as typed: not checked, read leniently). */
function launchOf(entry: Raw | undefined) {
  const args = Array.isArray(entry?.['args'])
    ? (entry['args'] as unknown[]).filter((a): a is string => typeof a === 'string')
    : [];
  const env = isRecord(entry?.['env'])
    ? Object.fromEntries(
        Object.entries(entry['env']).filter((e): e is [string, string] => typeof e[1] === 'string'),
      )
    : {};
  const command = typeof entry?.['command'] === 'string' ? entry['command'] : undefined;
  return { command, args, env };
}

/** Secret problems of a harness entry's launch; values unchanged from `before` (the settings now) are not checked. */
function harnessSecrets(entry: Raw, before: Raw | undefined): string[] {
  const { command, args, env } = launchOf(entry);
  const old = launchOf(before);
  return [
    ...(command
      ? argsProblems(
          'command line',
          [command, ...args],
          old.command ? [old.command, ...old.args] : undefined,
        )
      : argsProblems('args', args, old.command ? undefined : old.args)),
    ...mapProblems('env', env, old.env),
  ];
}

/**
 * Proposed preset JSON for a confirmation, in full. What this call brings in has passed the secret checks and is
 * shown as is; a string is masked (`shownValue`) only when it is unchanged from the user's settings (`before`, the
 * same path there), which is the only place a secret can come from.
 */
function shownJson(value: unknown, before: unknown, key = ''): unknown {
  if (typeof value === 'string') return value === before ? shownValue(key, value) : value;
  if (Array.isArray(value))
    return value.map((v, i) => shownJson(v, Array.isArray(before) ? before[i] : undefined, key));
  if (isRecord(value))
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [
        k,
        shownJson(v, isRecord(before) ? before[k] : undefined, k),
      ]),
    );
  return value;
}

/**
 * The confirmation lines for a preset: every config option, every startup command with its reconnect behavior, and
 * the full `_meta` (it goes to the agent with every setup request and can carry agent options). Nothing is cut off.
 */
function describePreset(preset: StartPreset, beforeRaw: Raw | undefined): string[] {
  const [before] = beforeRaw ? parseStartPresets([beforeRaw], 'preset', () => undefined) : [];
  const oldOption = (id: string) => before?.configOptions.find((o) => o.configId === id)?.value;
  const options = preset.configOptions.map((o) => {
    const v =
      typeof o.value === 'string' ? shownJson(o.value, oldOption(o.configId), o.configId) : o.value;
    return `  ${o.configId} = ${String(v)}`;
  });
  const commands = preset.startupCommands.map((c, i) => {
    const text = shownJson(c.text, before?.startupCommands[i]?.text) as string;
    return `  ${i + 1}. ${text} (${c.rerunOnReconnect ? 'sent again after every reconnect' : 'sent once, when the session starts'})`;
  });
  return [
    ...(options.length ? ['Config options:', ...options] : ['Config options: none']),
    ...(commands.length ? ['Startup commands:', ...commands] : ['Startup commands: none']),
    preset.meta
      ? `_meta:\n${JSON.stringify(shownJson(preset.meta, before?.meta), null, 2)}`
      : '_meta: none',
  ];
}

const stringMap = z.record(z.string(), z.string());

/** An error when a harness entry has more than one preset with `id` (`mergePresets` uses the last). */
function duplicatePresets(presets: readonly unknown[], id: string, harnessId: string) {
  const n = idIndexes(presets, id).length;
  return n > 1
    ? toolError(
        `The User settings entry of "${harnessId}" has ${n} presets with the id "${id}"; Sunbeam uses the last ` +
          'one. Remove the duplicates in the settings first.',
      )
    : undefined;
}

/** Registers the configuration tools on `server`. */
export function registerConfigTools(server: McpServer, port: ConfigControlPort): void {
  /** `sunbeam.mcpServers` in `scope` as an object, or an error message when it is something else. */
  const serversIn = (scope: SettingsScope): Raw | string => {
    const raw = port.mcpServers(scope);
    if (raw === undefined || raw === null) return {};
    return isRecord(raw)
      ? raw
      : `sunbeam.mcpServers in ${scopeLabel(scope)} is not an object; fix it in the settings first.`;
  };
  /**
   * Dialog lines about the same name in the other scope. Sunbeam layers the scopes by whole entry
   * (`layerMcpServerSettings`), so nothing carries over between them; the user is told which entry applies here.
   */
  const otherScopeNote = (name: string, scope: SettingsScope, removing: boolean): string[] => [
    ...settingsScopeNote(name, scope, removing),
    // The parsed map: only a valid managed entry of that name replaces this one (never `Object.prototype` keys).
    ...(parseMcpServers(port.managedServers(), 'managed', 'managed', () => undefined).get(
      name.trim(),
    )
      ? [
          '',
          `Note: the managed server "${name}" replaces this entry as a whole wherever it is used.`,
        ]
      : []),
  ];
  const settingsScopeNote = (name: string, scope: SettingsScope, removing: boolean): string[] => {
    const other: SettingsScope = scope === 'user' ? 'workspace' : 'user';
    const servers = serversIn(other);
    if (typeof servers === 'string' || !(name in servers)) return [];
    const there = servers[name];
    if (scope === 'user')
      return [
        '',
        there === null
          ? `Note: this workspace turns "${name}" off (null in Workspace settings).`
          : `Note: in this workspace, the Workspace settings entry "${name}" replaces this one as a whole.`,
      ];
    if (!removing)
      return [
        '',
        `Note: in this workspace this replaces the User settings entry "${name}" as a whole; none of its ` +
          'values carry over.',
      ];
    const { entry } = parseServer(name, there);
    return there === null
      ? []
      : [
          '',
          `In this workspace, the User settings entry "${name}" applies again:`,
          ...(entry ? describeServer(entry) : ['(invalid entry)']),
        ];
  };
  /** The user's `sunbeam.harnesses` list (a copy), or an error message when it is something else. */
  const userHarnesses = (): unknown[] | string => {
    const raw = port.harnessSettings('user');
    if (raw === undefined || raw === null) return [];
    return Array.isArray(raw)
      ? [...(raw as unknown[])]
      : 'sunbeam.harnesses in User settings is not a list; fix it in the settings first.';
  };
  /** The index of the user entry for `id`: the last one, as the registry uses it (`buildHarnessDefinitions`). */
  const entryIndex = (list: readonly unknown[], id: string) => idIndexes(list, id).at(-1) ?? -1;
  const userEntry = (list: readonly unknown[], id: string): Raw | undefined => {
    const e = list[entryIndex(list, id)];
    return isRecord(e) ? e : undefined;
  };
  /**
   * An error when the user list has more than one entry for `id`. The registry uses the last; editing either would
   * leave the other behind (and removing the last would bring the earlier one back), so agents leave it to the user.
   */
  const duplicateHarness = (list: readonly unknown[], id: string) => {
    const n = idIndexes(list, id).length;
    return n > 1
      ? toolError(
          `User settings have ${n} entries for the harness "${id}"; Sunbeam uses the last one. Remove the ` +
            'duplicates in the settings first.',
        )
      : undefined;
  };
  /**
   * Re-reads the user's harness list after a confirmation and writes `update(list, index)` when the entry for `id`
   * is still what the user was shown (`shown`; undefined: there was none). Serialized with all other writes.
   */
  const commitHarness = (
    id: string,
    shown: Raw | undefined,
    update: (list: unknown[], index: number) => unknown[] | undefined,
    done: string,
  ) =>
    serialized(async () => {
      const list = userHarnesses();
      if (typeof list === 'string') return toolError(list);
      const duplicate = duplicateHarness(list, id);
      if (duplicate) return duplicate;
      const index = entryIndex(list, id);
      if (!same(index < 0 ? undefined : list[index], shown))
        return changedMeanwhile(`The entry of "${id}" in User settings`);
      await port.writeUserHarnesses(update(list, index));
      return ok(done);
    });
  /** Added to confirmations: a workspace harness list hides the user's in this workspace. */
  const shadowNote = (): string[] =>
    Array.isArray(port.harnessSettings('workspace'))
      ? [
          '',
          'Note: this workspace sets its own sunbeam.harnesses list, which replaces the user list here. The ' +
            'change applies in other workspaces, not in this one.',
        ]
      : [];
  const refuse = (problems: string[]) =>
    toolError(`Not changed:\n${problems.map((p) => `- ${p}`).join('\n')}`);

  // ---------------- MCP servers ----------------

  server.registerTool(
    'list_mcp_servers',
    {
      title: 'List MCP servers',
      description:
        'The MCP servers Sunbeam passes to sessions: `sunbeam.mcpServers` in user and workspace settings, managed ' +
        'servers (kept by Sunbeam, not in settings; read only here: change them in Manage MCP Servers), and each ' +
        "harness's own `mcpServers`. On a name clash managed replaces workspace, which replaces user. " +
        '`inDefaultSet` tells whether sessions using the default set get a server; others get it only when their ' +
        'preset or New Session lists it. Env and header values are not shown, only their names. Servers in a ' +
        "session folder's `.mcp.json` are not listed (edit that file instead).",
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    () => {
      const scoped = (['user', 'workspace'] as const).map((scope) => {
        const problems: string[] = [];
        const raw = serversIn(scope);
        const parsed =
          typeof raw === 'string'
            ? new Map<string, McpServerEntry | null>()
            : parseMcpServers(raw, 'sunbeam.mcpServers', 'settings', (m) => problems.push(m));
        return {
          scope,
          servers: [...parsed.values()].flatMap((e) => (e ? [serverSummary(e)] : [])),
          removed: [...parsed].flatMap(([name, e]) => (e === null ? [name] : [])),
          ...(typeof raw === 'string' ? { error: raw } : {}),
          ...(problems.length ? { invalid: problems } : {}),
        };
      });
      const harnessServers = (['user', 'workspace'] as const).flatMap((scope) => {
        const list = port.harnessSettings(scope);
        if (!Array.isArray(list)) return [];
        return (list as unknown[]).flatMap((h) => {
          if (!isRecord(h) || typeof h['id'] !== 'string' || !isRecord(h['mcpServers'])) return [];
          const parsed = parseMcpServers(h['mcpServers'], 'mcpServers', 'harness', () => undefined);
          return [
            {
              scope,
              harnessId: h['id'],
              servers: [...parsed.values()].flatMap((e) => (e ? [serverSummary(e)] : [])),
            },
          ];
        });
      });
      const managedProblems: string[] = [];
      const managed = parseMcpServers(port.managedServers(), 'managed', 'managed', (m) =>
        managedProblems.push(m),
      );
      return json({
        settings: scoped,
        managed: {
          readOnly: true,
          servers: [...managed.values()].flatMap((e) => (e ? [serverSummary(e)] : [])),
          ...(managedProblems.length ? { invalid: managedProblems } : {}),
        },
        harnesses: harnessServers,
      });
    },
  );

  server.registerTool(
    'set_mcp_server',
    {
      title: 'Add or change an MCP server',
      description:
        'Adds an MCP server to `sunbeam.mcpServers`, or changes one, after the user confirms (the dialog shows ' +
        'the command line or URL, env and headers). stdio servers need a `command`; http and sse servers a ' +
        '`url`. When changing a server, fields you leave out keep their value (url and headers also across http and sse). Secrets are ' +
        'never written: secret-looking env, header or argument values must be `${env:NAME}` templates. ' +
        'Sessions get the server when they start, load or resume.',
      inputSchema: z.object({
        name: z.string(),
        type: z
          .enum(['stdio', 'http', 'sse'])
          .optional()
          .describe(
            'An existing server keeps its type unless you set this. New servers default to stdio with a ' +
              'command, http with a url.',
          ),
        command: z.string().optional(),
        args: z.array(z.string()).optional(),
        env: stringMap.optional().describe('Replaces all current env entries.'),
        url: z.string().optional(),
        headers: stringMap.optional().describe('Replaces all current headers.'),
        scope: z
          .enum(['user', 'workspace'])
          .optional()
          .describe("'user' (default) or 'workspace' (this workspace's settings)."),
      }),
      annotations: WRITE,
    },
    async ({ name: rawName, type, command, args, env, url, headers, scope: rawScope }) => {
      const name = rawName.trim();
      const scope = rawScope ?? 'user';
      if (!name) return toolError('The server needs a name.');
      if (name.toLowerCase() === RESERVED_SERVER)
        return toolError(`"${RESERVED_SERVER}" is Sunbeam's own server; choose another name.`);
      if (scope === 'workspace' && !port.canWriteWorkspace())
        return toolError('No workspace folder is open, so workspace settings cannot be written.');
      const current = serversIn(scope);
      if (typeof current === 'string') return toolError(current);
      const shown = current[name];
      const before = isRecord(shown) ? shown : undefined;
      const beforeEntry = before ? parseServer(name, before).entry : undefined;
      // An existing server keeps its transport unless `type` changes it (a URL edit must not turn sse into http,
      // review finding on #158); only a new server's transport is inferred from its fields.
      if (!type && beforeEntry) {
        const otherFields =
          beforeEntry.transport === 'stdio'
            ? url !== undefined || headers !== undefined
            : command !== undefined || args !== undefined || env !== undefined;
        if (otherFields)
          return toolError(
            `"${name}" is a ${beforeEntry.transport} server; give "type" to change its transport.`,
          );
      }
      const transport = type ?? beforeEntry?.transport ?? (url !== undefined ? 'http' : 'stdio');
      // Fields left out keep their value while the server stays stdio, or stays remote (http and sse share url and
      // headers); switching between stdio and remote starts from the given fields only.
      const keepStdio =
        beforeEntry?.transport === 'stdio' && transport === 'stdio' ? beforeEntry : undefined;
      const keepRemote =
        beforeEntry && beforeEntry.transport !== 'stdio' && transport !== 'stdio'
          ? beforeEntry
          : undefined;
      let raw: Raw;
      if (transport === 'stdio') {
        const a = args ?? keepStdio?.args ?? [];
        const e = env ?? keepStdio?.env ?? {};
        raw = {
          command: command ?? keepStdio?.command,
          ...(a.length ? { args: a } : {}),
          ...(Object.keys(e).length ? { env: e } : {}),
        };
      } else {
        const h = headers ?? keepRemote?.headers ?? {};
        raw = {
          type: transport,
          url: url ?? keepRemote?.url,
          ...(Object.keys(h).length ? { headers: h } : {}),
        };
      }
      // #159: a server taken out of the default set stays out when an agent changes it.
      if (before?.['default'] === false) raw = { ...raw, default: false };
      const { entry, problems } = parseServer(name, raw);
      if (!entry) return refuse(problems);
      // Values kept from the settings are the user's own; only what this call brings in is checked.
      const secrets = serverSecrets(entry, beforeEntry);
      if (secrets.length) return refuse(secrets);
      if (before && same(before, raw))
        return ok(`"${name}" in ${scopeLabel(scope)} already has these values. Nothing changed.`);
      const detail = [
        ...describeServer(entry),
        ...(beforeEntry ? ['', 'Currently:', ...describeServer(beforeEntry)] : []),
        ...otherScopeNote(name, scope, false),
      ].join('\n');
      if (
        !(await port.confirm(
          `An agent wants to ${before ? 'change' : 'add'} the MCP server "${name}" in ${scopeLabel(scope)}.`,
          detail,
          before ? 'Change MCP Server' : 'Add MCP Server',
        ))
      )
        return cancelled();
      return serialized(async () => {
        const now = serversIn(scope);
        if (typeof now === 'string') return toolError(now);
        if (!same(now[name], shown)) return changedMeanwhile(`"${name}" in ${scopeLabel(scope)}`);
        await port.writeMcpServers(scope, { ...now, [name]: raw });
        return ok(
          `"${name}" saved in ${scopeLabel(scope)}. Sessions get it when they start, load or resume.`,
        );
      });
    },
  );

  server.registerTool(
    'remove_mcp_server',
    {
      title: 'Remove an MCP server',
      description:
        'Removes an MCP server from `sunbeam.mcpServers` in user (default) or workspace settings, after the user ' +
        'confirms.',
      inputSchema: z.object({
        name: z.string(),
        scope: z.enum(['user', 'workspace']).optional(),
      }),
      annotations: REMOVE,
    },
    async ({ name: rawName, scope: rawScope }) => {
      const name = rawName.trim();
      const scope = rawScope ?? 'user';
      const current = serversIn(scope);
      if (typeof current === 'string') return toolError(current);
      const shown = current[name];
      if (!isRecord(shown)) {
        const other: SettingsScope = scope === 'user' ? 'workspace' : 'user';
        const elsewhere = serversIn(other);
        return toolError(
          typeof elsewhere !== 'string' && isRecord(elsewhere[name])
            ? `"${name}" is not in ${scopeLabel(scope)}; it is in ${scopeLabel(other)} (scope "${other}").`
            : `No MCP server "${name}" in ${scopeLabel(scope)}. Harness servers and .mcp.json files are not ` +
                'changed by this tool.',
        );
      }
      const { entry } = parseServer(name, shown);
      if (
        !(await port.confirm(
          `An agent wants to remove the MCP server "${name}" from ${scopeLabel(scope)}.`,
          [
            ...(entry ? describeServer(entry) : ['The entry is invalid.']),
            ...otherScopeNote(name, scope, true),
          ].join('\n'),
          'Remove MCP Server',
        ))
      )
        return cancelled();
      return serialized(async () => {
        const now = serversIn(scope);
        if (typeof now === 'string') return toolError(now);
        if (!same(now[name], shown)) return changedMeanwhile(`"${name}" in ${scopeLabel(scope)}`);
        const rest = Object.fromEntries(Object.entries(now).filter(([k]) => k !== name));
        await port.writeMcpServers(scope, Object.keys(rest).length ? rest : undefined);
        return ok(`"${name}" removed from ${scopeLabel(scope)}.`);
      });
    },
  );

  // ---------------- Harnesses ----------------

  server.registerTool(
    'list_harnesses',
    {
      title: 'List harnesses',
      description:
        'The agent harnesses Sunbeam can start (built-in and custom), how each launches (env names only), its ' +
        'start presets, and which ones have an entry in user settings.',
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    () => {
      const list = userHarnesses();
      const user = typeof list === 'string' ? [] : list;
      const harnesses = port.harnesses().map((h) => {
        const entry = userEntry(user, h.id);
        const userPresets = new Set(
          entry && Array.isArray(entry['presets'])
            ? (entry['presets'] as unknown[]).flatMap((p) =>
                isRecord(p) && typeof p['id'] === 'string' ? [p['id'].trim()] : [],
              )
            : [],
        );
        return {
          id: h.id,
          name: h.name,
          builtin: h.builtin,
          ...(h.command
            ? {
                command: shownArgs([h.command])[0],
                args: shownArgs([h.command, ...h.args]).slice(1),
              }
            : {}),
          ...(h.envNames.length ? { envNames: h.envNames } : {}),
          ...(h.launchError ? { launchError: h.launchError } : {}),
          inUserSettings: !!entry,
          presets: h.presets.map((p) => ({ ...p, inUserSettings: userPresets.has(p.id) })),
        };
      });
      return json({ harnesses, ...(typeof list === 'string' ? { error: list } : {}) });
    },
  );

  /** The confirmation lines for a harness entry's launch. */
  const describeLaunch = (entry: Raw, builtin: boolean): string[] => {
    const { command, args, env } = launchOf(entry);
    return [
      command
        ? `Command: ${commandLine(command, args)}${builtin ? ' (replaces its usual launch)' : ''}`
        : 'Command: the built-in launch',
      ...(!command && args.length
        ? [
            `Arguments: ${quoted(shownArgs(args))} (replace the built-in arguments; a local CLI keeps ` +
              'its ACP subcommand and gets them appended)',
          ]
        : []),
      ...describeMap(
        builtin && !command
          ? 'Environment variables (added to the built-in ones)'
          : 'Environment variables',
        env,
      ),
    ];
  };

  server.registerTool(
    'set_harness',
    {
      title: 'Add or change a harness',
      description:
        "Adds a custom command harness, or changes a harness's display name, command, args or env, in user " +
        'settings, after the user confirms (the dialog shows the command line and env). For a built-in harness a ' +
        'command replaces its usual launch. Fields you leave out keep their value. Secret-looking values must be ' +
        '`${env:NAME}` templates.',
      inputSchema: z.object({
        id: z.string(),
        displayName: z.string().optional(),
        command: z
          .string()
          .optional()
          .describe('Required for a new harness. It must speak ACP over stdio.'),
        args: z.array(z.string()).optional(),
        env: stringMap.optional().describe('Replaces all current env entries.'),
      }),
      annotations: WRITE,
    },
    async ({ id: rawId, displayName, command, args, env }) => {
      const id = rawId.trim();
      const list = userHarnesses();
      if (typeof list === 'string') return toolError(list);
      const duplicate = duplicateHarness(list, id);
      if (duplicate) return duplicate;
      const before = userEntry(list, id);
      const view = port.harnesses().find((h) => h.id === id);
      if (!before && view && !view.builtin)
        return toolError(
          `"${id}" is defined in workspace settings; agents only change user settings. Edit it there.`,
        );
      if (!before && !view) {
        if (!ID.test(id))
          return toolError('A new harness id uses letters, digits, ".", "_" or "-" (at most 64).');
        if (!command?.trim()) return toolError('A new harness needs a command.');
      }
      if (command !== undefined && !command.trim())
        return toolError('The command cannot be empty.');
      if (
        displayName === undefined &&
        command === undefined &&
        args === undefined &&
        env === undefined
      )
        return toolError('Nothing to change: give a displayName, command, args or env.');
      const entry: Raw = {
        ...(before ?? { id }),
        ...(displayName !== undefined ? { displayName } : {}),
        ...(command !== undefined ? { command: command.trim() } : {}),
        ...(args !== undefined ? { args } : {}),
        ...(env !== undefined ? { env } : {}),
      };
      const secrets = harnessSecrets(entry, before);
      if (secrets.length) return refuse(secrets);
      if (before && same(before, entry))
        return ok(`"${id}" already has these values. Nothing changed.`);
      const builtin = !!view?.builtin;
      const name =
        (typeof entry['displayName'] === 'string' && entry['displayName']) || view?.name || id;
      const adding = !before && !builtin;
      const detail = [
        ...(view?.builtin ? [`Built-in harness: ${view.name}`] : []),
        `Display name: ${name}`,
        ...describeLaunch(entry, builtin),
        ...(before ? ['', 'Currently:', ...describeLaunch(before, builtin)] : []),
        ...shadowNote(),
      ].join('\n');
      if (
        !(await port.confirm(
          adding
            ? `An agent wants to add the custom harness "${name}" to User settings.`
            : `An agent wants to change the harness "${name}" in User settings.`,
          detail,
          adding ? 'Add Harness' : 'Change Harness',
        ))
      )
        return cancelled();
      return commitHarness(
        id,
        before,
        (fresh, index) => {
          if (index >= 0) fresh[index] = entry;
          else fresh.push(entry);
          return fresh;
        },
        `"${name}" saved in User settings. New sessions use it.`,
      );
    },
  );

  server.registerTool(
    'remove_harness',
    {
      title: 'Remove a harness',
      description:
        "Removes a harness's entry from user settings, after the user confirms: a custom harness disappears; a " +
        'built-in one goes back to its defaults (its command override, env, presets and MCP servers there go too).',
      inputSchema: z.object({ id: z.string() }),
      annotations: REMOVE,
    },
    async ({ id: rawId }) => {
      const id = rawId.trim();
      const list = userHarnesses();
      if (typeof list === 'string') return toolError(list);
      const duplicate = duplicateHarness(list, id);
      if (duplicate) return duplicate;
      const entry = userEntry(list, id);
      if (!entry) return toolError(`"${id}" has no entry in User settings.`);
      const view = port.harnesses().find((h) => h.id === id);
      const name = view?.name ?? id;
      const parts = [
        'command',
        'args',
        'env',
        'presets',
        'startOptions',
        'mcpServers',
        'agentInstructions',
      ];
      const has = parts.filter((p) => entry[p] !== undefined);
      if (
        !(await port.confirm(
          view?.builtin
            ? `An agent wants to reset the built-in harness "${name}" to its defaults.`
            : `An agent wants to remove the custom harness "${name}".`,
          [
            `Removes its entry from User settings${has.length ? ` (${has.join(', ')})` : ''}.`,
            ...shadowNote(),
          ].join('\n'),
          view?.builtin ? 'Reset Harness' : 'Remove Harness',
        ))
      )
        return cancelled();
      return commitHarness(
        id,
        entry,
        (fresh, index) => {
          fresh.splice(index, 1);
          return fresh.length ? fresh : undefined;
        },
        view?.builtin ? `"${name}" is back to its defaults.` : `"${name}" was removed.`,
      );
    },
  );

  // ---------------- Start presets ----------------

  /** A harness's name for messages: the registry's, else the user entry's display name, else its id. */
  const harnessName = (id: string, entry: Raw | undefined) =>
    port.harnesses().find((h) => h.id === id)?.name ??
    (typeof entry?.['displayName'] === 'string' && entry['displayName']
      ? entry['displayName']
      : id);

  server.registerTool(
    'set_start_preset',
    {
      title: 'Add or change a start preset',
      description:
        "Adds or changes a harness's start preset (offered in New Session) in user settings, after the user " +
        'confirms. A preset sets config options (configId → value, e.g. mode or model), `_meta` for the setup ' +
        'requests, and startup commands sent before the first prompt. A preset with the id of a built-in one ' +
        'replaces it. Fields you leave out keep their value. Preset values are sent to the agent as stored ' +
        '(`${env:NAME}` is not expanded), so they cannot hold secrets: put those in the harness env (set_harness).',
      inputSchema: z.object({
        harnessId: z.string(),
        id: z.string(),
        label: z.string().optional(),
        description: z.string().optional(),
        configOptions: z.record(z.string(), z.union([z.string(), z.boolean()])).optional(),
        meta: z.record(z.string(), z.unknown()).optional(),
        startupCommands: z
          .array(
            z.union([
              z.string(),
              z.object({ text: z.string(), rerunOnReconnect: z.boolean().optional() }),
            ]),
          )
          .optional(),
      }),
      annotations: WRITE,
    },
    async (input) => {
      const harnessId = input.harnessId.trim();
      const id = input.id.trim();
      const list = userHarnesses();
      if (typeof list === 'string') return toolError(list);
      const duplicate = duplicateHarness(list, harnessId);
      if (duplicate) return duplicate;
      const shown = userEntry(list, harnessId);
      // A user entry counts even when a workspace harness list hides it from the registry here.
      const view = port.harnesses().find((h) => h.id === harnessId);
      if (!view && !shown) return toolError(`No harness "${harnessId}". Use list_harnesses.`);
      if (!ID.test(id))
        return toolError('A preset id uses letters, digits, ".", "_" or "-" (at most 64).');
      if (!shown && view && !view.builtin)
        return toolError(
          `"${harnessId}" is defined in workspace settings; agents only change user settings. Edit it there.`,
        );
      const entry: Raw = shown ? { ...shown } : { id: harnessId };
      if (entry['presets'] !== undefined && !Array.isArray(entry['presets']))
        return toolError(
          `The presets of "${harnessId}" in User settings are not a list; fix them first.`,
        );
      const presets = [...((entry['presets'] as unknown[] | undefined) ?? [])];
      const duplicatePreset = duplicatePresets(presets, id, harnessId);
      if (duplicatePreset) return duplicatePreset;
      const at = idIndexes(presets, id).at(-1) ?? -1;
      const before = at >= 0 && isRecord(presets[at]) ? presets[at] : undefined;
      const builtinPreset = !before && !!view?.presets.some((p) => p.id === id);
      const raw: Raw = { ...(before ?? {}), id };
      for (const key of [
        'label',
        'description',
        'configOptions',
        'meta',
        'startupCommands',
      ] as const)
        if (input[key] !== undefined) raw[key] = input[key];
      raw['label'] ??= id;
      const problems: string[] = [];
      // Only invalid parts refuse the call: a template the user wrote may stay (`presetSecrets` refuses new ones).
      const [preset] = parseStartPresets(
        [raw],
        'preset',
        (m) => problems.push(m),
        () => undefined,
      );
      if (!preset || problems.length)
        return refuse(problems.length ? problems : ['invalid preset']);
      const secrets = presetSecrets(raw, before);
      if (secrets.length) return refuse(secrets);
      if (before && same(before, raw))
        return ok(`The preset "${id}" already has these values. Nothing changed.`);
      const name = harnessName(harnessId, shown);
      const detail = [
        `Harness: ${name}`,
        `Label: ${preset.label}`,
        ...(preset.description ? [`Description: ${preset.description}`] : []),
        ...describePreset(preset, before),
        ...(builtinPreset ? ['', 'Replaces the built-in preset with this id.'] : []),
        ...shadowNote(),
      ].join('\n');
      if (
        !(await port.confirm(
          `An agent wants to ${before ? 'change' : 'add'} the start preset "${preset.label}" for ${name}.`,
          detail,
          before ? 'Change Preset' : 'Add Preset',
        ))
      )
        return cancelled();
      if (at >= 0) presets[at] = raw;
      else presets.push(raw);
      entry['presets'] = presets;
      return commitHarness(
        harnessId,
        shown,
        (fresh, index) => {
          if (index >= 0) fresh[index] = entry;
          else fresh.push(entry);
          return fresh;
        },
        `The preset "${preset.label}" is saved for ${name} in User settings.`,
      );
    },
  );

  server.registerTool(
    'remove_start_preset',
    {
      title: 'Remove a start preset',
      description:
        "Removes a start preset from a harness's entry in user settings, after the user confirms. Built-in " +
        'presets cannot be removed (one in the settings with the same id replaces it).',
      inputSchema: z.object({ harnessId: z.string(), presetId: z.string() }),
      annotations: REMOVE,
    },
    async ({ harnessId: rawHarness, presetId: rawPreset }) => {
      const harnessId = rawHarness.trim();
      const presetId = rawPreset.trim();
      const list = userHarnesses();
      if (typeof list === 'string') return toolError(list);
      const duplicate = duplicateHarness(list, harnessId);
      if (duplicate) return duplicate;
      const shown = userEntry(list, harnessId);
      const presets =
        shown && Array.isArray(shown['presets']) ? [...(shown['presets'] as unknown[])] : [];
      const duplicatePreset = duplicatePresets(presets, presetId, harnessId);
      if (duplicatePreset) return duplicatePreset;
      const at = idIndexes(presets, presetId).at(-1) ?? -1;
      const view = port.harnesses().find((h) => h.id === harnessId);
      if (!shown || at < 0)
        return toolError(
          view?.presets.some((p) => p.id === presetId)
            ? `"${presetId}" is not in User settings: it is a built-in preset of ${view.name} (built-in presets ` +
                'cannot be removed) or comes from workspace settings.'
            : `No preset "${presetId}" for "${harnessId}" in User settings.`,
        );
      const preset = presets[at];
      const label =
        isRecord(preset) && typeof preset['label'] === 'string' ? preset['label'] : presetId;
      const name = harnessName(harnessId, shown);
      if (
        !(await port.confirm(
          `An agent wants to remove the start preset "${label}" from ${name}.`,
          ['From User settings.', ...shadowNote()].join('\n'),
          'Remove Preset',
        ))
      )
        return cancelled();
      presets.splice(at, 1);
      const entry: Raw = { ...shown };
      if (presets.length) entry['presets'] = presets;
      else delete entry['presets'];
      return commitHarness(
        harnessId,
        shown,
        (fresh, index) => {
          fresh[index] = entry;
          return fresh;
        },
        `The preset "${label}" was removed.`,
      );
    },
  );
}
