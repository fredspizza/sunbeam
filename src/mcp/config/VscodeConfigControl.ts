/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * The `configuration` port (#158) on VS Code settings and the harness registry. Writes go to the Global (user) or
 * Workspace target; reads use `inspect` so each scope is seen on its own.
 */
import * as vscode from 'vscode';
import { type HarnessRegistry } from '../../harness/HarnessRegistry';
import { type ManagedMcpServers } from '../ManagedMcpServers';
import { type Prompter } from '../../views/Prompter';
import { type ConfigControlPort, type HarnessView, type SettingsScope } from './configControl';

export interface VscodeConfigControlDeps {
  registry: Pick<HarnessRegistry, 'getAll'>;
  prompter: () => Prompter;
  /** #159: the managed MCP servers (read only here). */
  managed: Pick<ManagedMcpServers, 'all'>;
}

const target = (scope: SettingsScope) =>
  scope === 'user' ? vscode.ConfigurationTarget.Global : vscode.ConfigurationTarget.Workspace;

function inspect(key: string, scope: SettingsScope): unknown {
  const i = vscode.workspace.getConfiguration('sunbeam').inspect<unknown>(key);
  return scope === 'user' ? i?.globalValue : i?.workspaceValue;
}

export class VscodeConfigControl implements ConfigControlPort {
  constructor(private readonly d: VscodeConfigControlDeps) {}

  mcpServers(scope: SettingsScope): unknown {
    return inspect('mcpServers', scope);
  }

  async writeMcpServers(
    scope: SettingsScope,
    value: Record<string, unknown> | undefined,
  ): Promise<void> {
    await vscode.workspace.getConfiguration('sunbeam').update('mcpServers', value, target(scope));
  }

  managedServers(): unknown {
    return this.d.managed.all();
  }

  harnessSettings(scope: SettingsScope): unknown {
    return inspect('harnesses', scope);
  }

  async writeUserHarnesses(value: unknown[] | undefined): Promise<void> {
    await vscode.workspace
      .getConfiguration('sunbeam')
      .update('harnesses', value, vscode.ConfigurationTarget.Global);
  }

  harnesses(): HarnessView[] {
    return this.d.registry.getAll().map((h) => ({
      id: h.id,
      name: h.displayName,
      builtin: h.builtin === true,
      command: h.launch?.command,
      args: h.launch?.args ?? [],
      envNames: Object.keys(h.launch?.env ?? {}),
      launchError: h.launchError,
      presets: (h.startPresets ?? []).map((p) => ({
        id: p.id,
        label: p.label,
        ...(p.description ? { description: p.description } : {}),
      })),
    }));
  }

  canWriteWorkspace(): boolean {
    return (vscode.workspace.workspaceFolders?.length ?? 0) > 0;
  }

  confirm(message: string, detail: string, action: string): Promise<boolean> {
    return this.d.prompter().confirm(message, detail, action);
  }
}
