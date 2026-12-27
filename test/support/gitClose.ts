/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { type GitExtension } from '../../src/git/vendor/git';

/**
 * Closes the Git extension's repositories at or under `dirs` (#26). Call it before a test deletes a temporary
 * repository or worktree: an open repository whose folder is deleted makes the Git extension re-read its status,
 * spawning git in the missing folder, which leaves an unhandled `spawn … ENOENT` rejection in the extension host.
 */
export async function closeRepositories(...dirs: string[]): Promise<void> {
  const api = vscode.extensions.getExtension<GitExtension>('vscode.git')?.exports.getAPI(1);
  if (!api) return;
  const roots = await Promise.all(dirs.map((d) => fs.realpath(d).catch(() => path.resolve(d))));
  const inside = (p: string) => roots.some((r) => p === r || p.startsWith(r + path.sep));
  for (const repo of [...api.repositories]) {
    const root = await fs.realpath(repo.rootUri.fsPath).catch(() => repo.rootUri.fsPath);
    if (!inside(root)) continue;
    const closed = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        sub.dispose();
        resolve(false);
      }, 5000);
      const sub = api.onDidCloseRepository((r) => {
        if (r.rootUri.fsPath !== repo.rootUri.fsPath) return;
        clearTimeout(timer);
        sub.dispose();
        resolve(true);
      });
    });
    // Not awaited: if the command did not resolve the repository it would wait for a picker.
    void vscode.commands.executeCommand('git.close', repo.rootUri);
    if (!(await closed)) {
      await vscode.commands.executeCommand('workbench.action.closeQuickOpen');
      throw new Error(`git.close did not close ${root}`);
    }
  }
}
