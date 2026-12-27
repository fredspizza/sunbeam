/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import { type LaunchSpec } from '../harness/types';
import { type ByteStreams } from './protocol/driver';

export interface ProcessExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** Spawn error (e.g. ENOENT) if the process could not be started. */
  error?: Error | undefined;
}

export interface AgentProcess {
  child: ChildProcess;
  bytes: ByteStreams;
  exited: Promise<ProcessExit>;
  kill(): void;
}

/** Splits a byte stream into lines (for stderr capture). */
function lineSplitter(onLine: (line: string) => void): (chunk: Buffer) => void {
  let pending = '';
  return (chunk) => {
    pending += chunk.toString('utf8');
    let idx: number;
    while ((idx = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, idx).replace(/\r$/, '');
      pending = pending.slice(idx + 1);
      if (line) onLine(line);
    }
    if (pending.length > 64 * 1024) {
      onLine(pending);
      pending = '';
    }
  };
}

/** Spawns an agent process (no shell) speaking ACP over stdio. */
export function spawnAgent(
  launch: LaunchSpec,
  cwd: string,
  onStderr: (line: string) => void,
): AgentProcess {
  const env: NodeJS.ProcessEnv = { ...process.env, ...launch.env };
  const child = spawn(launch.command, launch.args, {
    cwd,
    env,
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const exited = new Promise<ProcessExit>((resolve) => {
    let error: Error | undefined;
    child.once('error', (err) => {
      error = err;
      // 'close' may never fire when spawning failed.
      if (child.pid === undefined) resolve({ code: null, signal: null, error });
    });
    child.once('close', (code, signal) => {
      resolve({ code, signal, error });
    });
  });
  child.stderr.on('data', lineSplitter(onStderr));
  // Writes after the agent exited raise EPIPE on stdin; the exit is reported through `exited` instead.
  child.stdin.on('error', () => undefined);

  const bytes: ByteStreams = {
    // Node's web stream types (node:stream/web) are structurally identical to the DOM lib ones the SDK uses.
    output: Writable.toWeb(child.stdin),
    input: Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>,
  };
  return {
    child,
    bytes,
    exited,
    kill: () => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    },
  };
}
