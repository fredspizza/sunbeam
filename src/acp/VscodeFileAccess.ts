/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import * as vscode from 'vscode';
import { type FileAccess } from './ClientHandlers';

function openDocument(absPath: string): vscode.TextDocument | undefined {
  const target = vscode.Uri.file(absPath).toString();
  return vscode.workspace.textDocuments.find(
    (d) => d.uri.scheme === 'file' && d.uri.toString() === target,
  );
}

/**
 * Reads through VS Code so unsaved editor buffers win; writes via `WorkspaceEdit` when the document is open
 * (so the user can undo the agent's edit) and saves it, otherwise writes to disk with `workspace.fs`.
 */
export class VscodeFileAccess implements FileAccess {
  async readText(absPath: string): Promise<string> {
    const doc = openDocument(absPath);
    if (doc) return doc.getText();
    const bytes = await vscode.workspace.fs.readFile(vscode.Uri.file(absPath));
    return new TextDecoder('utf-8').decode(bytes);
  }

  async writeText(absPath: string, content: string): Promise<void> {
    const doc = openDocument(absPath);
    if (doc) {
      const edit = new vscode.WorkspaceEdit();
      const fullRange = new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length));
      edit.replace(doc.uri, fullRange, content);
      if (!(await vscode.workspace.applyEdit(edit)))
        throw new Error(`Could not apply edit to ${absPath}`);
      // The agent expects the content on disk (it may run tools next), so persist the edit.
      await doc.save();
      return;
    }
    const uri = vscode.Uri.file(absPath);
    await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(uri, '..'));
    await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(content));
  }
}
