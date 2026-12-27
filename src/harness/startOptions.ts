/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Session start options (#28): what a new session of a harness starts with — initial config options (mode, model,
 * …), agent-specific `_meta` for the setup requests, and startup commands such as `/remote-control`. Each harness
 * has defaults and named presets (settings `sunbeam.harnesses[].startOptions` / `.presets`, plus built-in
 * presets). Pure: no VS Code API.
 */

/** A prompt sent right after the session is set up, before the initial prompt. */
interface StartupCommand {
  text: string;
  /** Sent again after a reconnect (state that ends with the agent process, such as Remote Control). */
  rerunOnReconnect: boolean;
}

export interface InitialConfigOption {
  configId: string;
  value: string | boolean;
}

/** Start options as configured (defaults, or one preset). */
export interface StartOptionsSpec {
  /** In the order given: an option can decide what a later one may pick (model before effort). */
  configOptions: InitialConfigOption[];
  /** Merged into `_meta` of `session/new`, `session/load` and `session/resume`. */
  meta?: Record<string, unknown> | undefined;
  startupCommands: StartupCommand[];
  /**
   * #159, presets only: the preset's Custom list of MCP server names (user, workspace and managed servers); undefined:
   * Default (the default set as it is when the session starts).
   */
  mcpServers?: readonly string[] | undefined;
}

export interface StartPreset extends StartOptionsSpec {
  id: string;
  label: string;
  description?: string | undefined;
}

/** What a session starts with: the harness defaults merged with the chosen preset. */
export type StartOptions = StartOptionsSpec;

const EMPTY: StartOptions = { configOptions: [], startupCommands: [] };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** An `${env:NAME}` template, the form Sunbeam expands in MCP servers and harness launches. */
const ENV_TEMPLATE = /\$\{env:[^}]+\}/;

/** Every field path below `value` that holds a string with a template; the value itself is never returned. */
function templatePaths(value: unknown, path: string, out: string[]): void {
  if (typeof value === 'string') {
    if (ENV_TEMPLATE.test(value)) out.push(path);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) => {
      templatePaths(v, `${path}[${i}]`, out);
    });
    return;
  }
  if (isRecord(value))
    for (const [k, v] of Object.entries(value)) templatePaths(v, `${path}.${k}`, out);
}

/**
 * Warns about `${env:NAME}` in start options: those are not expanded (#158 decided so — an expanded secret would be
 * stored in the transcript or the session state), so the agent gets the placeholder text. Named per field, never
 * with the value, and the value is still passed through.
 */
function warnTemplates(
  where: string,
  fields: readonly (readonly [string, unknown])[],
  warn: (message: string) => void,
): void {
  for (const [label, value] of fields) {
    const paths: string[] = [];
    templatePaths(value, label, paths);
    for (const p of paths)
      warn(
        `${where}.${p}: \${env:…} is not expanded in start options or presets, so the agent gets the placeholder ` +
          'text; set the variable in the harness "env" setting instead, where the template is expanded.',
      );
  }
}

/**
 * Validates start options from the settings (untrusted input). Invalid parts are reported through `warn` and left
 * out; nothing throws. `warnKept` gets the warnings about valid parts that are kept (templates, which are not
 * expanded), for callers that refuse invalid input.
 */
export function parseStartOptions(
  raw: unknown,
  where: string,
  warn: (message: string) => void,
  warnKept: (message: string) => void = warn,
): StartOptionsSpec | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) {
    warn(`${where}: expected an object; ignored.`);
    return undefined;
  }
  const configOptions: InitialConfigOption[] = [];
  const config = raw['configOptions'];
  if (config !== undefined) {
    if (!isRecord(config))
      warn(`${where}.configOptions: expected an object of configId → value; ignored.`);
    else
      for (const [configId, value] of Object.entries(config)) {
        if (typeof value === 'string' || typeof value === 'boolean')
          configOptions.push({ configId, value });
        else warn(`${where}.configOptions.${configId}: expected a string or boolean; ignored.`);
      }
  }
  let meta: Record<string, unknown> | undefined;
  if (raw['meta'] !== undefined) {
    if (isRecord(raw['meta'])) meta = raw['meta'];
    else warn(`${where}.meta: expected an object; ignored.`);
  }
  const startupCommands: StartupCommand[] = [];
  /** By index in the settings, so a warning names the right entry even after an ignored one. */
  const commandTexts: (string | undefined)[] = [];
  const commands = raw['startupCommands'];
  if (commands !== undefined) {
    if (!Array.isArray(commands)) warn(`${where}.startupCommands: expected an array; ignored.`);
    else
      commands.forEach((c: unknown, i) => {
        const text = isRecord(c) ? c['text'] : c;
        if (typeof text !== 'string' || !text.trim()) {
          warn(
            `${where}.startupCommands[${i}]: expected a string or { text, rerunOnReconnect }; ignored.`,
          );
          return;
        }
        commandTexts[i] = text;
        startupCommands.push({
          text: text.trim(),
          rerunOnReconnect: isRecord(c) && c['rerunOnReconnect'] === true,
        });
      });
  }
  warnTemplates(
    where,
    [
      ['configOptions', Object.fromEntries(configOptions.map((o) => [o.configId, o.value]))],
      ['meta', meta],
      ['startupCommands', commandTexts],
    ],
    warnKept,
  );
  return { configOptions, ...(meta ? { meta } : {}), startupCommands };
}

/**
 * Validates presets from the settings; entries without an `id` are reported and left out. `warn` and `warnKept` as
 * in `parseStartOptions`.
 */
export function parseStartPresets(
  raw: unknown,
  where: string,
  warn: (message: string) => void,
  warnKept: (message: string) => void = warn,
): StartPreset[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    warn(`${where}: expected an array; ignored.`);
    return [];
  }
  const presets: StartPreset[] = [];
  raw.forEach((p: unknown, i) => {
    const at = `${where}[${i}]`;
    if (!isRecord(p) || typeof p['id'] !== 'string' || !p['id'].trim()) {
      warn(`${at}: a preset needs an "id"; ignored.`);
      return;
    }
    const spec = parseStartOptions(p, at, warn, warnKept) ?? EMPTY;
    const id = p['id'].trim();
    const mcpServers = parsePresetMcpServers(p['mcpServers'], `${at}.mcpServers`, warn);
    presets.push({
      ...spec,
      ...(mcpServers ? { mcpServers } : {}),
      id,
      label: typeof p['label'] === 'string' && p['label'].trim() ? p['label'].trim() : id,
      description: typeof p['description'] === 'string' ? p['description'] : undefined,
    });
  });
  return presets;
}

/**
 * #159: a preset's `mcpServers`: an array of server names is its Custom list; absent or `"default"` means Default.
 * Anything else is reported and means Default.
 */
function parsePresetMcpServers(
  raw: unknown,
  where: string,
  warn: (message: string) => void,
): string[] | undefined {
  if (raw === undefined || raw === 'default') return undefined;
  if (Array.isArray(raw) && raw.every((n) => typeof n === 'string'))
    return [...new Set(raw.map((n: string) => n.trim()).filter(Boolean))];
  warn(`${where}: expected "default" or an array of MCP server names; the default set is used.`);
  return undefined;
}

/** Presets by id: later lists replace earlier entries with the same id (settings over built-ins). */
export function mergePresets(...lists: readonly StartPreset[][]): StartPreset[] {
  const byId = new Map<string, StartPreset>();
  for (const list of lists) for (const p of list) byId.set(p.id, p);
  return [...byId.values()];
}

/** Deep merge of plain objects; `over` wins, arrays and other values are replaced. */
function mergeMeta(
  base: Record<string, unknown> | undefined,
  over: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!base) return over;
  if (!over) return base;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) {
    const b = out[k];
    out[k] = isRecord(b) && isRecord(v) ? mergeMeta(b, v) : v;
  }
  return out;
}

/**
 * #222: the id of the built-in Remote Control preset that the checkbox replaced, and the only harness that had it.
 * Sessions of that harness started with it (and no preset of that id now) still get Remote Control; other harnesses
 * never had it, so a preset of theirs with that id that is gone now decides nothing.
 */
const LEGACY_REMOTE_CONTROL_PRESET = 'remote-control';
const LEGACY_REMOTE_CONTROL_HARNESS = 'claude-agent';

/** #222: a session of `harnessId` with preset `presetId` (now missing) started with the former built-in preset. */
function legacyRemoteControl(
  harnessId: string | undefined,
  presetId: string | undefined,
  preset: StartPreset | undefined,
): boolean {
  return (
    !preset &&
    harnessId === LEGACY_REMOTE_CONTROL_HARNESS &&
    presetId === LEGACY_REMOTE_CONTROL_PRESET
  );
}

/**
 * #222: the record's Remote Control choice. Records come from storage (untrusted): anything but a boolean is no
 * choice.
 */
export function storedRemoteControl(record: { startRemoteControl?: unknown }): boolean | undefined {
  return typeof record.startRemoteControl === 'boolean' ? record.startRemoteControl : undefined;
}

/**
 * #222: the Remote Control checkbox of a session's record: as chosen, or on for a session started with the former
 * built-in preset when no preset of that id exists now (as `resolveStartOptions` decides); undefined: as the preset
 * has it.
 */
export function recordRemoteControl(
  record: { harnessId: string; startPresetId?: string | undefined; startRemoteControl?: unknown },
  presets: readonly StartPreset[] = [],
): boolean | undefined {
  const preset = presets.find((p) => p.id === record.startPresetId);
  return (
    storedRemoteControl(record) ??
    (legacyRemoteControl(record.harnessId, record.startPresetId, preset) ? true : undefined)
  );
}

/** #222: `text` is the Remote Control command, with or without an argument (`/remote-control my-name`). */
function isRemoteControlCommand(text: string, command: string): boolean {
  return text === command || text.startsWith(`${command} `);
}

/** #222: the start options run the Remote Control command. */
export function hasRemoteControl(options: StartOptionsSpec, command: string): boolean {
  return options.startupCommands.some((c) => isRemoteControlCommand(c.text, command));
}

/**
 * #222: the start options with Remote Control on or off. On: the command is added at the end (sent again after every
 * reconnect) unless one is there already, which then stays as it is (place, argument, `rerunOnReconnect`). Off:
 * every form of it is removed.
 */
export function withRemoteControl(
  options: StartOptions,
  command: string,
  on: boolean,
): StartOptions {
  const present = hasRemoteControl(options, command);
  if (on === present) return options;
  return {
    ...options,
    startupCommands: on
      ? [...options.startupCommands, { text: command, rerunOnReconnect: true }]
      : options.startupCommands.filter((c) => !isRemoteControlCommand(c.text, command)),
  };
}

/**
 * The start options of a session: harness defaults, then the preset (its config options win per `configId`, its
 * `_meta` is merged over the defaults', its commands run after the defaults'). An unknown preset id means the
 * defaults only. `remoteControl` (#222, the New Session checkbox) turns the harness's Remote Control command on or
 * off; undefined leaves the defaults' and preset's commands as they are.
 */
export function resolveStartOptions(
  harness: {
    /** For the former built-in preset (Claude Agent only). */
    id?: string | undefined;
    startDefaults?: StartOptionsSpec | undefined;
    startPresets?: readonly StartPreset[] | undefined;
    remoteControlCommand?: string | undefined;
  },
  presetId: string | undefined,
  remoteControl?: boolean,
): StartOptions {
  const preset = presetId ? harness.startPresets?.find((p) => p.id === presetId) : undefined;
  const command = harness.remoteControlCommand;
  const merged = mergeStart(harness.startDefaults ?? EMPTY, preset);
  if (!command) return merged;
  // A Claude Agent session started with the former built-in preset keeps Remote Control.
  const on =
    remoteControl ?? (legacyRemoteControl(harness.id, presetId, preset) ? true : undefined);
  return on === undefined ? merged : withRemoteControl(merged, command, on);
}

function mergeStart(defaults: StartOptionsSpec, preset: StartPreset | undefined): StartOptions {
  if (!preset) return defaults;
  const config = new Map(defaults.configOptions.map((o) => [o.configId, o.value]));
  // An overridden option keeps its place; new ones follow (order matters: model before effort).
  for (const o of preset.configOptions) config.set(o.configId, o.value);
  const meta = mergeMeta(defaults.meta, preset.meta);
  return {
    configOptions: [...config].map(([configId, value]) => ({ configId, value })),
    ...(meta ? { meta } : {}),
    startupCommands: [...defaults.startupCommands, ...preset.startupCommands],
    ...(preset.mcpServers ? { mcpServers: preset.mcpServers } : {}),
  };
}

/**
 * #212: the start options with the settings chosen in New Session. `chosen` is the complete list of config options
 * to start with (the form already merged the defaults and preset into it, and dropped what the chosen model does not
 * offer), so it replaces theirs; `_meta` and startup commands stay. Undefined: the defaults and preset as they are.
 */
export function withChosenOptions(
  options: StartOptions,
  chosen: readonly InitialConfigOption[] | undefined,
): StartOptions {
  if (chosen === undefined) return options;
  return { ...options, configOptions: [...chosen] };
}
