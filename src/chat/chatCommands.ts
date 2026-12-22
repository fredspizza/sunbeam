import path from 'node:path';
import * as vscode from 'vscode';
import { type SessionStore } from '../model/SessionStore';
import { type TrackingBroker } from '../model/TrackingBroker';
import { type ChatPanels } from './ChatPanels';
import { selectionChatTarget } from './selectionTarget';
import { nodeTitle } from './chatPresentation';
import { sessionsForFile } from './sessionsForFile';

/**
 * "Respond to Pending Request…" (keyboard fallback for permission / elicitation cards), "Add Selection
 * to Chat" (editor context menu, Alt+K) and "Toggle Focus Between Editor and Chat" (Cmd/Ctrl+Esc, #62).
 */
export function registerChatCommands(deps: {
  store: SessionStore;
  broker: TrackingBroker;
  chat: ChatPanels;
  selectedSession(): string | undefined;
}): vscode.Disposable {
  const { store, broker, chat } = deps;
  /** The chat the keyboard commands go to (#62): the last active chat tab, else the selected session. */
  const chatTarget = () =>
    chat.lastActiveChat() ?? [deps.selectedSession()].find((id) => id && store.get(id));
  /** The text editor to go back to from a chat tab. */
  let lastEditor = vscode.window.activeTextEditor;
  return vscode.Disposable.from(
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (editor) lastEditor = editor;
    }),
    vscode.commands.registerCommand('sunbeam.toggleChatFocus', async () => {
      if (chat.activeChat() === undefined) {
        const target = chatTarget();
        if (target) chat.open(target);
        else void vscode.window.showInformationMessage('Select a session to open its chat.');
        return;
      }
      const editor = lastEditor;
      if (!editor || editor.document.isClosed) {
        void vscode.window.showInformationMessage('No editor to go back to.');
        return;
      }
      await vscode.window.showTextDocument(editor.document, {
        ...(editor.viewColumn ? { viewColumn: editor.viewColumn } : {}),
        selection: editor.selection,
      });
    }),
    vscode.commands.registerCommand('sunbeam.respondToPendingRequest', async () => {
      const items = broker.pendingKeys.flatMap((key) => {
        const interaction = store.interaction(key);
        const sessionId = broker.sessionOf(key);
        if (!interaction || !sessionId) return [];
        const d = interaction.detail;
        return [
          {
            label: `$(${d.kind === 'permission' ? 'shield' : 'question'}) ${d.kind === 'permission' ? d.title : d.message}`,
            description: nodeTitle(store, sessionId),
            key,
            sessionId,
          },
        ];
      });
      if (items.length === 0) {
        void vscode.window.showInformationMessage('No requests are waiting for an answer.');
        return;
      }
      const picked =
        items.length === 1
          ? items[0]
          : await vscode.window.showQuickPick(items, {
              title: 'Respond to Pending Request',
              matchOnDescription: true,
            });
      if (!picked) return;
      await broker.answerWithFallback(picked.key);
    }),
    vscode.commands.registerCommand('sunbeam.addSelectionToChat', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.selection.isEmpty) {
        void vscode.window.showInformationMessage('Select some text first.');
        return;
      }
      const file = editor.document.uri;
      const matchFolders =
        file.scheme === 'file' &&
        vscode.workspace
          .getConfiguration('sunbeam')
          .get<boolean>('chat.matchSelectionToSessionFolders', false);
      const sessions = matchFolders
        ? sessionsForFile(store, file.fsPath)
        : store.topLevel().filter((s) => s.connected);
      if (sessions.length === 0) {
        void vscode.window.showInformationMessage(
          matchFolders
            ? 'No connected session includes this file in its folders.'
            : 'No connected session to send the selection to.',
        );
        return;
      }
      const preferred = selectionChatTarget(
        store,
        sessions,
        chat.lastActiveChat(),
        deps.selectedSession(),
      );
      const items = sessions.map((s) => ({
        label: nodeTitle(store, s.id),
        description: s.record.cwd,
        id: s.id,
      }));
      const target =
        items.find((i) => i.id === preferred) ??
        (items.length === 1
          ? items[0]
          : await vscode.window.showQuickPick(items, { title: 'Add Selection to Chat' }));
      if (!target) return;
      const { selection, document } = editor;
      const name = `${path.basename(document.uri.fsPath)}:${selection.start.line + 1}-${selection.end.line + 1}`;
      chat.attach(target.id, {
        uri: document.uri.toString(),
        name,
        text: document.getText(selection),
      });
    }),
  );
}
