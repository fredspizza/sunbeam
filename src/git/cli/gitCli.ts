/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { execFile } from 'node:child_process';

/** A git run that failed: its stderr and exit code (undefined when git did not exit by itself). */
export class GitCliError extends Error {
  constructor(
    message: string,
    readonly stderr: string,
    readonly exitCode: number | undefined,
  ) {
    super(message);
    this.name = 'GitCliError';
  }
}

/**
 * Runs the git executable the built-in Git extension found (`API.git.path`) without a shell. Used only where the
 * Git extension API of our minimum engine has no equivalent (worktrees, rev-list counts, ancestry checks).
 */
export class GitCli {
  constructor(private readonly gitPath: string) {}

  run(
    cwd: string,
    args: string[],
    timeoutMs = 30_000,
    env: Record<string, string> = {},
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(
        this.gitPath,
        args,
        {
          cwd,
          timeout: timeoutMs,
          maxBuffer: 16 * 1024 * 1024,
          encoding: 'utf8',
          // Never wait for credentials or an editor: there is nobody to answer.
          env: {
            ...process.env,
            ...env,
            GIT_TERMINAL_PROMPT: '0',
            GIT_EDITOR: 'true',
            LC_ALL: 'C',
          },
          windowsHide: true,
        },
        (err, stdout, stderr) => {
          if (err) {
            const code = typeof err.code === 'number' ? err.code : undefined;
            const detail = stderr.trim() || err.message;
            reject(new GitCliError(`git ${args[0] ?? ''} failed: ${detail}`, stderr, code));
          } else {
            resolve(stdout);
          }
        },
      );
    });
  }

  /** Runs git and reports success instead of throwing (for yes/no questions such as `--is-ancestor`). */
  async succeeds(cwd: string, args: string[]): Promise<boolean> {
    try {
      await this.run(cwd, args);
      return true;
    } catch {
      return false;
    }
  }
}
