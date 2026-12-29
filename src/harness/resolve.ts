/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { mergePresets, parseStartOptions, parseStartPresets } from './startOptions';
import { BUILTIN_HARNESSES } from './builtins';
import {
  type BinaryInstall,
  type DistributionKind,
  type HarnessDefinition,
  type HarnessSetting,
  type LaunchOption,
  type LaunchSpec,
  type LaunchVariant,
  type RegistryAgent,
  type RegistryDocument,
} from './types';

/** Registry binary target key for the current machine, e.g. `darwin-aarch64`, `linux-x86_64`. */
export function platformKey(platform: NodeJS.Platform, arch: string): string | undefined {
  const os =
    platform === 'darwin'
      ? 'darwin'
      : platform === 'linux'
        ? 'linux'
        : platform === 'win32'
          ? 'windows'
          : undefined;
  const cpu = arch === 'arm64' ? 'aarch64' : arch === 'x64' ? 'x86_64' : undefined;
  return os && cpu ? `${os}-${cpu}` : undefined;
}

export interface RegistryLaunchResolution {
  kind?: DistributionKind | undefined;
  launch?: LaunchSpec | undefined;
  install?: BinaryInstall | undefined;
  error?: string | undefined;
}

/**
 * Picks a launchable distribution from a registry entry. Preference: npx, then binary for this platform,
 * then uvx. Unknown distribution kinds are reported, never thrown on.
 */
export function resolveRegistryLaunch(
  agent: RegistryAgent,
  platform: string | undefined,
): RegistryLaunchResolution {
  const dist = agent.distribution ?? {};
  if (dist.npx?.package) {
    return {
      kind: 'npx',
      launch: {
        command: 'npx',
        args: ['--yes', dist.npx.package, ...(dist.npx.args ?? [])],
        env: dist.npx.env,
        cwdPolicy: 'session',
        runnerArgCount: 2,
      },
    };
  }
  const binary = platform ? dist.binary?.[platform] : undefined;
  if (binary?.archive && binary.cmd) {
    return {
      kind: 'binary',
      install: {
        archiveUrl: binary.archive,
        sha256: binary.sha256,
        cmd: binary.cmd,
        args: binary.args ?? [],
        env: binary.env,
      },
    };
  }
  if (dist.uvx?.package) {
    return {
      kind: 'uvx',
      launch: {
        command: 'uvx',
        args: [dist.uvx.package, ...(dist.uvx.args ?? [])],
        env: dist.uvx.env,
        cwdPolicy: 'session',
        runnerArgCount: 1,
      },
    };
  }
  const kinds = Object.keys(dist);
  if (dist.binary && !binary) {
    return {
      error: `No ${agent.name} binary is published for this platform (${platform ?? 'unknown'}).`,
    };
  }
  return {
    error: kinds.length
      ? `Unsupported distribution kind(s) for ${agent.name}: ${kinds.join(', ')}.`
      : `${agent.name} has no distribution in the ACP Registry.`,
  };
}

function findRegistryAgent(
  registry: RegistryDocument | undefined,
  ids: string[],
): RegistryAgent | undefined {
  if (!registry) return undefined;
  for (const id of ids) {
    const found = registry.agents.find((a) => a.id === id);
    if (found) return found;
  }
  return undefined;
}

type StartFields = 'startDefaults' | 'startPresets' | 'remoteControlCommand';

/**
 * Start defaults, presets (#28) and the Remote Control command (#222) of a settings entry, over what the harness
 * already has. `remoteControlCommand: ""` turns a built-in's command off.
 */
function startSettings(
  def: Pick<HarnessDefinition, StartFields>,
  s: HarnessSetting,
  warn: (message: string) => void,
): Pick<HarnessDefinition, StartFields> {
  const at = `sunbeam.harnesses["${s.id}"]`;
  let remoteControlCommand = def.remoteControlCommand;
  const rc = s.remoteControlCommand;
  if (typeof rc === 'string') remoteControlCommand = rc.trim() || undefined;
  else if (rc !== undefined) warn(`${at}.remoteControlCommand: expected a string; ignored.`);
  return {
    remoteControlCommand,
    startDefaults:
      parseStartOptions(s.startOptions, `${at}.startOptions`, warn) ?? def.startDefaults,
    startPresets: mergePresets(
      def.startPresets ?? [],
      parseStartPresets(s.presets, `${at}.presets`, warn),
    ),
  };
}

/** A settings entry's `agentInstructions` (#55): a string, else the harness keeps what it has. */
function agentInstructionsSetting(
  def: Pick<HarnessDefinition, 'agentInstructions'>,
  s: HarnessSetting,
  warn: (message: string) => void,
): Pick<HarnessDefinition, 'agentInstructions'> {
  const raw = s.agentInstructions;
  if (raw === undefined || typeof raw === 'string')
    return { agentInstructions: raw ?? def.agentInstructions };
  warn(`sunbeam.harnesses["${s.id}"].agentInstructions: expected a string; ignored.`);
  return { agentInstructions: def.agentInstructions };
}

/** A settings entry's MCP fields (#66): `mcpServers` kept raw, `readMcpJson` a boolean or warned about. */
function mcpSetting(
  def: Pick<HarnessDefinition, 'mcpServers' | 'readMcpJson'>,
  s: HarnessSetting,
  warn: (message: string) => void,
): Pick<HarnessDefinition, 'mcpServers' | 'readMcpJson'> {
  let readMcpJson = def.readMcpJson;
  if (typeof s.readMcpJson === 'boolean') readMcpJson = s.readMcpJson;
  else if (s.readMcpJson !== undefined)
    warn(`sunbeam.harnesses["${s.id}"].readMcpJson: expected true or false; ignored.`);
  return { mcpServers: s.mcpServers ?? def.mcpServers, readMcpJson };
}

/** A settings entry's `enabled` (#160): `false` disables the harness; anything but a boolean is warned about. */
function disabledSetting(
  s: HarnessSetting,
  warn: (message: string) => void,
): Pick<HarnessDefinition, 'disabled'> {
  if (s.enabled === false) return { disabled: true };
  if (s.enabled !== undefined && s.enabled !== true)
    warn(`sunbeam.harnesses["${s.id}"].enabled: expected true or false; ignored.`);
  return {};
}

/** A settings entry's `registryId` (#160), trimmed; anything but a non-empty string is warned about. */
function registryIdSetting(s: HarnessSetting, warn: (message: string) => void): string | undefined {
  if (typeof s.registryId === 'string' && s.registryId.trim()) return s.registryId.trim();
  if (s.registryId !== undefined)
    warn(`sunbeam.harnesses["${s.id}"].registryId: expected an ACP Registry agent id; ignored.`);
  return undefined;
}

/** What the harness takes from its registry entry: the launch (or why there is none) and the registry info. */
function fromRegistry(
  agent: RegistryAgent,
  platform: string | undefined,
  env: Readonly<Record<string, string>> | undefined,
): Pick<HarnessDefinition, 'launch' | 'install' | 'launchError' | 'registry'> {
  const r = resolveRegistryLaunch(agent, platform);
  return {
    launch: r.launch && { ...r.launch, env: mergeEnv(r.launch.env, env) },
    install: r.install && { ...r.install, env: mergeEnv(r.install.env, env) },
    launchError: r.error,
    registry: {
      agentId: agent.id,
      version: agent.version,
      description: agent.description,
      iconUrl: agent.icon,
      distributionKind: r.kind,
    },
  };
}

/** Why a harness has no registry launch: the agent is missing, or there is no registry at all. */
function notInRegistry(name: string, registry: RegistryDocument | undefined): string {
  return registry
    ? `${name} is not listed in the ACP Registry.`
    : 'The ACP Registry is not available yet (offline and no cached copy).';
}

/** Merges env maps left to right; undefined when the result is empty. */
function mergeEnv(
  ...envs: (Readonly<Record<string, string>> | undefined)[]
): Record<string, string> | undefined {
  const merged = Object.assign({}, ...envs.filter(Boolean)) as Record<string, string>;
  return Object.keys(merged).length ? merged : undefined;
}

/**
 * A settings entry's `args`/`env`/`cwdPolicy` over a launch option (no `command`). `args` replace the agent's
 * arguments: a registry package runner keeps its `--yes <package>` / `<package>` prefix, and a local CLI keeps its
 * ACP subcommand (`appendArgs`).
 */
function applyPartial(option: LaunchOption, s: HarnessSetting, appendArgs: boolean): LaunchOption {
  const { launch, install } = option;
  if (launch) {
    const kept = appendArgs ? launch.args : launch.args.slice(0, launch.runnerArgCount ?? 0);
    return {
      ...option,
      launch: {
        ...launch,
        args: s.args ? [...kept, ...s.args] : launch.args,
        env: s.env ? { ...launch.env, ...s.env } : launch.env,
        cwdPolicy: s.cwdPolicy ?? launch.cwdPolicy,
      },
    };
  }
  if (install) {
    return {
      ...option,
      install: {
        ...install,
        args: s.args ?? install.args,
        env: s.env ? { ...install.env, ...s.env } : install.env,
        cwdPolicy: s.cwdPolicy ?? install.cwdPolicy,
      },
    };
  }
  return option;
}

function applySetting(
  def: HarnessDefinition,
  s: HarnessSetting,
  warn: (message: string) => void,
  builtinEnv?: Readonly<Record<string, string>>,
): HarnessDefinition {
  const next: HarnessDefinition = {
    ...def,
    displayName: s.displayName ?? def.displayName,
    icon: s.icon ?? def.icon,
    protocolPreference: s.protocolPreference ?? def.protocolPreference,
    modelProvider: s.modelProvider ?? def.modelProvider,
    ...startSettings(def, s, warn),
    ...agentInstructionsSetting(def, s, warn),
    ...mcpSetting(def, s, warn),
  };
  if (s.command) {
    // A settings command replaces any registry launch (and any pending binary install).
    next.launch = {
      command: s.command,
      args: s.args ?? [],
      env: mergeEnv(builtinEnv, s.env),
      cwdPolicy: s.cwdPolicy ?? 'session',
    };
    next.install = undefined;
    next.launchError = undefined;
    next.source = 'settings';
    next.launchVariant = undefined;
    next.registryFallback = undefined;
  } else if (s.args || s.env || s.cwdPolicy) {
    // Partial override: args replace, env merges. A local CLI keeps its ACP subcommand and gets the args
    // appended (`agy acp --sandbox`, #150); the registry fallback gets the same override as a registry launch.
    Object.assign(next, applyPartial(next, s, next.launchVariant === 'local'));
    if (next.registryFallback)
      next.registryFallback = applyPartial(next.registryFallback, s, false);
    next.source = 'settings';
  }
  return next;
}

/**
 * Merges built-ins (resolved from the registry) with the `sunbeam.harnesses` setting.
 * Launch precedence: a settings `command`, then a detected local CLI (#150), then the registry.
 * Settings entries with unknown IDs become Custom command harnesses.
 */
export function buildHarnessDefinitions(
  registry: RegistryDocument | undefined,
  /** Raw `sunbeam.harnesses` entries — user input, validated here. */
  settings: readonly unknown[],
  platform: string | undefined,
  /** Reports invalid settings (left out, never thrown). */
  warn: (message: string) => void = () => undefined,
  /** Harness ID → path of its detected local CLI (`detectLocalCommands`, #150). */
  localCommands: Readonly<Record<string, string>> = {},
): HarnessDefinition[] {
  const result: HarnessDefinition[] = [];
  const settingsById = new Map<string, HarnessSetting>();
  for (const s of settings) {
    if (!s || typeof s !== 'object') continue;
    const id = (s as { id?: unknown }).id;
    if (typeof id === 'string' && id.trim()) settingsById.set(id.trim(), s as HarnessSetting);
  }

  for (const b of BUILTIN_HARNESSES) {
    const agent = findRegistryAgent(registry, b.registryIds);
    let def: HarnessDefinition = {
      id: b.id,
      displayName: b.displayName,
      icon: b.icon,
      source: 'registry',
      builtin: true,
      startPresets: [...(b.presets ?? [])],
      ...(b.remoteControlCommand ? { remoteControlCommand: b.remoteControlCommand } : {}),
    };
    if (agent) def = { ...def, ...fromRegistry(agent, platform, b.env) };
    else def.launchError = notInRegistry(b.displayName, registry);
    const localCommand = b.localCli && localCommands[b.id];
    if (b.localCli) def.launchVariant = 'registry';
    if (b.localCli && localCommand) {
      // The local CLI is preferred over the registry launch, which stays for the sessions it created; the
      // registry entry still supplies icon and description.
      def = {
        ...def,
        source: 'local',
        launchVariant: 'local',
        registryFallback: {
          launch: def.launch,
          install: def.install,
          launchError: def.launchError,
        },
        launch: {
          command: localCommand,
          args: [...b.localCli.args],
          env: mergeEnv(b.env),
          cwdPolicy: 'session',
        },
        install: undefined,
        launchError: undefined,
        registry: def.registry && { ...def.registry, distributionKind: undefined },
        ...(b.localCli.probeLeftovers ? { probeLeftovers: b.localCli.probeLeftovers } : {}),
      };
    }
    const s = settingsById.get(b.id);
    if (s) {
      // A built-in already names its registry agent; `registryId` is checked but not used (#160).
      if (registryIdSetting(s, warn))
        warn(`sunbeam.harnesses["${b.id}"].registryId: ignored on a built-in harness.`);
      def = { ...applySetting(def, s, warn, b.env), ...disabledSetting(s, warn) };
      settingsById.delete(b.id);
    }
    result.push(def);
  }

  for (const s of settingsById.values()) {
    const registryId = registryIdSetting(s, warn);
    if (registryId) {
      // A registry harness (#160): launched like a built-in from the agent's registry distribution; the entry's
      // `command`, `args`, `env` and `cwdPolicy` override that launch as for a built-in.
      const agent = findRegistryAgent(registry, [registryId]);
      let def: HarnessDefinition = {
        id: s.id.trim(),
        displayName: agent?.name ?? registryId,
        icon: 'hubot',
        source: 'registry',
        startPresets: [],
      };
      if (agent) def = { ...def, ...fromRegistry(agent, platform, undefined) };
      else
        def = {
          ...def,
          registry: { agentId: registryId },
          launchError: notInRegistry(`ACP Registry agent "${registryId}"`, registry),
        };
      result.push({ ...applySetting(def, s, warn), ...disabledSetting(s, warn) });
      continue;
    }
    const def: HarnessDefinition = {
      id: s.id.trim(),
      displayName: s.displayName ?? s.id,
      icon: s.icon ?? 'terminal',
      source: 'custom',
      protocolPreference: s.protocolPreference,
      modelProvider: s.modelProvider,
      ...startSettings({ startPresets: [] }, s, warn),
      ...agentInstructionsSetting({}, s, warn),
      ...mcpSetting({}, s, warn),
    };
    if (s.command) {
      def.launch = {
        command: s.command,
        args: s.args ?? [],
        env: s.env,
        cwdPolicy: s.cwdPolicy ?? 'session',
      };
    } else {
      def.launchError = `Custom harness "${s.id}" has no command configured.`;
    }
    result.push({ ...def, ...disabledSetting(s, warn) });
  }
  return result;
}

/**
 * The harness launched as `variant` (#150): the registry fallback when the local CLI is preferred, else the
 * harness as resolved (no variant asked, a settings command, or the variant is already the preferred one).
 */
export function withLaunchVariant(
  def: HarnessDefinition,
  variant: LaunchVariant | undefined,
): HarnessDefinition {
  const fallback = def.registryFallback;
  if (variant !== 'registry' || def.launchVariant !== 'local' || !fallback) return def;
  return {
    ...def,
    source: def.source === 'local' ? 'registry' : def.source,
    launch: fallback.launch,
    install: fallback.install,
    launchError: fallback.launchError,
    launchVariant: 'registry',
    registryFallback: undefined,
  };
}

/**
 * True when launching `def` with `variant` still depends on local CLI detection (#150, #182): built-ins with a
 * local CLI that have no settings `command` override and did not explicitly ask for the registry variant.
 */
export function needsLocalCliDetection(def: HarnessDefinition, variant?: LaunchVariant): boolean {
  return def.launchVariant !== undefined && variant !== 'registry';
}

/**
 * True when `def` (already narrowed with `withLaunchVariant`) has no launch or install yet because it depends on
 * the ACP Registry (#182). Custom harnesses and settings `command` overrides return false.
 */
export function needsRegistryLoad(def: HarnessDefinition): boolean {
  return !def.launch && !def.install && (def.builtin === true || def.registry !== undefined);
}

export interface TemplateVars {
  userHome: string;
  workspaceFolder?: string | undefined;
  /** The session's working directory. */
  cwd?: string | undefined;
  env: Readonly<Record<string, string | undefined>>;
}

/** Expands `${env:NAME}`, `${userHome}`, `${workspaceFolder}` and `${cwd}`. Unknown variables are left as-is. */
export function expandTemplate(value: string, vars: TemplateVars): string {
  return value.replace(/\$\{([^}]+)\}/g, (match, name: string) => {
    if (name.startsWith('env:')) return vars.env[name.slice(4)] ?? '';
    if (name === 'userHome') return vars.userHome;
    if (name === 'workspaceFolder') return vars.workspaceFolder ?? match;
    if (name === 'cwd') return vars.cwd ?? match;
    return match;
  });
}

export function expandLaunch(spec: LaunchSpec, vars: TemplateVars): LaunchSpec {
  const env = spec.env
    ? Object.fromEntries(Object.entries(spec.env).map(([k, v]) => [k, expandTemplate(v, vars)]))
    : undefined;
  return {
    command: expandTemplate(spec.command, vars),
    args: spec.args.map((a) => expandTemplate(a, vars)),
    env,
    cwdPolicy: spec.cwdPolicy,
  };
}

/** One-line description of how a harness is launched, for QuickPicks and logs (env values never shown). */
export function describeLaunch(def: HarnessDefinition): string {
  if (def.launch) {
    const envKeys = def.launch.env ? Object.keys(def.launch.env) : [];
    const env = envKeys.length ? ` [env: ${envKeys.join(', ')}]` : '';
    return `${[def.launch.command, ...def.launch.args].join(' ')}${env}`;
  }
  if (def.install) return `binary ${def.install.cmd} (downloaded on first use)`;
  return def.launchError ?? 'not launchable';
}

/**
 * #212: what decides how a harness launches (command, arguments, env, binary, variant, registry version). A harness
 * probe runs again when it changes; presets and other settings that do not change the agent leave it alone.
 */
export function launchFingerprint(def: HarnessDefinition | undefined): string | undefined {
  if (!def) return undefined;
  return JSON.stringify([
    def.launch,
    def.install,
    def.launchError,
    def.launchVariant,
    def.registry?.version,
    def.protocolPreference,
  ]);
}
