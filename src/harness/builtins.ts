/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { type StartPreset } from './startOptions';

/** A locally installed CLI that a built-in harness prefers over its registry distribution (#150). */
export interface LocalCli {
  /** Executable name, looked up on PATH, then in `homeDirs` (`.exe` added on Windows). */
  command: string;
  /** Arguments that start its ACP server. */
  args: readonly string[];
  /** Capability probe: the CLI is used only when this exits 0. */
  probeArgs: readonly string[];
  /** Install directories relative to the user's home, searched after PATH. */
  homeDirs: readonly string[];
  /**
   * #213: files the CLI keeps for a session after `session/close` and that no ACP request removes, relative to the
   * user's home; `{sessionId}` stands for the session. A harness probe deletes them for its own session.
   */
  probeLeftovers?: readonly string[];
}

export interface BuiltinHarness {
  id: string;
  displayName: string;
  icon: string;
  /** Candidate ACP Registry IDs, in order of preference (the registry uses different IDs than we do). */
  registryIds: string[];
  /** Start presets offered in New Session (#28); settings presets with the same id replace them. */
  presets?: readonly StartPreset[];
  /** #222: the command that starts Remote Control (the New Session checkbox). */
  remoteControlCommand?: string;
  /** Default environment for the agent process: over the registry env, under the settings env. */
  env?: Readonly<Record<string, string>>;
  /** Launched instead of the registry distribution when installed (`sunbeam.harnesses` commands still win). */
  localCli?: LocalCli;
}

/** The built-in harnesses (overview D3). Registry IDs verified against the live registry on 2026-12-08. */
export const BUILTIN_HARNESSES: readonly BuiltinHarness[] = [
  {
    id: 'claude-agent',
    displayName: 'Claude Agent',
    icon: 'sparkle',
    registryIds: ['claude-acp'],
    // Claude Code ≥ 2.1.337 turns its TodoWrite/Task tools off for models it does not list (the Claude 5
    // family), so the agent never sends checklist plan updates. This opts back in (#53).
    env: { CLAUDE_CODE_ENABLE_TODO_TOOLS: '1' },
    // Claude Agent ACP (≥ 0.115) serves `/remote-control [name]` itself and answers with the session URL. Remote
    // Control ends with the agent process, so it is started again after a reconnect. #222: a New Session checkbox
    // (it replaced the built-in "Remote Control" preset).
    remoteControlCommand: '/remote-control',
  },
  { id: 'codex', displayName: 'Codex', icon: 'hubot', registryIds: ['codex-acp'] },
  // Replaced Gemini CLI on 2026-12-08 (user decision, overview D3). The registry has only an older binary
  // (1.5.2, 3 slash commands); the Antigravity CLI's `agy acp` (1.5.26) has the full command set and reuses the
  // CLI login and data dir (~/.gemini/antigravity-cli), so it wins when installed (#150).
  {
    id: 'antigravity',
    displayName: 'Antigravity',
    icon: 'rocket',
    registryIds: ['antigravity-acp'],
    localCli: {
      command: 'agy',
      args: ['acp'],
      probeArgs: ['acp', '--help'],
      homeDirs: ['.local/bin'],
      // agy 1.5.29 has no `session/delete`; `session/close` keeps the conversation (~400 KB per probe, #213). It is
      // a SQLite file: its write-ahead log and shared-memory files go with it when the agent left them.
      probeLeftovers: [
        '.gemini/antigravity-cli/conversations/{sessionId}.db',
        '.gemini/antigravity-cli/conversations/{sessionId}.db-wal',
        '.gemini/antigravity-cli/conversations/{sessionId}.db-shm',
      ],
    },
  },
];
