/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * #159: managed MCP servers, the third scope next to user and workspace `sunbeam.mcpServers`. They are kept in
 * `globalState` on this machine (never in a settings file), in the `sunbeam.mcpServers` entry shape including the
 * `default` field (absent = in the default set), and reach only the sessions whose selection includes them. Secrets
 * must be `${env:NAME}` templates, as in settings (#168). No VS Code API: the store is injected.
 */
import { argsProblems, mapProblems, textProblems } from './config/configSecrets';
import type { ApprovalStore } from './mcpJsonApprovals';
import { parseMcpServers } from './mcpServers';

const MANAGED_MCP_SERVERS_KEY = 'sunbeam.managedMcpServers';
/** The built-in Sunbeam MCP server's name; another server of that name would never be sent (#66). */
const RESERVED_NAME = 'sunbeam';

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** Why `entry` may not be stored as managed server `name` (empty when it may). */
export function managedServerProblems(name: string, entry: unknown): string[] {
  const at = `managed MCP server "${name}"`;
  if (!name.trim()) return ['The server name is empty.'];
  if (name.trim() === RESERVED_NAME)
    return [`The name "${RESERVED_NAME}" is reserved for the built-in Sunbeam MCP server.`];
  const warnings: string[] = [];
  const parsed = parseMcpServers({ [name]: entry }, at, 'managed', (m) => warnings.push(m)).get(
    name.trim(),
  );
  if (!parsed) return warnings.length ? warnings : [`${at}: expected a server entry.`];
  if (warnings.length) return warnings;
  return parsed.transport === 'stdio'
    ? [
        ...argsProblems(`${at}.command`, [parsed.command, ...parsed.args]),
        ...mapProblems(`${at}.env`, parsed.env),
      ]
    : [...textProblems(`${at}.url`, parsed.url), ...mapProblems(`${at}.headers`, parsed.headers)];
}

/**
 * The entry as stored: only the fields the parser understood (`type`, `command`/`args`/`env` or `url`/`headers`,
 * `default: false` when out of the default set). Unknown fields never reach `globalState`, so nothing unchecked (for
 * example an `env` on an http entry) can hold a secret literal (review finding on #159).
 */
function storedEntry(name: string, entry: unknown): Record<string, unknown> {
  const parsed = parseMcpServers({ [name]: entry }, 'managed', 'managed', () => undefined).get(
    name,
  );
  if (!parsed) throw new Error(`managed MCP server "${name}": expected a server entry.`);
  const out: Record<string, unknown> =
    parsed.transport === 'stdio'
      ? { type: 'stdio', command: parsed.command, args: parsed.args, env: parsed.env }
      : { type: parsed.transport, url: parsed.url, headers: parsed.headers };
  if (!parsed.inDefault) out['default'] = false;
  return out;
}

export class ManagedMcpServers {
  private readonly listeners = new Set<() => void>();
  /** Changes run one after another, so two changes never read the same old value (review finding on #159). */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly store: ApprovalStore) {}

  /** The stored servers by name (raw entries; parse with `parseMcpServers`, source `managed`). */
  all(): Record<string, unknown> {
    const raw = this.store.get(MANAGED_MCP_SERVERS_KEY);
    return isRecord(raw) ? raw : {};
  }

  /** Adds or replaces a server. Throws with the problems when the entry is invalid or holds a secret literal. */
  set(name: string, entry: Record<string, unknown>): Promise<void> {
    const key = name.trim();
    const problems = managedServerProblems(name, entry);
    if (problems.length) return Promise.reject(new Error(problems.join('\n')));
    const stored = storedEntry(key, entry);
    return this.change((servers) => ({ ...servers, [key]: stored }));
  }

  /**
   * Replaces server `from` with `entry` under `to` in one change (an edit that renames it; #159 PR B). False, and
   * nothing changes, when `from` is gone or `to` is another server's name. Throws like `set` for an invalid entry.
   */
  async replace(from: string, to: string, entry: Record<string, unknown>): Promise<boolean> {
    const oldKey = from.trim();
    const key = to.trim();
    const problems = managedServerProblems(to, entry);
    if (problems.length) throw new Error(problems.join('\n'));
    const stored = storedEntry(key, entry);
    let done = false;
    await this.change((servers) => {
      if (!Object.hasOwn(servers, oldKey)) return undefined;
      if (key !== oldKey && Object.hasOwn(servers, key)) return undefined;
      done = true;
      // The same place in the list: a rename does not move the server.
      return Object.fromEntries(
        Object.entries(servers).map(([n, v]) => (n === oldKey ? [key, stored] : [n, v])),
      );
    });
    return done;
  }

  /** Puts a server in the default set or takes it out; false when there is no server of that name. */
  async setDefault(name: string, inDefault: boolean): Promise<boolean> {
    const key = name.trim();
    let found = false;
    await this.change((servers) => {
      const entry = Object.hasOwn(servers, key) ? servers[key] : undefined;
      if (!isRecord(entry)) return undefined;
      found = true;
      const { default: _old, ...rest } = entry;
      return { ...servers, [key]: inDefault ? rest : { ...rest, default: false } };
    });
    return found;
  }

  /** Removes a server; false when there is none of that name. */
  async remove(name: string): Promise<boolean> {
    const key = name.trim();
    let found = false;
    await this.change((servers) => {
      if (!Object.hasOwn(servers, key)) return undefined;
      found = true;
      return Object.fromEntries(Object.entries(servers).filter(([name]) => name !== key));
    });
    return found;
  }

  /** Called after every change made through this store. */
  onDidChange(listener: () => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  /** Queues a read-modify-write; `update` returns the new servers, or undefined to leave them unchanged. */
  private change(
    update: (servers: Record<string, unknown>) => Record<string, unknown> | undefined,
  ): Promise<void> {
    const run = this.queue.then(async () => {
      const next = update(this.all());
      if (!next) return;
      await this.store.update(MANAGED_MCP_SERVERS_KEY, next);
      for (const l of this.listeners) l();
    });
    this.queue = run.catch(() => undefined);
    return run;
  }
}
