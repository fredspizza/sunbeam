/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * The `configuration` tool group of the built-in Sunbeam MCP server (#158): what the tools need to read and write
 * `sunbeam.mcpServers` and `sunbeam.harnesses`, as a port without VS Code API so the rules can be unit tested.
 * `VscodeConfigControl` implements it.
 */

/** A settings scope: user (global) settings, or the workspace's. */
export type SettingsScope = 'user' | 'workspace';

/** A harness as resolved by the registry (built-in or custom), for listing and checks. */
export interface HarnessView {
  id: string;
  name: string;
  /** Built-in harnesses (overview D3) can be configured but not removed; registry harnesses (#160) can. */
  builtin: boolean;
  /** How it launches now, or why it cannot. */
  command?: string | undefined;
  args: string[];
  envNames: string[];
  launchError?: string | undefined;
  /** Every preset New Session offers (built-in ones and the settings'). */
  presets: { id: string; label: string; description?: string | undefined }[];
}

export interface ConfigControlPort {
  /** The raw `sunbeam.mcpServers` value set in `scope` (undefined when that scope sets none). */
  mcpServers(scope: SettingsScope): unknown;
  /** Writes `sunbeam.mcpServers` in `scope`; undefined removes the value. */
  writeMcpServers(scope: SettingsScope, value: Record<string, unknown> | undefined): Promise<void>;
  /** #159: the raw managed MCP servers (kept in `globalState`); the tools only read them. */
  managedServers(): unknown;
  /** The raw `sunbeam.harnesses` value set in `scope`. */
  harnessSettings(scope: SettingsScope): unknown;
  /** Writes `sunbeam.harnesses` in user settings (agents never write the workspace list; decision on #158). */
  writeUserHarnesses(value: unknown[] | undefined): Promise<void>;
  harnesses(): HarnessView[];
  /** A workspace folder is open (workspace settings can be written). */
  canWriteWorkspace(): boolean;
  /** A modal confirmation; true when the user chose `action`. */
  confirm(message: string, detail: string, action: string): Promise<boolean>;
}
