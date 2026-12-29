/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as vscode from 'vscode';
import { type SunbeamApi } from '../../src/extension';
import { type AcpConnection } from '../../src/acp/AcpConnection';
import { removeProbeLeftovers } from '../../src/harness/probeLeftovers';
import { launchFingerprint } from '../../src/harness/resolve';
import { HarnessProbes, modelOption } from '../../src/model/harnessProbe';
import { type ConfigOption } from '../../src/model/types';
import { ScriptedBroker } from '../support/fakes';

const EXTENSION_ID = 'soliscode.sunbeam';
const home = os.homedir();

/** Where an agent keeps its settings and its sessions on disk. */
interface AgentFiles {
  /** Settings files: backed up, compared after the probe, and restored when they changed (#213 decision). */
  settings: string[];
  /** Agent state files: compared and reported only (the agent writes them on its own). */
  state: string[];
  /** Folders the agent writes session files to: new files naming the probe session are leftovers. */
  sessionDirs: string[];
}

const AGENTS: Record<string, AgentFiles> = {
  'claude-agent': {
    settings: [path.join(home, '.claude', 'settings.json')],
    state: [],
    sessionDirs: [path.join(home, '.claude', 'projects')],
  },
  codex: {
    settings: [path.join(home, '.codex', 'config.toml')],
    state: [],
    sessionDirs: [path.join(home, '.codex', 'sessions')],
  },
  antigravity: {
    settings: [
      path.join(home, '.gemini', 'antigravity-acp', 'settings.json'),
      path.join(home, '.gemini', 'config', 'config.json'),
    ],
    state: [path.join(home, '.gemini', 'antigravity-cli', 'jetski_state.pbtxt')],
    sessionDirs: [
      path.join(home, '.gemini', 'antigravity-cli', 'conversations'),
      path.join(home, '.gemini', 'antigravity-cli', 'brain'),
      path.join(home, '.gemini', 'antigravity-acp', 'conversations'),
      path.join(home, '.gemini', 'antigravity-acp', 'brain'),
    ],
  },
};

const readOrUndefined = (file: string) => fs.readFile(file).catch(() => undefined);

/** Files under `dir` (depth-limited) changed since `since` (ms). */
async function changedSince(dir: string, since: number, depth = 5): Promise<string[]> {
  if (depth < 0) return [];
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  const out: string[] = [];
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...(await changedSince(p, since, depth - 1)));
    else {
      const st = await fs.stat(p).catch(() => undefined);
      if (st && st.mtimeMs >= since) out.push(p);
    }
  }
  return out;
}

async function listAll(connection: AcpConnection, cwd: string): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await connection.listSessions(cwd, cursor);
    ids.push(...page.sessions.map((s) => s.sessionId));
    cursor = page.nextCursor;
  } while (cursor);
  return ids;
}

/** One line per model: its effort / mode choices (what the New Session form would offer). */
function describe(byModel: Record<string, ConfigOption[]> | undefined, defaults: ConfigOption[]) {
  const summary = (options: ConfigOption[]) =>
    options
      .filter((o) => o.category !== 'model')
      .map((o) => `${o.id}=${String(o.currentValue)} [${o.choices.map((c) => c.value).join(',')}]`)
      .join('; ');
  if (!byModel) return [`(no model option) ${summary(defaults)}`];
  return Object.entries(byModel).map(([model, options]) => `${model}: ${summary(options)}`);
}

/**
 * #213: runs the harness probe (#212) against the real agents (the user's own logins) and checks that it leaves
 * nothing behind: no session in `session/list`, no session files naming the probe session, no changed settings.
 * Opt-in only (`npm run test:real-agent`); pick one agent with `MOCHA_GREP="Real agent: harness probe codex"`.
 */
suite('Real agent: harness probe (opt-in, #213)', function () {
  if (process.env['SUNBEAM_REAL_AGENT'] !== '1') return;
  this.timeout(600_000);
  let api: SunbeamApi;
  let workspace: string;
  let backupDir: string;

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    api.setInteractionBroker(new ScriptedBroker());
    backupDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-213-backup-'));
  });

  for (const [harnessId, files] of Object.entries(AGENTS)) {
    test(`harness probe ${harnessId}: models, side effects, leftovers, timing`, async () => {
      const lines: string[] = [];
      const note = (s: string) => {
        lines.push(s);
        console.log(`[${harnessId}] ${s}`);
      };

      // Back up the settings files and keep the state files to compare.
      const before = new Map<string, Buffer | undefined>();
      for (const f of [...files.settings, ...files.state]) {
        const content = await readOrUndefined(f);
        before.set(f, content);
        if (content && files.settings.includes(f)) {
          const copy = path.join(backupDir, `${harnessId}-${path.basename(f)}`);
          await fs.writeFile(copy, content);
          note(`backed up ${f} → ${copy}`);
        }
      }

      // Sessions the agent lists for the workspace before the probe (a separate process).
      const lister = await api.connections.connect(harnessId, workspace, undefined, undefined, {
        probe: true,
      });
      const caps = lister.capabilities;
      note(
        `agent ${JSON.stringify(lister.agentInfo)} v${lister.protocolVersion}; list=${caps.listSessions} ` +
          `close=${caps.closeSession} delete=${caps.deleteSession}`,
      );
      const listedBefore = caps.listSessions ? await listAll(lister, workspace) : [];
      lister.dispose();

      // The probe, with its connection instrumented: session id and timings.
      const timings: string[] = [];
      let probeSessionId: string | undefined;
      let closeOutcome = 'not called';
      const logLines: string[] = [];
      const logger = {
        info: (m: string) => logLines.push(m),
        warn: (m: string) => logLines.push(`WARN ${m}`),
        error: (m: string) => logLines.push(`ERROR ${m}`),
        debug: () => undefined,
      };
      const cache = new Map<string, unknown>();
      let launches = 0;
      const started = Date.now();
      const probes = new HarnessProbes({
        connections: {
          connect: async (id, cwd, forSession, variant, options) => {
            // One probe per test: a second launch means the probe repeats (it must not loop on real agents).
            if (++launches > 1) throw new Error('the probe launched the agent a second time');
            const t0 = Date.now();
            const c = await api.connections.connect(id, cwd, forSession, variant, options);
            timings.push(`launch+initialize ${Date.now() - t0} ms`);
            const newSession = c.newSession.bind(c);
            c.newSession = async (params) => {
              const t = Date.now();
              const r = await newSession(params);
              probeSessionId = r.sessionId;
              timings.push(`session/new ${Date.now() - t} ms`);
              return r;
            };
            const setConfigOption = c.setConfigOption.bind(c);
            c.setConfigOption = async (sid, optionId, value) => {
              const t = Date.now();
              try {
                return await setConfigOption(sid, optionId, value);
              } finally {
                timings.push(`set ${optionId}=${String(value)} ${Date.now() - t} ms`);
              }
            };
            for (const method of ['closeSession', 'deleteSession'] as const) {
              const original = c[method].bind(c);
              c[method] = async (sid) => {
                const t = Date.now();
                try {
                  await original(sid);
                  closeOutcome = `${method} ok in ${Date.now() - t} ms`;
                } catch (err) {
                  closeOutcome = `${method} failed: ${err instanceof Error ? err.message : String(err)}`;
                  throw err;
                }
              };
            }
            return c;
          },
        },
        cache: {
          get: (k) => cache.get(k),
          update: (k, v) => {
            cache.set(k, v);
            return Promise.resolve();
          },
        },
        logger,
        cwd: () => workspace,
        // The real fingerprint: the probe records the launch's own, and probes again while they differ.
        fingerprint: (id) => launchFingerprint(api.registry.get(id)),
        timeoutMs: 300_000,
        // As in `activate`: delete what agents without `session/delete` keep of the probe session.
        afterClose: (id, sessionId) =>
          removeProbeLeftovers(api.registry.get(id)?.probeLeftovers ?? [], sessionId, home, (m) => {
            logLines.push(m);
          }),
      });
      try {
        await probes.probe(harnessId);
      } finally {
        probes.dispose();
      }
      const total = Date.now() - started;
      const state = probes.get(harnessId);
      for (const l of logLines) note(`log: ${l}`);
      note(`timings: ${timings.join(' | ')} | total ${total} ms`);
      note(`close: ${closeOutcome}; probe session ${probeSessionId ?? '(none)'}`);
      assert.equal(launches, 1, 'the probe launched the agent once');
      assert.ok(state.result, `probe failed: ${state.error ?? 'no result'}`);
      const model = modelOption(state.result.options);
      note(
        `default model ${String(model?.currentValue)}; models [${model?.choices.map((c) => c.value).join(', ') ?? ''}]`,
      );
      if (state.result.modes)
        note(`legacy modes [${state.result.modes.available.map((m) => m.id).join(', ')}]`);
      for (const l of describe(state.result.byModel, state.result.options)) note(`  ${l}`);

      // Leftovers: the probe session in session/list (a new process, like Import Sessions).
      await new Promise((r) => setTimeout(r, 1000));
      const checker = await api.connections.connect(harnessId, workspace, undefined, undefined, {
        probe: true,
      });
      let listedAfter: string[];
      try {
        listedAfter = caps.listSessions ? await listAll(checker, workspace) : [];
        const added = listedAfter.filter((id) => !listedBefore.includes(id));
        note(
          `session/list: ${listedBefore.length} before, ${listedAfter.length} after; new ${JSON.stringify(added)}`,
        );
        // Clean up only what this run created (the probe session, by id) — user decision on #213.
        if (probeSessionId && listedAfter.includes(probeSessionId) && caps.deleteSession) {
          await checker
            .deleteSession(probeSessionId)
            .then(() => {
              note(`cleanup: deleted leftover ${probeSessionId}`);
            })
            .catch((err: unknown) => {
              note(`cleanup: delete failed: ${String(err)}`);
            });
        }
      } finally {
        checker.dispose();
      }

      // Session files naming the probe session.
      const sessionFiles: string[] = [];
      for (const dir of files.sessionDirs) {
        const changed = await changedSince(dir, started);
        const ours = probeSessionId ? changed.filter((f) => f.includes(probeSessionId!)) : [];
        sessionFiles.push(...ours);
        note(`${dir}: ${changed.length} file(s) changed, ${ours.length} naming the probe session`);
        for (const f of ours) note(`  leftover file ${f}`);
      }

      // Settings and state compared; settings restored when changed.
      const changedFiles: string[] = [];
      for (const [f, old] of before) {
        const now = await readOrUndefined(f);
        const same = old === undefined ? now === undefined : !!now && old.equals(now);
        if (same) continue;
        changedFiles.push(f);
        note(
          `CHANGED ${f}\n--- before\n${old?.toString() ?? '(missing)'}\n--- after\n${now?.toString() ?? '(missing)'}`,
        );
        if (files.settings.includes(f)) {
          if (old === undefined) await fs.rm(f, { force: true });
          else await fs.writeFile(f, old);
          note(`restored ${f}`);
        }
      }

      assert.ok(
        !probeSessionId || !listedAfter.includes(probeSessionId),
        `the probe session is listed after the probe (${harnessId})`,
      );
      assert.deepEqual(
        changedFiles.filter((f) => files.settings.includes(f)),
        [],
        'settings unchanged',
      );
      assert.deepEqual(sessionFiles, [], 'no session files of the probe session are left');
    });
  }
});
