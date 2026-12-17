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

export class ManagedMcpServers {
  private readonly listeners = new Set<() => void>();

  constructor(private readonly store: ApprovalStore) {}

  /** The stored servers by name (raw entries; parse with `parseMcpServers`, source `managed`). */
  all(): Record<string, unknown> {
    const raw = this.store.get(MANAGED_MCP_SERVERS_KEY);
    return isRecord(raw) ? raw : {};
  }

  /** Adds or replaces a server. Throws with the problems when the entry is invalid or holds a secret literal. */
  async set(name: string, entry: Record<string, unknown>): Promise<void> {
    const problems = managedServerProblems(name, entry);
    if (problems.length) throw new Error(problems.join('\n'));
    await this.write({ ...this.all(), [name.trim()]: entry });
  }

  /** Puts a server in the default set or takes it out; false when there is no server of that name. */
  async setDefault(name: string, inDefault: boolean): Promise<boolean> {
    const servers = this.all();
    const entry = servers[name];
    if (!isRecord(entry)) return false;
    const { default: _old, ...rest } = entry;
    await this.write({ ...servers, [name]: inDefault ? rest : { ...rest, default: false } });
    return true;
  }

  /** Removes a server; false when there is none of that name. */
  async remove(name: string): Promise<boolean> {
    const servers = this.all();
    if (!(name in servers)) return false;
    const { [name]: _removed, ...rest } = servers;
    await this.write(rest);
    return true;
  }

  /** Called after every change made through this store. */
  onDidChange(listener: () => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  private async write(servers: Record<string, unknown>): Promise<void> {
    await this.store.update(MANAGED_MCP_SERVERS_KEY, servers);
    for (const l of this.listeners) l();
  }
}
