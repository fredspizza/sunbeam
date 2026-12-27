/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { type StartOptionsSpec, type StartPreset } from './startOptions';

/** Where the harness process runs. `session` = the session's cwd (default). */
type CwdPolicy = 'session' | 'workspace' | 'home';

/** `local`: a built-in launched from its locally installed CLI instead of the registry (#150). */
type HarnessSource = 'registry' | 'local' | 'settings' | 'custom';

/** A concrete, launchable process description. Args and env values may contain templates. */
export interface LaunchSpec {
  command: string;
  args: string[];
  env?: Record<string, string> | undefined;
  cwdPolicy: CwdPolicy;
  /**
   * A registry `npx`/`uvx` launch: how many leading `args` start the package runner (`--yes <package>`,
   * `<package>`). Settings `args` replace only the agent's arguments after them (#160 review).
   */
  runnerArgCount?: number | undefined;
}

/** A registry `binary` distribution that must be downloaded before it can be launched. */
export interface BinaryInstall {
  archiveUrl: string;
  sha256?: string | undefined;
  /** Command path relative to the extracted archive root (e.g. `./claude-agent-acp`). */
  cmd: string;
  args: string[];
  env?: Record<string, string> | undefined;
  /** Where the installed binary runs; default `session` (#160 review: settings `cwdPolicy` applies to it). */
  cwdPolicy?: CwdPolicy | undefined;
}

export type DistributionKind = 'npx' | 'uvx' | 'binary';

/**
 * Which implementation of a built-in with a local CLI is launched (#150): the CLI (`agy acp`) or the registry
 * distribution. They keep separate session stores, so each session reconnects with the one that created it.
 */
export type LaunchVariant = 'local' | 'registry';

/** One way to launch a harness: a command, a binary to install first, or the reason it cannot be launched. */
export interface LaunchOption {
  launch?: LaunchSpec | undefined;
  install?: BinaryInstall | undefined;
  launchError?: string | undefined;
}

interface RegistryInfo {
  /** ID of the agent in the ACP Registry (differs from our harness ID). */
  agentId: string;
  version?: string | undefined;
  description?: string | undefined;
  iconUrl?: string | undefined;
  distributionKind?: DistributionKind | undefined;
}

/**
 * Opaque descriptor for a local model provider (Harbor/MLX/Ollama next wave). Passed through untouched;
 * no logic in the extension depends on its contents yet.
 */
type ModelProviderDescriptor = Record<string, unknown>;

export interface HarnessDefinition {
  id: string;
  displayName: string;
  /** Codicon ID or an icon URL/path. */
  icon?: string | undefined;
  source: HarnessSource;
  /** Undefined when the harness cannot be launched (see `launchError`) or needs a binary install first. */
  launch?: LaunchSpec | undefined;
  /** Set when the launch spec comes from a registry binary that must be installed first. */
  install?: BinaryInstall | undefined;
  /** Human-readable reason why the harness cannot be launched as-is. */
  launchError?: string | undefined;
  /** Set for built-ins with a local CLI: which implementation `launch`/`install` start (#150). */
  launchVariant?: LaunchVariant | undefined;
  /** The registry option while the local CLI is preferred, for sessions the registry binary created (#150). */
  registryFallback?: LaunchOption | undefined;
  /** #213: the local CLI's `probeLeftovers` (relative to home, `{sessionId}`), deleted after a harness probe. */
  probeLeftovers?: readonly string[] | undefined;
  protocolPreference?: 1 | 2 | undefined;
  modelProvider?: ModelProviderDescriptor | undefined;
  registry?: RegistryInfo | undefined;
  /** Start options applied to every new session (#28). */
  startDefaults?: StartOptionsSpec | undefined;
  /** Named start options offered in New Session (#28): built-in ones, then the settings' (same id replaces). */
  startPresets?: StartPreset[] | undefined;
  /**
   * #222: the command that starts Remote Control (continue the session from another device), offered as a checkbox
   * in New Session. Undefined: the harness has none.
   */
  remoteControlCommand?: string | undefined;
  /**
   * Overrides `sunbeam.agentInstructions` for this harness (#55); `""` turns them off. Undefined: use the
   * global setting.
   */
  agentInstructions?: string | undefined;
  /** Raw `sunbeam.harnesses[].mcpServers` (#66), parsed when a session starts (`src/mcp/`). */
  mcpServers?: unknown;
  /** Whether sessions get the workspace `.mcp.json` servers (#66); undefined: all harnesses but Claude Agent. */
  readMcpJson?: boolean | undefined;
  /** One of `BUILTIN_HARNESSES` (overview D3): its settings entry can be reset, not removed (#160). */
  builtin?: boolean | undefined;
  /**
   * `"enabled": false` in its settings entry (#160): left out of New Session and every other way to start a
   * session; its existing sessions still reconnect.
   */
  disabled?: boolean | undefined;
}

/** One entry of the `sunbeam.harnesses` setting. */
export interface HarnessSetting {
  id: string;
  displayName?: string | undefined;
  icon?: string | undefined;
  command?: string | undefined;
  args?: string[] | undefined;
  env?: Record<string, string> | undefined;
  cwdPolicy?: CwdPolicy | undefined;
  protocolPreference?: 1 | 2 | undefined;
  modelProvider?: ModelProviderDescriptor | undefined;
  /** Raw (validated by `parseStartOptions`). */
  startOptions?: unknown;
  /** Raw (validated by `parseStartPresets`). */
  presets?: unknown;
  /** Raw: a string (#222); `""` turns a built-in's Remote Control checkbox off. */
  remoteControlCommand?: unknown;
  /** Raw: a string, else ignored with a warning (#55). */
  agentInstructions?: unknown;
  /** Raw: an object of MCP servers by name (#66), parsed when a session starts. */
  mcpServers?: unknown;
  /** Raw: a boolean, else ignored with a warning (#66). */
  readMcpJson?: unknown;
  /** Raw: the ACP Registry agent this entry launches (#160); a string, else ignored with a warning. */
  registryId?: unknown;
  /** Raw: `false` disables the harness (#160); a boolean, else ignored with a warning. */
  enabled?: unknown;
}

// ---- ACP Registry JSON (v1) — shape verified against the live registry on 2026-12-08 ----

interface RegistryPackageDistribution {
  package: string;
  args?: string[] | undefined;
  env?: Record<string, string> | undefined;
}

interface RegistryBinaryTarget {
  archive: string;
  cmd: string;
  sha256?: string | undefined;
  args?: string[] | undefined;
  env?: Record<string, string> | undefined;
}

export interface RegistryAgent {
  id: string;
  name: string;
  version?: string | undefined;
  description?: string | undefined;
  icon?: string | undefined;
  distribution?: {
    npx?: RegistryPackageDistribution | undefined;
    uvx?: RegistryPackageDistribution | undefined;
    binary?: Record<string, RegistryBinaryTarget> | undefined;
    [kind: string]: unknown;
  };
}

export interface RegistryDocument {
  version?: string | undefined;
  agents: RegistryAgent[];
  /** Records left out because they lack a string id or name (#160 review). */
  skipped?: number | undefined;
}
