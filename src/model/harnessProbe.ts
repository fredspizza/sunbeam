/**
 * Harness probes (#212): a short-lived session on every enabled harness, started when Sunbeam starts and when a
 * harness changes, only to learn what the harness offers (config options per model, legacy modes, agent name and
 * version) for the New Session form. A probe session never enters the `SessionStore`: no Sessions panel row, no
 * chat, no attention signals, no record. It is closed as soon as the data is gathered and the agent process ends.
 *
 * Results are cached (globalState), so the form has data right after a reload; the cached result is used until a
 * new probe succeeds. Failures are only logged. VS Code-free (unit-tested in plain Node).
 */
import { type AcpConnection } from '../acp/AcpConnection';
import { type AgentInfo, type SessionUpdateEvent } from '../acp/types';
import { Emitter } from '../util/emitter';
import { Limiter } from '../util/limiter';
import { errorMessage, type Logger } from '../util/logger';
import { createAdapter } from './adapters/adapters';
import { normalizeConfigOptions } from './adapters/common';
import { type InternalEvent } from './events';
import { type KeyValueStore } from './persistence';
import { type ConfigOption, type ModesState } from './types';
import { toText } from '../util/text';

/** globalState key of the cached probe results, by harness id. */
export const PROBE_CACHE_KEY = 'sunbeam.harnessProbes';

const DEFAULT_TIMEOUT_MS = 120_000;
/** Probes running at once (each starts an agent process). */
const DEFAULT_CONCURRENCY = 3;
/** How long to wait for `config_option_update` notifications after switching the model. */
const SETTLE_MS = 150;
/** How long closing the probe session may take before the process is ended anyway. */
const CLOSE_TIMEOUT_MS = 2000;

/** What a probe learned about a harness. */
export interface HarnessProbeResult {
  harnessId: string;
  /** ISO time the probe finished. */
  probedAt: string;
  protocolVersion: 1 | 2;
  agentInfo?: AgentInfo | undefined;
  /** Config options as `session/new` returned them (the agent's default model). */
  options: ConfigOption[];
  /** Legacy modes (`session/set_mode`), when the agent has them. */
  modes?: ModesState | undefined;
  /** Config options after switching to each model, by model value (the agent's model option only). */
  byModel?: Record<string, ConfigOption[]> | undefined;
}

export interface HarnessProbeState {
  /** The last successful probe (possibly from an earlier window). */
  result?: HarnessProbeResult | undefined;
  /** A probe is running now. */
  running: boolean;
  /** Why the latest probe failed, when it failed after `result` was taken. */
  error?: string | undefined;
}

/** The part of `ConnectionManager` a probe needs. */
interface ProbeConnector {
  connect(
    harnessId: string,
    sessionCwd: string,
    forSession?: string,
    variant?: undefined,
    options?: {
      skipReadyWait?: boolean;
      probe?: boolean;
      /** Ends the start, and the agent process even while it initializes. */
      signal?: AbortSignal;
      /** The fingerprint of the definition the launch uses (`launchFingerprint`). */
      onLaunch?: (fingerprint: string | undefined) => void;
    },
  ): Promise<AcpConnection>;
}

export interface HarnessProbesOptions {
  connections: ProbeConnector;
  cache: KeyValueStore;
  logger: Logger;
  /** The folder probe sessions start in: the first workspace folder, else the home folder. */
  cwd: () => string;
  /** What the harness's launch looks like now; a probe runs again when it changed since the last one. */
  fingerprint: (harnessId: string) => string | undefined;
  now?: (() => Date) | undefined;
  timeoutMs?: number | undefined;
  concurrency?: number | undefined;
  /**
   * #213: runs after the probe session is closed and its agent ended, to remove what the agent keeps of it
   * (agents without `session/delete`). Failures are logged.
   */
  afterClose?: ((harnessId: string, sessionId: string) => Promise<void>) | undefined;
}

/** The model option a probe switches through: the first `select` option of category `model`. */
export function modelOption(options: readonly ConfigOption[]): ConfigOption | undefined {
  return options.find((o) => o.category === 'model' && o.type === 'select');
}

/** The options a harness offers with `model` chosen (the probe's default options when unknown). */
export function optionsForModel(
  result: HarnessProbeResult,
  model: string | undefined,
): ConfigOption[] {
  const byModel = result.byModel;
  // Model values come from the agent: only own properties count (`constructor`, `__proto__` …).
  return model !== undefined && byModel && Object.hasOwn(byModel, model)
    ? (byModel[model] ?? result.options)
    : result.options;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * #213: the options after switching to a model, with the values the switch did not change taken from the agent's
 * defaults. Switching earlier models can change other options on the probe session (Claude Agent drops the mode
 * from `auto` to `default` for a model without `auto`), and that must not carry over to the models probed after
 * it. A value the switch itself changed is the model's own and stays; a default the model does not offer is not
 * used.
 */
export function withDefaultValues(
  after: readonly ConfigOption[],
  before: readonly ConfigOption[],
  defaults: readonly ConfigOption[],
): ConfigOption[] {
  const same = (a: unknown, b: unknown) => toText(a) === toText(b);
  return after.map((o) => {
    if (o.category === 'model') return o;
    const prior = before.find((b) => b.id === o.id);
    const original = defaults.find((d) => d.id === o.id);
    if (!prior || !original || !same(prior.currentValue, o.currentValue)) return o;
    if (same(original.currentValue, o.currentValue)) return o;
    const offered =
      o.type !== 'select' || o.choices.some((c) => same(c.value, original.currentValue));
    return offered ? { ...o, currentValue: original.currentValue } : o;
  });
}

const isString = (v: unknown): v is string => typeof v === 'string';
const optionalString = (v: unknown) => v === undefined || typeof v === 'string';

/** A cached config option in the shape `normalizeConfigOptions` produces. */
function isOption(o: unknown): boolean {
  return (
    isRecord(o) &&
    isString(o['id']) &&
    isString(o['name']) &&
    isString(o['category']) &&
    isString(o['type']) &&
    typeof o['grouped'] === 'boolean' &&
    optionalString(o['description']) &&
    Array.isArray(o['choices']) &&
    o['choices'].every(
      (c) =>
        isRecord(c) &&
        isString(c['value']) &&
        isString(c['name']) &&
        optionalString(c['description']) &&
        optionalString(c['groupName']),
    )
  );
}

const isOptions = (v: unknown) => Array.isArray(v) && v.every(isOption);

/** A cached probe result, checked in depth: the form renders it without further checks. */
function isResult(id: string, r: unknown): r is HarnessProbeResult {
  if (!isRecord(r)) return false;
  const { byModel, modes, agentInfo } = r;
  return (
    r['harnessId'] === id &&
    isString(r['probedAt']) &&
    (r['protocolVersion'] === 1 || r['protocolVersion'] === 2) &&
    isOptions(r['options']) &&
    (byModel === undefined || (isRecord(byModel) && Object.values(byModel).every(isOptions))) &&
    (modes === undefined ||
      (isRecord(modes) &&
        isString(modes['current']) &&
        Array.isArray(modes['available']) &&
        modes['available'].every(
          (m) =>
            isRecord(m) &&
            isString(m['id']) &&
            isString(m['name']) &&
            optionalString(m['description']),
        ))) &&
    (agentInfo === undefined ||
      (isRecord(agentInfo) &&
        isString(agentInfo['name']) &&
        optionalString(agentInfo['title']) &&
        optionalString(agentInfo['version'])))
  );
}

/** Cached results come from storage: keep only well-formed entries. */
function readCache(raw: unknown): Map<string, HarnessProbeResult> {
  const out = new Map<string, HarnessProbeResult>();
  if (!isRecord(raw)) return out;
  for (const [id, r] of Object.entries(raw)) if (isResult(id, r)) out.set(id, r);
  return out;
}

class TimeoutError extends Error {}

/** A running probe of a harness. */
interface RunningProbe {
  /** Asked for again while it ran (Retry): run once more when it ends. */
  again: boolean;
  done: Promise<void>;
  /** Ends the current attempt (timeout, the harness was disabled or removed, dispose). */
  controller?: AbortController | undefined;
}

/** Runs and caches harness probes. */
export class HarnessProbes {
  private readonly results: Map<string, HarnessProbeResult>;
  private readonly errors = new Map<string, string>();
  private readonly running = new Map<string, RunningProbe>();
  /** The launch fingerprint each harness was last probed with (as the launch used it). */
  private readonly probedWith = new Map<string, string | undefined>();
  /** The harnesses that may be probed (the last `sync`); undefined until the first one: any harness. */
  private enabled: Set<string> | undefined;
  private readonly limiter: Limiter;
  private readonly emitter = new Emitter<string>();
  /** Fires with the harness id when its probe state changed. */
  readonly onDidChange = this.emitter.event;
  private disposed = false;

  /** A method, not a field read: the flag changes while a probe awaits (no narrowing). */
  private isStopped(): boolean {
    return this.disposed;
  }

  /** Whether `harnessId` may be probed now (enabled at the last `sync`, service not disposed). */
  private allowed(harnessId: string): boolean {
    return !this.isStopped() && (this.enabled === undefined || this.enabled.has(harnessId));
  }

  constructor(private readonly options: HarnessProbesOptions) {
    this.results = readCache(options.cache.get(PROBE_CACHE_KEY));
    const max = options.concurrency ?? DEFAULT_CONCURRENCY;
    this.limiter = new Limiter(() => max);
  }

  get(harnessId: string): HarnessProbeState {
    return {
      result: this.results.get(harnessId),
      running: this.running.has(harnessId),
      error: this.errors.get(harnessId),
    };
  }

  /**
   * `harnessIds` are the enabled harnesses. Probes those whose launch changed since their last probe (all of them
   * the first time). Everything about the others is forgotten (cached result, error, fingerprint) and their running
   * or queued probes end without launching or recording anything.
   */
  sync(harnessIds: readonly string[]): Promise<void> {
    const wanted = new Set(harnessIds);
    this.enabled = wanted;
    let dropped = false;
    const tracked = new Set([
      ...this.results.keys(),
      ...this.errors.keys(),
      ...this.probedWith.keys(),
      ...this.running.keys(),
    ]);
    for (const id of tracked) {
      if (wanted.has(id)) continue;
      if (this.results.delete(id)) dropped = true;
      this.errors.delete(id);
      this.probedWith.delete(id);
      this.running.get(id)?.controller?.abort();
    }
    if (dropped) void this.persist();
    return Promise.all(
      harnessIds
        // A running probe checks the fingerprint again when it ends (asking again here would probe twice).
        .filter(
          (id) =>
            !this.running.has(id) &&
            (!this.probedWith.has(id) || this.probedWith.get(id) !== this.options.fingerprint(id)),
        )
        .map((id) => this.probe(id)),
    ).then(() => undefined);
  }

  /**
   * Probes the harness now (Retry); a probe already running runs once more when it ends. A harness that is not
   * enabled is not probed.
   */
  probe(harnessId: string): Promise<void> {
    if (!this.allowed(harnessId)) return Promise.resolve();
    const current = this.running.get(harnessId);
    if (current) {
      current.again = true;
      return current.done;
    }
    const entry: RunningProbe = { again: false, done: Promise.resolve() };
    this.running.set(harnessId, entry);
    entry.done = this.run(harnessId, entry);
    this.emitter.fire(harnessId);
    return entry.done;
  }

  private async run(harnessId: string, entry: RunningProbe): Promise<void> {
    const { logger } = this.options;
    let used: string | undefined;
    // Set by `probe()` while this one awaits (a function call, so it is not narrowed to the reset value).
    const askedAgain = () => entry.again;
    try {
      for (;;) {
        entry.again = false;
        await this.limiter.run(async () => {
          // Queued behind other probes: the harness may have been disabled meanwhile.
          if (!this.allowed(harnessId)) return;
          const controller = new AbortController();
          entry.controller = controller;
          // Replaced by the fingerprint of the definition the launch actually used (`onLaunch`).
          used = this.options.fingerprint(harnessId);
          try {
            const result = await this.withTimeout(harnessId, controller, (signal) =>
              this.gather(harnessId, signal, (fp) => (used = fp)),
            );
            if (!this.allowed(harnessId) || controller.signal.aborted) return;
            this.results.set(harnessId, result);
            this.errors.delete(harnessId);
            logger.info(
              `Probed ${harnessId}: ${result.options.length} setting(s)` +
                (result.byModel ? `, ${Object.keys(result.byModel).length} model(s)` : ''),
            );
            await this.persist();
          } catch (err) {
            if (!this.allowed(harnessId)) return;
            this.errors.set(harnessId, errorMessage(err));
            logger.info(`Probing ${harnessId} failed: ${errorMessage(err)}`);
          } finally {
            entry.controller = undefined;
          }
          if (this.allowed(harnessId)) this.probedWith.set(harnessId, used);
        });
        // A launch change while the probe ran (also during the launch itself): probe again with the new launch.
        if (
          !this.allowed(harnessId) ||
          !(askedAgain() || this.options.fingerprint(harnessId) !== used)
        )
          break;
      }
    } finally {
      this.running.delete(harnessId);
      if (!this.disposed) this.emitter.fire(harnessId);
    }
  }

  /**
   * Runs `task` with the probe timeout. On timeout (or another abort of `controller`) the task's `signal` aborts:
   * `connect` ends the agent process even while it initializes, and the task stops before its next request.
   */
  private async withTimeout<T>(
    harnessId: string,
    controller: AbortController,
    task: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const ms = this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const { signal } = controller;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, ms);
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => {
        reject(
          timedOut
            ? new TimeoutError(`no answer within ${Math.round(ms / 1000)} s`)
            : new Error('probe stopped'),
        );
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
    aborted.catch(() => undefined);
    const work = task(signal);
    // After an abort the task still settles (its agent is gone); nobody waits for it.
    work.catch(() => undefined);
    try {
      return await Promise.race([work, aborted]);
    } catch (err) {
      if (err instanceof TimeoutError) this.options.logger.info(`Probing ${harnessId} timed out`);
      throw err;
    } finally {
      clearTimeout(timer);
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  }

  /** Starts the agent, opens the probe session, switches through the models, then closes it. */
  private async gather(
    harnessId: string,
    signal: AbortSignal,
    usedFingerprint: (fp: string | undefined) => void,
  ): Promise<HarnessProbeResult> {
    const { connections, logger } = this.options;
    const cwd = this.options.cwd();
    const connection = await connections.connect(harnessId, cwd, undefined, undefined, {
      probe: true,
      signal,
      onLaunch: usedFingerprint,
    });
    // An abort from now on ends the agent at once (pending requests fail with it).
    const end = () => {
      connection.dispose();
    };
    signal.addEventListener('abort', end, { once: true });
    /** Every step checks first: a timed-out or stopped probe sends nothing more. */
    const step = () => {
      if (signal.aborted || this.isStopped()) throw new Error('probe stopped');
    };
    try {
      step();
    } catch (err) {
      signal.removeEventListener('abort', end);
      connection.dispose();
      throw err;
    }
    const adapter = createAdapter(connection.protocolVersion, logger);
    let options: ConfigOption[] = [];
    /** Whether the agent sent options since the last model switch (reset before each switch). */
    let received: boolean;
    let modes: ModesState | undefined;
    const apply = (events: InternalEvent[]) => {
      for (const e of events) {
        if (e.type === 'ConfigOptionsReplaced') {
          options = e.options;
          received = true;
        } else if (e.type === 'ModesReplaced') modes = e.modes;
        else if (e.type === 'ModeChanged' && modes) modes = { ...modes, current: e.modeId };
      }
    };
    let sessionId: string | undefined;
    const early: SessionUpdateEvent[] = [];
    const updates = connection.onSessionUpdate((e) => {
      if (sessionId === undefined) early.push(e);
      else if (e.sessionId === sessionId) apply(adapter.adapt(e.update));
    });
    try {
      const setup = await connection.newSession({ cwd, additionalDirectories: [] });
      sessionId = setup.sessionId;
      apply(adapter.adaptSetup(setup));
      for (const e of early) if (e.sessionId === sessionId) apply(adapter.adapt(e.update));
      step();
      await connection.settle(SETTLE_MS);
      const defaults = options;
      const model = modelOption(defaults);
      // A Map: model values come from the agent (`constructor`, `__proto__` must not hit Object's own keys).
      const perModel = new Map<string, ConfigOption[]>();
      if (model) {
        perModel.set(toText(model.currentValue), defaults);
        for (const choice of model.choices) {
          if (perModel.has(choice.value)) continue;
          step();
          received = false;
          const before = options;
          try {
            const answer = await connection.setConfigOption(sessionId, model.id, choice.value);
            // The answer is the full option list; agents that answer nothing send `config_option_update`.
            if (answer) {
              options = normalizeConfigOptions(answer, logger);
              received = true;
            }
            await connection.settle(SETTLE_MS);
          } catch (err) {
            step();
            logger.info(
              `Probing ${harnessId}: model "${choice.value}" refused: ${errorMessage(err)}`,
            );
            continue;
          }
          // Only options the agent sent for this model: never the previous model's.
          const now = received ? modelOption(options) : undefined;
          if (now && toText(now.currentValue) === choice.value)
            perModel.set(choice.value, withDefaultValues(options, before, defaults));
          else
            logger.info(
              `Probing ${harnessId}: no settings reported for model "${choice.value}"; its defaults are used`,
            );
        }
      }
      step();
      const byModel = model ? Object.fromEntries(perModel) : undefined;
      return {
        harnessId,
        probedAt: (this.options.now?.() ?? new Date()).toISOString(),
        protocolVersion: connection.protocolVersion,
        ...(connection.agentInfo ? { agentInfo: connection.agentInfo } : {}),
        options: defaults,
        ...(modes ? { modes } : {}),
        ...(byModel ? { byModel } : {}),
      };
    } finally {
      updates.dispose();
      signal.removeEventListener('abort', end);
      await endProbe(connection, sessionId);
      if (sessionId !== undefined && this.options.afterClose) {
        try {
          await this.options.afterClose(harnessId, sessionId);
        } catch (err) {
          logger.info(`Probing ${harnessId}: cleaning up failed: ${errorMessage(err)}`);
        }
      }
    }
  }

  private async persist(): Promise<void> {
    try {
      await this.options.cache.update(PROBE_CACHE_KEY, Object.fromEntries(this.results));
    } catch (err) {
      this.options.logger.warn(`Saving harness probe results failed: ${errorMessage(err)}`);
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const entry of this.running.values()) entry.controller?.abort();
    this.emitter.dispose();
  }
}

/** Closes the probe session (`session/close`, else `session/delete`), then ends the agent process. */
async function endProbe(connection: AcpConnection, sessionId: string | undefined): Promise<void> {
  try {
    if (sessionId !== undefined && connection.isConnected) {
      const end = connection.capabilities.closeSession
        ? connection.closeSession(sessionId)
        : connection.capabilities.deleteSession
          ? connection.deleteSession(sessionId)
          : undefined;
      if (end) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          end,
          new Promise((resolve) => {
            timer = setTimeout(resolve, CLOSE_TIMEOUT_MS);
          }),
        ]).finally(() => {
          clearTimeout(timer);
        });
      }
    }
  } catch {
    // The process ends below either way.
  } finally {
    connection.dispose();
  }
}
