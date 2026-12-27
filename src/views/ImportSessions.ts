/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import * as vscode from 'vscode';
import { type HarnessRegistry } from '../harness/HarnessRegistry';
import { type ReconnectOutcome, type SessionService } from '../model/SessionService';
import { errorMessage } from '../util/logger';
import { harnessItems, importItems } from './newSessionPresentation';
import { type Prompter } from './Prompter';

const TITLE = 'Import Sessions from Harness';

export interface ImportSessionsDeps {
  sessions: SessionService;
  registry: HarnessRegistry;
  prompter: () => Prompter;
  log: vscode.LogOutputChannel;
  /** Workspace folder paths (`session/list` is filtered by these cwds). */
  folders: () => string[];
}

/** Result of one import run (tests). */
export interface ImportResult {
  imported: { sessionId: string; outcome: ReconnectOutcome }[];
}

/**
 * "Import Sessions from Harness…" (phase 8): asks a harness for its sessions in the workspace folders
 * (`session/list`), lets the user pick some (e.g. sessions started in a CLI) and reconnects them into the
 * Sessions panel.
 */
export async function importSessions(deps: ImportSessionsDeps): Promise<ImportResult | undefined> {
  const prompter = deps.prompter();
  const folders = deps.folders();
  if (!folders.length) {
    void vscode.window.showInformationMessage('Open a folder to import its agent sessions.');
    return undefined;
  }
  const harness = await prompter.pick(harnessItems(deps.registry.getEnabled(), []), {
    title: `${TITLE} — Harness`,
    placeholder: 'Which agent’s sessions?',
  });
  if (typeof harness?.value !== 'string') return undefined;
  const harnessId = harness.value;
  let listed;
  try {
    listed = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Listing ${harness.label} sessions…`,
      },
      () => deps.sessions.listHarnessSessions(harnessId, folders),
    );
  } catch (err) {
    deps.log.warn(`Listing sessions of ${harnessId} failed: ${errorMessage(err)}`);
    void vscode.window.showErrorMessage(`Listing sessions failed: ${errorMessage(err)}`);
    return undefined;
  }
  if (!listed.length) {
    void vscode.window.showInformationMessage(
      `${harness.label} has no other sessions in the workspace folders.`,
    );
    return { imported: [] };
  }
  const picked = await prompter.pickMany(importItems(listed, folders), {
    title: `${TITLE} — Sessions`,
    placeholder: 'Pick the sessions to add to the Sessions panel',
  });
  if (!picked?.length) return undefined;
  const ids = new Set(picked.map((p) => p.value));
  const results = await Promise.all(
    listed
      .filter((s) => ids.has(s.sessionId))
      .map(async (s) => ({
        sessionId: s.sessionId,
        outcome: await deps.sessions.importSession(harnessId, s),
      })),
  );
  // #302: an import archived while it reconnected is closed on purpose, not a failure.
  const failed = results.filter(
    (r) => r.outcome !== 'resumed' && r.outcome !== 'loaded' && r.outcome !== 'archived',
  );
  if (failed.length)
    void vscode.window.showWarningMessage(
      `${failed.length} of ${results.length} imported session(s) could not be reconnected; they are shown as disconnected.`,
    );
  return { imported: results };
}
