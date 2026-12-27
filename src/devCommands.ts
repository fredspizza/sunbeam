/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Developer commands (shown when the `sunbeam.dev` context key is set). "Send Prompt" is offered in
 * the session context menu only — until the chat view lands in phase 6; "Dump Session Store" is a debug aid.
 */
import * as vscode from 'vscode';
import { dumpStore } from './model/serialize';
import { type SessionService } from './model/SessionService';
import { errorMessage } from './util/logger';

export function registerDevCommands(
  context: vscode.ExtensionContext,
  sessions: SessionService,
  selectedSession: () => string | undefined,
  log: vscode.LogOutputChannel,
): void {
  const store = sessions.store;

  context.subscriptions.push(
    vscode.commands.registerCommand(
      'sunbeam.dev.prompt',
      async (arg?: { sessionId: string } | string) => {
        const id = typeof arg === 'string' ? arg : (arg?.sessionId ?? selectedSession());
        const s = id ? store.getSession(id) : undefined;
        if (!s?.connected) {
          void vscode.window.showInformationMessage('Select a connected session first.');
          return;
        }
        const text = await vscode.window.showInputBox({
          title: `Prompt ${s.agentInfo?.title ?? s.record.harnessId}`,
          ignoreFocusOut: true,
        });
        if (!text) return;
        log.info(`[you] ${text}`);
        try {
          const result = await sessions.prompt(s.id, text);
          const reply = [...s.transcript]
            .reverse()
            .find((t) => t.kind === 'message' && t.role === 'agent');
          if (reply?.kind === 'message') {
            for (const line of reply.text.split('\n')) log.info(`[agent] ${line}`);
          }
          log.info(`[dev] turn ended: ${result.stopReason ?? 'unknown stop reason'}`);
        } catch (err) {
          log.error(`[dev] prompt failed: ${errorMessage(err)}`);
        }
        log.show(true);
      },
    ),

    vscode.commands.registerCommand('sunbeam.dev.dumpStore', async () => {
      store.flush();
      await store.settled();
      const doc = await vscode.workspace.openTextDocument({
        language: 'json',
        content: JSON.stringify(dumpStore(store), null, 2),
      });
      await vscode.window.showTextDocument(doc, { preview: false });
    }),
  );
}
