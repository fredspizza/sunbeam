/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * The Prompt Library editor (#131): a form webview tab per prompt (name, description, a Markdown editor for the
 * default body and one per harness override). Save validates the name and writes to the prompt's library; Reset to
 * Default discards the edits of a built-in. User decision (#131): a new allowed webview.
 */
import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import {
  type LibraryEditorFields,
  type LibraryEditorHostMessage,
  type LibraryEditorInit,
  type LibraryEditorTarget,
  type LibraryEditorWebviewMessage,
  type RenderedLibraryEditor,
} from '../chat/webview/promptLibraryProtocol';
import { type ProposalOutcome } from '../mcp/ui/uiControl';
import { nameError, repositoryReplacement } from '../prompts/libraryModel';
import { type PromptLibrary } from '../prompts/PromptLibrary';
import { sourceLabel } from '../prompts/presentation';
import { PROMPT_VARIABLES } from '../prompts/variables';
import { type Logger } from '../util/logger';
import { type Prompter } from './Prompter';

const VIEW_TYPE = 'sunbeam.promptLibraryEditor';
const NEW = 'new';

export interface PromptLibraryEditorsDeps {
  library: PromptLibrary;
  /** Harnesses an override can be written for. */
  harnesses(): { id: string; name: string }[];
  prompter(): Prompter;
  extensionUri: vscode.Uri;
  log: Logger;
  testMode?: boolean | undefined;
}

const isString = (v: unknown): v is string => typeof v === 'string';

/** A test message without its sequence number (distributes over the union). */
type WithoutSeq<M> = M extends { seq: number } ? Omit<M, 'seq'> : never;
type TestMessage = WithoutSeq<LibraryEditorHostMessage>;

function parseFields(raw: unknown): LibraryEditorFields | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const f = raw as Record<string, unknown>;
  const overrides = f['overrides'];
  if (
    !isString(f['name']) ||
    !isString(f['description']) ||
    !isString(f['body']) ||
    typeof overrides !== 'object' ||
    overrides === null ||
    !Object.values(overrides).every(isString)
  )
    return undefined;
  return {
    name: f['name'],
    description: f['description'],
    body: f['body'],
    overrides: { ...(overrides as Record<string, string>) },
  };
}

/** Checks a message from the editor webview (untrusted input). */
function parseLibraryEditorMessage(raw: unknown): LibraryEditorWebviewMessage | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const m = raw as Record<string, unknown>;
  switch (m['type']) {
    case 'ready':
    case 'cancel':
    case 'reset':
      return { type: m['type'] };
    case 'save': {
      const fields = parseFields(m['fields']);
      const target = m['target'];
      if (!fields) return undefined;
      return {
        type: 'save',
        fields,
        ...(target === 'user' || target === 'workspace' ? { target } : {}),
      };
    }
    case 'testAck':
      return typeof m['seq'] === 'number' ? { type: 'testAck', seq: m['seq'] } : undefined;
    case 'rendered': {
      const strings = (v: unknown) => (Array.isArray(v) ? v.filter(isString) : []);
      const reset = m['reset'];
      return {
        type: 'rendered',
        name: isString(m['name']) ? m['name'] : '',
        description: isString(m['description']) ? m['description'] : '',
        tabs: strings(m['tabs']),
        activeTab: isString(m['activeTab']) ? m['activeTab'] : '',
        body: isString(m['body']) ? m['body'] : '',
        error: isString(m['error']) ? m['error'] : '',
        reset:
          typeof reset === 'object' && reset !== null
            ? { disabled: (reset as Record<string, unknown>)['disabled'] === true }
            : undefined,
        targetShown: m['targetShown'] === true,
        untitledButtons: strings(m['untitledButtons']),
      };
    }
    default:
      return undefined;
  }
}

function editorHtml(webview: vscode.Webview, dist: vscode.Uri, nonce: string): string {
  const script = webview.asWebviewUri(vscode.Uri.joinPath(dist, 'promptLibrary.js'));
  const style = webview.asWebviewUri(vscode.Uri.joinPath(dist, 'promptLibrary.css'));
  const csp = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    // CodeMirror adds its styles as constructable style sheets, or a <style> element with this nonce.
    `style-src ${webview.cspSource} 'nonce-${nonce}'`,
    `font-src ${webview.cspSource}`,
  ].join('; ');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" nonce="${nonce}" href="${style.toString()}">
<title>Prompt</title>
</head>
<body>
<script nonce="${nonce}" src="${script.toString()}"></script>
</body>
</html>`;
}

/** A prompt proposed by an agent through the Sunbeam MCP server (#158), shown prefilled for the user to review. */
interface Proposal {
  fields: LibraryEditorFields;
  target: LibraryEditorTarget;
  settle(outcome: ProposalOutcome): void;
}

class EditorPanel {
  ready = false;
  rendered: RenderedLibraryEditor | undefined;
  proposal: Proposal | undefined;
  /** A Save still writing the prompt: closing the editor meanwhile must not report the proposal cancelled. */
  saving: Promise<ProposalOutcome> | undefined;
  /** #133: Save is asking whether a repository prompt may hide this one; a second Save meanwhile is ignored. */
  confirming = false;
  /** The panel was closed; a confirmation answered afterwards saves nothing. */
  closed = false;
  private readonly testMessages = new Map<number, LibraryEditorHostMessage>();
  private testSeq = 0;

  constructor(
    /** The prompt's id, or `new`. */
    public key: string,
    readonly panel: vscode.WebviewPanel,
  ) {}

  post(message: LibraryEditorHostMessage): void {
    if (this.ready) void this.panel.webview.postMessage(message);
  }

  flushTests(): void {
    for (const m of this.testMessages.values()) this.post(m);
  }

  sendTest(message: TestMessage): void {
    const full = { ...message, seq: ++this.testSeq } as LibraryEditorHostMessage & { seq: number };
    this.testMessages.set(full.seq, full);
    this.post(full);
  }

  acknowledged(seq: number): void {
    this.testMessages.delete(seq);
  }
}

export class PromptLibraryEditors implements vscode.Disposable {
  private readonly panels = new Map<string, EditorPanel>();

  constructor(private readonly deps: PromptLibraryEditorsDeps) {}

  /** Opens the editor for prompt `id` (a new prompt without one), or reveals the open one. */
  open(id?: string): void {
    const key = id ?? NEW;
    const open = this.panels.get(key);
    if (open) {
      open.panel.reveal(undefined, false);
      return;
    }
    const prompt = id === undefined ? undefined : this.deps.library.get(id);
    if (id !== undefined && !prompt) {
      void vscode.window.showWarningMessage('That prompt no longer exists.');
      return;
    }
    this.create(key, prompt?.name);
  }

  /**
   * #158: opens the editor prefilled with an agent's proposal for prompt `id` (a new prompt without one) and
   * resolves when the user saves it or closes the editor. Nothing is written until the user clicks Save. An editor
   * already open for that prompt is left alone (`busy`), so the user's unsaved edits are never replaced.
   */
  propose(
    id: string | undefined,
    fields: LibraryEditorFields,
    target: LibraryEditorTarget = 'user',
  ): Promise<ProposalOutcome> {
    const key = id ?? NEW;
    if (this.panels.has(key)) return Promise.resolve({ outcome: 'busy' });
    if (id !== undefined && !this.deps.library.get(id))
      return Promise.reject(new Error(`No prompt with id "${id}".`));
    return new Promise((resolve) => {
      let settled = false;
      const editor = this.create(key, fields.name || undefined);
      editor.proposal = {
        fields,
        target,
        settle: (outcome) => {
          if (settled) return;
          settled = true;
          resolve(outcome);
        },
      };
    });
  }

  private create(key: string, name: string | undefined): EditorPanel {
    const dist = vscode.Uri.joinPath(this.deps.extensionUri, 'dist');
    const panel = vscode.window.createWebviewPanel(
      VIEW_TYPE,
      key !== NEW && name ? `Prompt: ${name}` : 'New Prompt',
      { viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [dist] },
    );
    panel.webview.html = editorHtml(panel.webview, dist, randomBytes(16).toString('base64'));
    const editor = new EditorPanel(key, panel);
    this.panels.set(key, editor);
    const subscription = panel.webview.onDidReceiveMessage((raw: unknown) => {
      const msg = parseLibraryEditorMessage(raw);
      if (!msg) {
        this.deps.log.warn('Ignored an invalid Prompt Library editor message');
        return;
      }
      void this.handle(editor, msg).catch((err: unknown) => {
        editor.post({ type: 'error', message: err instanceof Error ? err.message : String(err) });
      });
    });
    panel.onDidDispose(() => {
      subscription.dispose();
      if (this.panels.get(editor.key) === editor) this.panels.delete(editor.key);
      // Nothing more goes to the webview (a Save failing after the close would post its error).
      editor.ready = false;
      editor.closed = true;
      const proposal = editor.proposal;
      if (!proposal) return;
      // Closed while a Save is writing (#158 review): the write decides, so the agent hears "saved" when it was.
      if (editor.saving)
        void editor.saving.then(
          (outcome) => {
            proposal.settle(outcome);
          },
          () => {
            proposal.settle({ outcome: 'cancelled' });
          },
        );
      else proposal.settle({ outcome: 'cancelled' });
    });
    return editor;
  }

  private init(editor: EditorPanel): LibraryEditorInit | undefined {
    const init = this.initFor(editor.key);
    const proposal = editor.proposal;
    if (!init || !proposal) return init;
    // The agent's draft replaces the stored fields; its target is offered first.
    const targets = [...init.targets].sort(
      (a, b) => Number(b.value === proposal.target) - Number(a.value === proposal.target),
    );
    return { ...init, fields: { ...proposal.fields }, targets };
  }

  private initFor(key: string): LibraryEditorInit | undefined {
    const { library } = this.deps;
    const variables = PROMPT_VARIABLES.map((v) => ({ name: v.name, description: v.description }));
    const harnesses = this.deps.harnesses();
    if (key === NEW) {
      const targets: LibraryEditorInit['targets'] = [
        { value: 'user', label: 'User (all workspaces, synced)' },
      ];
      if (library.workspaceDir())
        targets.push({
          value: 'workspace',
          label: 'Repository (.sunbeam/prompts, shared via git)',
        });
      return {
        fields: { name: '', description: '', body: '', overrides: {} },
        source: 'New prompt',
        required: false,
        builtin: false,
        edited: false,
        targets,
        harnesses,
        variables,
      };
    }
    const p = library.get(key);
    if (!p) return undefined;
    return {
      id: p.id,
      fields: {
        name: p.name,
        description: p.description,
        body: p.body,
        overrides: { ...p.overrides },
      },
      source: `${sourceLabel(p)}${p.file ? ` · ${vscode.workspace.asRelativePath(p.file)}` : ''}`,
      required: p.required,
      builtin: p.source === 'builtin',
      edited: p.edited,
      targets: [],
      // Harnesses no longer configured keep their overrides (shown by id).
      harnesses,
      variables,
    };
  }

  private async handle(editor: EditorPanel, msg: LibraryEditorWebviewMessage): Promise<void> {
    const { library } = this.deps;
    switch (msg.type) {
      case 'ready': {
        editor.ready = true;
        const init = this.init(editor);
        if (!init) {
          editor.panel.dispose();
          return;
        }
        editor.post({ type: 'init', init, testMode: this.deps.testMode === true });
        editor.flushTests();
        return;
      }
      case 'save': {
        // A second Save while one asks or writes would check the name against a library without the first.
        if (editor.confirming || editor.saving) return;
        const id = editor.key === NEW ? undefined : editor.key;
        const existing = id === undefined ? undefined : library.get(id);
        const target: LibraryEditorTarget =
          existing?.source === 'workspace' || (!existing && msg.target === 'workspace')
            ? 'workspace'
            : 'user';
        const problem =
          nameError(library.current(), msg.fields.name, target, id) ??
          (msg.fields.body.trim() ? undefined : 'Enter the prompt.');
        if (problem) {
          editor.post({ type: 'error', message: problem });
          return;
        }
        // #133: a repository prompt of that name would hide this one here; save only when the user agrees.
        const replacement = repositoryReplacement(library.current(), msg.fields.name, target, id);
        if (replacement) {
          editor.confirming = true;
          let ok: boolean;
          try {
            ok = await this.deps
              .prompter()
              .confirm(
                `The repository prompt "${replacement.name}" replaces this prompt in this workspace.`,
                'Your prompt is saved and used in other workspaces, but here the prompt from .sunbeam/prompts is used instead. Save anyway?',
                'Save',
              );
          } finally {
            editor.confirming = false;
          }
          if (!ok || editor.closed) return;
          // The library may have changed while the user was asked (a reload, another editor's save).
          const now = nameError(library.current(), msg.fields.name, target, id);
          if (now) {
            editor.post({ type: 'error', message: now });
            return;
          }
        }
        const name = msg.fields.name.trim();
        const saving = library
          .save(id, { ...msg.fields, name, description: msg.fields.description.trim() }, target)
          .then((savedId): ProposalOutcome => ({ outcome: 'saved', id: savedId, name }));
        editor.saving = saving;
        let outcome: ProposalOutcome;
        try {
          outcome = await saving;
        } finally {
          editor.saving = undefined;
        }
        editor.proposal?.settle(outcome);
        editor.panel.dispose();
        return;
      }
      case 'reset': {
        const p = library.get(editor.key);
        if (p?.source !== 'builtin' || !p.edited) return;
        const ok = await this.deps
          .prompter()
          .confirm(
            `Reset "${p.name}" to its default?`,
            "Your changes to this prompt are lost; Sunbeam's default text is used again.",
            'Reset',
          );
        if (!ok) return;
        await library.reset(p.id);
        const init = this.initFor(editor.key);
        if (init) editor.post({ type: 'init', init, testMode: this.deps.testMode === true });
        editor.panel.title = `Prompt: ${init?.fields.name ?? p.name}`;
        return;
      }
      case 'cancel':
        editor.panel.dispose();
        return;
      case 'testAck':
        editor.acknowledged(msg.seq);
        return;
      case 'rendered':
        if (this.deps.testMode) {
          const { type: _type, ...rendered } = msg;
          editor.rendered = rendered;
        }
        return;
    }
  }

  // ---------------- test seams ----------------

  isOpen(id?: string): boolean {
    return this.panels.has(id ?? NEW);
  }

  rendered(id?: string): RenderedLibraryEditor | undefined {
    return this.panels.get(id ?? NEW)?.rendered;
  }

  test(id: string | undefined, message: TestMessage): void {
    this.panels.get(id ?? NEW)?.sendTest(message);
  }

  dispose(): void {
    for (const p of [...this.panels.values()]) p.panel.dispose();
    this.panels.clear();
  }
}
