/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { type BuiltinHarness, type LocalCli } from './builtins';

/** How long the capability probe (e.g. `agy acp --help`) may take before the CLI counts as unusable. */
const PROBE_TIMEOUT_MS = 5000;

export interface FindExecutableOptions {
  /** The `PATH` value to search. */
  pathEnv: string | undefined;
  /** Extra directories searched after `PATH`, e.g. the installer default `~/.local/bin`. */
  extraDirs: readonly string[];
  platform: NodeJS.Platform;
  /** True when `file` exists and can be executed. */
  isExecutable: (file: string) => Promise<boolean>;
  /** Windows: file extensions tried in order (default `.exe`; MCP servers also need `.cmd`, e.g. `npx.cmd`). */
  windowsExtensions?: readonly string[] | undefined;
}

/**
 * True for a directory that names the same place from any working directory. Relative entries (`.`,
 * `node_modules/.bin`) are not, and on Windows neither are drive-relative ones (`\\tools` resolves against the
 * current drive): the probe and the agent launch run in different directories, and the folder may be untrusted.
 */
function isFullyQualified(dir: string, platform: NodeJS.Platform): boolean {
  return platform === 'win32'
    ? /^([A-Za-z]:[\\/]|\\\\[^\\])/.test(dir)
    : path.posix.isAbsolute(dir);
}

/**
 * First executable named `name` on `PATH`, then in `extraDirs` (`name.exe` on Windows, or each of
 * `windowsExtensions`). Only fully qualified directories are searched (`isFullyQualified`), so the result is an
 * absolute path.
 */
export async function findExecutable(
  name: string,
  opts: FindExecutableOptions,
): Promise<string | undefined> {
  const sep = opts.platform === 'win32' ? ';' : ':';
  const paths = opts.platform === 'win32' ? path.win32 : path.posix;
  const files =
    opts.platform === 'win32'
      ? (opts.windowsExtensions ?? ['.exe']).map((ext) => `${name}${ext}`)
      : [name];
  const dirs = [...(opts.pathEnv ?? '').split(sep), ...opts.extraDirs].filter((d) =>
    isFullyQualified(d, opts.platform),
  );
  for (const dir of new Set(dirs)) {
    for (const file of files) {
      const candidate = paths.join(dir, file);
      if (await opts.isExecutable(candidate)) return candidate;
    }
  }
  return undefined;
}

export async function isExecutableFile(file: string): Promise<boolean> {
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile()) return false;
    await fs.access(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Runs `command args` and resolves true when it exits 0 within `timeoutMs`. Never rejects, and always settles by
 * the deadline: a CLI that outlives it is killed (SIGKILL, which cannot be ignored) and counts as failed. Output
 * is discarded (`stdio: 'ignore'`), so a child that keeps the pipes open cannot hold the result back either.
 */
export function probeCommand(
  command: string,
  args: readonly string[],
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<boolean> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(command, [...args], { stdio: 'ignore', windowsHide: true });
    } catch {
      resolve(false);
      return;
    }
    let settled = false;
    const done = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      done(false);
    }, timeoutMs);
    child.once('error', () => {
      done(false);
    });
    child.once('exit', (code) => {
      done(code === 0);
    });
  });
}

export interface DetectLocalCommandsOptions {
  pathEnv: string | undefined;
  userHome: string;
  platform: NodeJS.Platform;
  /** Overridable for tests. */
  isExecutable?: (file: string) => Promise<boolean>;
  /** Overridable for tests. */
  probe?: (command: string, args: readonly string[]) => Promise<boolean>;
}

/**
 * Finds the local CLIs that built-in harnesses prefer over their registry distribution (#150).
 * Returns harness ID → absolute path of a CLI that passed its capability probe. Never throws.
 */
export async function detectLocalCommands(
  builtins: readonly Pick<BuiltinHarness, 'id' | 'localCli'>[],
  opts: DetectLocalCommandsOptions,
): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  await Promise.all(
    builtins.map(async (b) => {
      const cli: LocalCli | undefined = b.localCli;
      if (!cli) return;
      const paths = opts.platform === 'win32' ? path.win32 : path.posix;
      const command = await findExecutable(cli.command, {
        pathEnv: opts.pathEnv,
        extraDirs: cli.homeDirs.map((d) => paths.join(opts.userHome, d)),
        platform: opts.platform,
        isExecutable: opts.isExecutable ?? isExecutableFile,
      });
      if (command && (await (opts.probe ?? probeCommand)(command, cli.probeArgs)))
        found[b.id] = command;
    }),
  );
  return found;
}
