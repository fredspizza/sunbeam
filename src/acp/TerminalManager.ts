/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import { Emitter } from '../util/emitter';

export interface CreateTerminalParams {
  sessionId: string;
  command: string;
  args?: string[] | undefined;
  env?: { name: string; value: string }[] | undefined;
  cwd?: string | null | undefined;
  outputByteLimit?: number | null | undefined;
}

export interface TerminalExit {
  exitCode: number | null;
  signal: string | null;
}

/** A terminal was created (#115). Carries no env: its values may be secrets. */
export interface TerminalCreateEvent {
  sessionId: string;
  terminalId: string;
  command: string;
  args: readonly string[];
  cwd: string;
}

export interface TerminalOutputEvent {
  sessionId: string;
  terminalId: string;
  chunk: string;
}

export interface TerminalExitEvent extends TerminalExit {
  sessionId: string;
  terminalId: string;
}

interface Terminal {
  id: string;
  sessionId: string;
  child: ChildProcess;
  output: string;
  truncated: boolean;
  limit?: number | undefined;
  exit?: TerminalExit | undefined;
  exited: Promise<TerminalExit>;
}

const DEFAULT_LIMIT = 1024 * 1024;

/** Keeps the last `limit` bytes of `text`, cutting on a character boundary. */
export function truncateFromStart(
  text: string,
  limit: number,
): { text: string; truncated: boolean } {
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes <= limit) return { text, truncated: false };
  const buf = Buffer.from(text, 'utf8');
  let start = bytes - limit;
  // Skip UTF-8 continuation bytes so we never start mid-character.
  while (start < buf.length && ((buf[start] ?? 0) & 0xc0) === 0x80) start++;
  return { text: buf.subarray(start).toString('utf8'), truncated: true };
}

/**
 * ACP v1 `terminal/*`: runs commands with child_process (not VS Code terminals), captures combined
 * stdout/stderr with byte-limit truncation, and emits output events for the chat transcript (phase 6).
 */
export class TerminalManager {
  private readonly terminals = new Map<string, Terminal>();
  /**
   * Each connection has its own manager, and a v1 resume keeps the session's old terminal cards: IDs must not
   * repeat across managers, or a new terminal would take over an old card (#115 review).
   */
  private readonly idPrefix = `term-${randomBytes(4).toString('hex')}-`;
  private nextId = 1;
  private readonly createEmitter = new Emitter<TerminalCreateEvent>();
  private readonly outputEmitter = new Emitter<TerminalOutputEvent>();
  private readonly exitEmitter = new Emitter<TerminalExitEvent>();
  readonly onCreate = this.createEmitter.event;
  readonly onOutput = this.outputEmitter.event;
  readonly onExit = this.exitEmitter.event;

  constructor(private readonly baseEnv: NodeJS.ProcessEnv = process.env) {}

  create(params: CreateTerminalParams, defaultCwd: string): { terminalId: string } {
    const id = `${this.idPrefix}${this.nextId++}`;
    const env: NodeJS.ProcessEnv = { ...this.baseEnv };
    for (const e of params.env ?? []) env[e.name] = e.value;
    const cwd = params.cwd || defaultCwd;
    // With explicit args the command is executed directly. A bare command line (no args) is what a user would
    // type into a terminal, so it is run through the platform shell.
    const hasArgs = (params.args?.length ?? 0) > 0;
    const isWin = process.platform === 'win32';
    const [file, argv] = hasArgs
      ? [params.command, params.args ?? []]
      : isWin
        ? [process.env['ComSpec'] ?? 'cmd.exe', ['/d', '/s', '/c', params.command]]
        : [process.env['SHELL'] || '/bin/sh', ['-c', params.command]];
    const child = spawn(file, argv, {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      detached: !isWin,
    });

    let resolveExit!: (e: TerminalExit) => void;
    const exited = new Promise<TerminalExit>((r) => (resolveExit = r));
    const term: Terminal = {
      id,
      sessionId: params.sessionId,
      child,
      output: '',
      truncated: false,
      limit: params.outputByteLimit ?? undefined,
      exited,
    };
    const onData = (data: Buffer) => {
      const chunk = data.toString('utf8');
      const t = truncateFromStart(term.output + chunk, term.limit ?? DEFAULT_LIMIT);
      term.output = t.text;
      term.truncated ||= t.truncated;
      this.outputEmitter.fire({ sessionId: term.sessionId, terminalId: id, chunk });
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    const finish = (exit: TerminalExit) => {
      if (term.exit) return;
      term.exit = exit;
      resolveExit(exit);
      this.exitEmitter.fire({ sessionId: term.sessionId, terminalId: id, ...exit });
    };
    child.on('error', (err) => {
      onData(Buffer.from(`${err.message}${os.EOL}`));
      finish({ exitCode: 127, signal: null });
    });
    child.on('close', (code, signal) => {
      finish({ exitCode: code, signal });
    });
    this.terminals.set(id, term);
    // Fired before any output: data and exit events of the child are asynchronous.
    this.createEmitter.fire({
      sessionId: params.sessionId,
      terminalId: id,
      command: params.command,
      args: params.args ?? [],
      cwd,
    });
    return { terminalId: id };
  }

  private get(sessionId: string, terminalId: string): Terminal {
    const t = this.terminals.get(terminalId);
    if (t?.sessionId !== sessionId) throw new Error(`Unknown terminal ${terminalId}`);
    return t;
  }

  output(
    sessionId: string,
    terminalId: string,
  ): { output: string; truncated: boolean; exitStatus?: TerminalExit } {
    const t = this.get(sessionId, terminalId);
    return { output: t.output, truncated: t.truncated, ...(t.exit ? { exitStatus: t.exit } : {}) };
  }

  async waitForExit(
    sessionId: string,
    terminalId: string,
    signal?: AbortSignal,
  ): Promise<TerminalExit> {
    const t = this.get(sessionId, terminalId);
    if (!signal) return t.exited;
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(new Error('cancelled'));
        return;
      }
      signal.addEventListener(
        'abort',
        () => {
          reject(new Error('cancelled'));
        },
        { once: true },
      );
      void t.exited.then(resolve);
    });
  }

  kill(sessionId: string, terminalId: string): void {
    this.killProcess(this.get(sessionId, terminalId));
  }

  release(sessionId: string, terminalId: string): void {
    const t = this.get(sessionId, terminalId);
    this.killProcess(t);
    this.terminals.delete(terminalId);
  }

  /** Kills and forgets every terminal of a session (or all terminals). */
  releaseAll(sessionId?: string): void {
    for (const t of [...this.terminals.values()]) {
      if (sessionId === undefined || t.sessionId === sessionId) {
        this.killProcess(t);
        this.terminals.delete(t.id);
      }
    }
  }

  private killProcess(t: Terminal): void {
    if (t.exit || t.child.pid === undefined) return;
    try {
      // Kill the whole process group on POSIX so shell children die too.
      if (process.platform !== 'win32') process.kill(-t.child.pid, 'SIGTERM');
      else t.child.kill();
    } catch {
      t.child.kill();
    }
  }

  dispose(): void {
    this.releaseAll();
    this.createEmitter.dispose();
    this.outputEmitter.dispose();
    this.exitEmitter.dispose();
  }
}
