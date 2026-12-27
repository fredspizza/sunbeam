/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import os from 'node:os';
import * as vscode from 'vscode';
import { errorMessage, type Logger } from '../util/logger';
import { ensureBinaryInstalled } from './binaryInstaller';
import { BUILTIN_HARNESSES } from './builtins';
import { detectLocalCommands } from './localCli';
import { RegistryCache, RegistryLoadGate, type RegistryResult } from './registryCache';
import {
  buildHarnessDefinitions,
  describeLaunch,
  expandLaunch,
  needsLocalCliDetection,
  needsRegistryLoad,
  platformKey,
  withLaunchVariant,
} from './resolve';
import { type HarnessDefinition, type LaunchSpec, type LaunchVariant } from './types';

const DEFAULT_REGISTRY_URL = 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json';
/** Upper bound when waiting for a cold (uncached) registry fetch before launching a harness (#182). */
const REGISTRY_WAIT_TIMEOUT_MS = 5_000;

const CONFIGURE_COMMAND_ACTION = 'Configure command…';

/** Thrown when a harness cannot be launched; callers show it with a "Configure command…" action. */
class HarnessLaunchError extends Error {
  constructor(
    readonly harnessId: string,
    message: string,
  ) {
    super(message);
    this.name = 'HarnessLaunchError';
  }
}

/** Built-in harnesses from the ACP Registry merged with the `sunbeam.harnesses` setting. */
export class HarnessRegistry implements vscode.Disposable {
  private readonly cache: RegistryCache;
  private registry?: RegistryResult | undefined;
  /** The `sunbeam.registryUrl` that `this.registry` was loaded for (#182). */
  private registryUrl?: string | undefined;
  private testRegistry: RegistryResult | undefined;
  private definitions: HarnessDefinition[] = [];
  /** Monotonic counter so an older slow refresh never overwrites a newer one. */
  private refreshSeq = 0;
  /** Coordinates callers waiting for the first usable registry load (matching cache or finished fetch). */
  private readonly loadGate = new RegistryLoadGate();
  private waitTimeoutMs = REGISTRY_WAIT_TIMEOUT_MS;
  /**
   * Harness ID → detected local CLI path (#150); re-detected on every registry refresh and when the workspace
   * becomes trusted. Empty in Restricted Mode: detection runs the CLI.
   */
  private localCommands: Record<string, string> = {};
  /** Only the newest detection's result is kept (a refresh may overlap a trust grant). */
  private detectionSeq = 0;
  private localDetection?: Promise<void> | undefined;
  /** Trust state `localDetection` started with, so a trust grant re-runs if an untrusted probe was finishing. */
  private localDetectionTrusted?: boolean | undefined;
  private localDetectedForTrust?: boolean | undefined;
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.emitter.event;
  private readonly disposables: { dispose(): void }[] = [this.emitter];

  constructor(
    readonly storageDir: string,
    private readonly logger: Logger,
  ) {
    this.cache = new RegistryCache(storageDir);
    this.rebuild();
    this.disposables.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('sunbeam.harnesses')) this.rebuild();
        if (e.affectsConfiguration('sunbeam.registryUrl')) void this.refresh(true);
      }),
      vscode.workspace.onDidGrantWorkspaceTrust(() => {
        if (this.localDetectionTrusted !== true && this.localDetectedForTrust !== true)
          void this.runLocalDetection();
      }),
    );
  }

  /**
   * Loads the registry (hydrating immediately from a matching on-disk cache while refreshing if stale, #182)
   * and detects local CLIs independently. Never throws.
   */
  async refresh(force = false): Promise<RegistryResult> {
    if (this.testRegistry) {
      this.registry = this.testRegistry;
      this.loadGate.clear();
      this.rebuild();
      return this.testRegistry;
    }
    const url = vscode.workspace
      .getConfiguration('sunbeam')
      .get<string>('registryUrl', DEFAULT_REGISTRY_URL);
    const seq = ++this.refreshSeq;

    // A changed registry URL must not keep serving a document loaded from the previous URL (#182).
    if (this.registryUrl !== undefined && this.registryUrl !== url) {
      this.registry = undefined;
      this.registryUrl = undefined;
      this.rebuild();
    }

    // Detect local CLIs independently so a slow registry fetch never delays local CLI resolution.
    const localPromise = this.runLocalDetection();

    const finishLoad = !this.registry?.doc ? this.loadGate.begin() : undefined;

    const fetchPromise = (async (): Promise<RegistryResult> => {
      try {
        // Hydrate from a matching on-disk cache at once (even when stale) so startup doesn't wait on network.
        if (!this.registry?.doc) {
          const cached = await this.cache.readCached(url);
          const pinnedAfterCache = this.pinnedRegistry();
          if (pinnedAfterCache) return pinnedAfterCache;
          if (seq !== this.refreshSeq) return this.registry ?? { fromCache: false };
          if (cached) {
            this.registry = cached;
            this.registryUrl = url;
            this.rebuild();
            finishLoad?.();
          }
        }

        const result = await this.cache.get(url, { force });
        // A test registry set while this fetch ran wins.
        const pinned = this.pinnedRegistry();
        if (pinned) return pinned;
        if (seq !== this.refreshSeq) return result;
        if (result.error)
          this.logger.warn(result.error + (result.doc ? ' (using cached copy)' : ''));
        else
          this.logger.info(
            `ACP Registry loaded${result.fromCache ? ' from cache' : ''} (${result.doc?.agents.length} agents)`,
          );
        if (result.doc?.skipped)
          this.logger.warn(
            `ACP Registry: ${result.doc.skipped} record(s) without a string id or name were left out`,
          );
        const unchanged =
          this.registryUrl === url &&
          this.registry?.doc === result.doc &&
          this.registry?.error === result.error &&
          this.registry?.fetchedAt === result.fetchedAt;
        this.registry = result;
        this.registryUrl = url;
        if (!unchanged) this.rebuild();
        return result;
      } finally {
        finishLoad?.();
      }
    })();

    const [result] = await Promise.all([fetchPromise, localPromise]);
    return result;
  }

  /**
   * Detects local CLIs (#150) and rebuilds as soon as the probe finishes, without waiting for any network fetch.
   * The capability probe runs an executable found on PATH, so it is skipped in Restricted Mode like any agent
   * launch; the trust grant runs it again. Never throws.
   */
  private runLocalDetection(): Promise<void> {
    const seq = ++this.detectionSeq;
    const trusted = vscode.workspace.isTrusted;
    const work = (async (): Promise<void> => {
      const found = trusted
        ? await detectLocalCommands(BUILTIN_HARNESSES, {
            pathEnv: process.env['PATH'],
            userHome: os.homedir(),
            platform: process.platform,
          })
        : {};
      if (seq !== this.detectionSeq) return;
      const changed =
        Object.keys(found).length !== Object.keys(this.localCommands).length ||
        Object.entries(found).some(([k, v]) => this.localCommands[k] !== v);
      this.localCommands = found;
      this.localDetectedForTrust = trusted;
      for (const [id, command] of Object.entries(found))
        this.logger.info(`Using the local CLI for ${id}: ${command}`);
      if (changed) this.rebuild();
    })();
    const tracked = work.finally(() => {
      if (this.localDetection === tracked) {
        this.localDetection = undefined;
        this.localDetectionTrusted = undefined;
      }
    });
    this.localDetection = tracked;
    this.localDetectionTrusted = trusted;
    return tracked;
  }

  /**
   * Waits for initial local CLI detection and/or the first ACP Registry load (matching cache or bounded fetch)
   * when `harnessId` (with `variant`) still needs them to resolve its launch (#182). Harnesses that already have
   * a launch/install or do not depend on the registry return immediately. Never throws.
   */
  async ensureReady(harnessId: string, variant?: LaunchVariant): Promise<void> {
    const current = this.get(harnessId);
    if (!current) return;

    const trusted = vscode.workspace.isTrusted;
    if (needsLocalCliDetection(current, variant) && this.localDetectedForTrust !== trusted) {
      if (this.localDetectionTrusted !== trusted) void this.runLocalDetection();
      while (this.localDetection && this.localDetectedForTrust !== trusted)
        await this.localDetection;
    }

    const needsRegistry = (): boolean => {
      const def = this.get(harnessId);
      return def !== undefined && needsRegistryLoad(withLaunchVariant(def, variant));
    };
    if (!needsRegistry()) return;
    await this.loadGate.wait(this.waitTimeoutMs, needsRegistry);
  }

  /**
   * Tests: uses `doc` as the loaded registry from now on (no network; `refresh` keeps it). Undefined goes back to
   * the real registry.
   */
  useRegistryForTests(doc: RegistryResult['doc'] | undefined): void {
    this.testRegistry = doc && { doc, fetchedAt: Date.now(), fromCache: false };
    if (this.testRegistry) {
      this.registry = this.testRegistry;
      this.loadGate.clear();
      this.rebuild();
    } else {
      this.registry = undefined;
      this.registryUrl = undefined;
      this.rebuild();
      void this.refresh(true);
    }
  }

  /**
   * Tests (#182): resets the registry to its cold-start state (in-memory and any `useRegistryForTests` pin
   * cleared, on-disk cache kept) and starts a fresh `refresh()` without awaiting it, mirroring `activate()`.
   */
  resetForTests(): Promise<RegistryResult> {
    this.testRegistry = undefined;
    this.registry = undefined;
    this.registryUrl = undefined;
    this.localCommands = {};
    this.localDetectedForTrust = undefined;
    this.cache.clearMemory();
    this.rebuild();
    return this.refresh();
  }

  /** Tests (#182): overrides the cold-start wait bound (undefined restores the default 5 s). */
  setWaitTimeoutForTests(ms: number | undefined): void {
    this.waitTimeoutMs = ms ?? REGISTRY_WAIT_TIMEOUT_MS;
  }

  /** Read through a call: `refresh` checks it again after awaiting the fetch. */
  private pinnedRegistry(): RegistryResult | undefined {
    return this.testRegistry;
  }

  get registryStatus(): RegistryResult | undefined {
    return this.registry;
  }

  private rebuild(): void {
    const settings = vscode.workspace.getConfiguration('sunbeam').get<unknown[]>('harnesses', []);
    this.definitions = buildHarnessDefinitions(
      this.registry?.doc,
      Array.isArray(settings) ? settings : [],
      platformKey(process.platform, process.arch),
      (message) => {
        this.logger.warn(`Invalid setting: ${message}`);
      },
      this.localCommands,
    );
    this.emitter.fire();
  }

  /**
   * The harnesses `settings` would give (#160 review: Manage Harnesses edits the user list, which a workspace list
   * may replace): same registry, platform and local CLIs, no warnings logged.
   */
  definitionsFor(settings: readonly unknown[]): HarnessDefinition[] {
    return buildHarnessDefinitions(
      this.registry?.doc,
      settings,
      platformKey(process.platform, process.arch),
      () => undefined,
      this.localCommands,
    );
  }

  getAll(): readonly HarnessDefinition[] {
    return this.definitions;
  }

  /** The harnesses new sessions may use: all but those disabled in the settings (#160). */
  getEnabled(): readonly HarnessDefinition[] {
    return this.definitions.filter((d) => !d.disabled);
  }

  /** Why `id` may not start a new session (#160), else undefined. Unknown ids are left to the launch. */
  startBlocked(id: string): string | undefined {
    const def = this.get(id);
    return def?.disabled
      ? `${def.displayName} is disabled. Turn it on in Manage Harnesses to start new sessions with it.`
      : undefined;
  }

  get(id: string): HarnessDefinition | undefined {
    return this.definitions.find((d) => d.id === id);
  }

  describe(def: HarnessDefinition): string {
    return describeLaunch(def);
  }

  /**
   * Returns a concrete, template-expanded launch spec, installing a registry binary first if needed.
   * @throws HarnessLaunchError when the harness cannot be launched.
   */
  async prepareLaunch(def: HarnessDefinition, sessionCwd: string | undefined): Promise<LaunchSpec> {
    let spec = def.launch;
    const install = def.install;
    if (!spec && install) {
      try {
        spec = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: `Installing ${def.displayName}…`,
          },
          () =>
            ensureBinaryInstalled(
              this.storageDir,
              def.registry?.agentId ?? def.id,
              def.registry?.version,
              install,
            ),
        );
      } catch (err) {
        throw new HarnessLaunchError(
          def.id,
          `Could not install ${def.displayName}: ${errorMessage(err)}`,
        );
      }
    }
    if (!spec) {
      throw new HarnessLaunchError(
        def.id,
        def.launchError ?? `${def.displayName} has no launch command.`,
      );
    }
    return expandLaunch(spec, {
      userHome: os.homedir(),
      workspaceFolder: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
      cwd: sessionCwd,
      env: process.env,
    });
  }

  dispose(): void {
    this.loadGate.clear();
    for (const d of this.disposables) d.dispose();
  }
}

/** Shows a launch error with a "Configure command…" action that opens the harness setting. */
export async function showLaunchError(err: unknown): Promise<void> {
  const message = errorMessage(err);
  const choice = await vscode.window.showErrorMessage(message, CONFIGURE_COMMAND_ACTION);
  if (choice === CONFIGURE_COMMAND_ACTION) {
    await vscode.commands.executeCommand('workbench.action.openSettings', 'sunbeam.harnesses');
  }
}
