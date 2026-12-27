/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Approvals of repository `.mcp.json` servers (review finding on #161). The user decides per file and content:
 * the decision is stored with the SHA-256 of the file's `mcpServers`, so any change asks again. Declines are
 * remembered too (until the content changes). Concurrent setups in the same folder (e.g. reconnecting after a
 * window reload) share one question. No VS Code API: storage and the dialog are injected.
 */
import type { McpJsonApprovalRequest } from './resolveMcpServers';

const MCP_JSON_APPROVALS_KEY = 'sunbeam.mcpJsonApprovals';

interface Decision {
  hash: string;
  approved: boolean;
}

/** A `Memento`-shaped store (VS Code `globalState`; a map in tests). */
export interface ApprovalStore {
  get(key: string): unknown;
  update(key: string, value: unknown): PromiseLike<void>;
}

export class McpJsonApprovals {
  private readonly pending = new Map<string, Promise<boolean>>();

  constructor(
    private readonly store: ApprovalStore,
    /** Shows the question; resolves true only for an explicit approval (closing the dialog declines). */
    private readonly ask: (request: McpJsonApprovalRequest) => PromiseLike<boolean>,
  ) {}

  private decisions(): Record<string, Decision> {
    const raw = this.store.get(MCP_JSON_APPROVALS_KEY);
    return raw && typeof raw === 'object' ? (raw as Record<string, Decision>) : {};
  }

  /** The stored decision for exactly this content, else the user's answer (asked once per file and content). */
  approve(request: McpJsonApprovalRequest): Promise<boolean> {
    const known = this.decisions()[request.file];
    if (known?.hash === request.hash) return Promise.resolve(known.approved);
    const key = `${request.file}\n${request.hash}`;
    let answer = this.pending.get(key);
    if (!answer) {
      answer = (async () => {
        let approved: boolean;
        try {
          approved = await this.ask(request);
        } catch {
          approved = false;
        }
        await this.store.update(MCP_JSON_APPROVALS_KEY, {
          ...this.decisions(),
          [request.file]: { hash: request.hash, approved },
        });
        return approved;
      })().finally(() => this.pending.delete(key));
      this.pending.set(key, answer);
    }
    return answer;
  }

  /**
   * #159 PR B: the stored decision for exactly this content of `file`, for Manage MCP Servers (never asks):
   * `approved`, `declined`, or `undecided` (never asked, or the content changed since).
   */
  decision(file: string, hash: string): 'approved' | 'declined' | 'undecided' {
    const known = this.decisions()[file];
    if (known?.hash !== hash) return 'undecided';
    return known.approved ? 'approved' : 'declined';
  }

  /** Forgets every approval and decline (command `Sunbeam: Reset MCP Server Approvals`). */
  async reset(): Promise<void> {
    await this.store.update(MCP_JSON_APPROVALS_KEY, undefined);
  }
}

/** Every `${VAR}` / `${VAR:-default}` a server would expand from the environment. */
function envReferences(texts: readonly string[]): string[] {
  const names = new Set<string>();
  for (const t of texts)
    for (const m of t.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-[^}]*)?\}/g))
      if (m[1]) names.add(m[1]);
  return [...names];
}

/** The dialog's detail text: what each server runs or contacts, and which secrets it would receive. */
export function describeApproval(request: McpJsonApprovalRequest): string {
  const lines = request.servers.map((s) => {
    const texts =
      s.transport === 'stdio'
        ? [s.command, ...s.args, ...Object.values(s.env)]
        : [s.url, ...Object.values(s.headers)];
    const what =
      s.transport === 'stdio'
        ? `runs ${[s.command, ...s.args].join(' ')}`
        : `connects to ${s.url} (${s.transport})`;
    const keys = Object.keys(s.transport === 'stdio' ? s.env : s.headers);
    const extras = [
      keys.length ? `${s.transport === 'stdio' ? 'env' : 'headers'}: ${keys.join(', ')}` : '',
      envReferences(texts).length
        ? `reads your environment: ${envReferences(texts).join(', ')}`
        : '',
    ].filter(Boolean);
    return `• ${s.name}: ${what}${extras.length ? ` [${extras.join('; ')}]` : ''}`;
  });
  return [
    `${request.file} is part of the repository. Allowing lets the agent start these MCP servers with the values shown:`,
    '',
    ...lines,
    '',
    'You will be asked again if this file changes. Reset with "Sunbeam: Reset MCP Server Approvals".',
  ].join('\n');
}
