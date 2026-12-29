/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { type SunbeamApi } from '../../src/extension';
import { waitFor } from '../support/fakes';
import { mockLaunch } from '../support/mockAgent';

const EXTENSION_ID = 'soliscode.sunbeam';

suite('Chat view, rich Markdown (integration, #69)', function () {
  this.timeout(60_000);
  let api: SunbeamApi;
  let workspace: string;
  let sessionId: string;
  const config = () => vscode.workspace.getConfiguration('sunbeam');
  const rendered = () => api.chat.rendered(sessionId);
  const markdown = () => rendered()?.markdown;
  const agentText = () =>
    rendered()
      ?.items.filter((i) => i.kind === 'agent')
      .map((i) => i.text)
      .join('\n') ?? '';

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    api.setInteractionBroker(undefined);
    const launch = mockLaunch('chat-markdown');
    await config().update(
      'harnesses',
      [
        {
          id: 'mock-markdown',
          displayName: 'Mock Markdown',
          command: launch.command,
          args: launch.args,
          env: launch.env,
        },
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(() => !!api.registry.get('mock-markdown'), 5000, 'markdown harness');
    sessionId = (await api.sessions.startSession('mock-markdown', workspace)).id;
    api.chat.open(sessionId);
    await waitFor(() => rendered()?.composerEnabled === true, 10_000, 'composer ready');
    api.chat.testInput(sessionId, 'show me');
    await waitFor(() => rendered() !== undefined, 10_000, 'chat rendered');
    api.chat.testClick(sessionId, '.send');
    await waitFor(() => agentText().includes('this is not a diagram'), 10_000, 'reply rendered');
  });

  suiteTeardown(async () => {
    for (const s of api.store.topLevel()) if (s.connected) await api.sessions.close(s.id);
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  test('code blocks with a language are highlighted in theme colors', () => {
    assert.equal(markdown()?.highlightedBlocks, 1);
    assert.equal(markdown()?.keywordColored, true);
  });

  test('LaTeX renders as laid-out MathML; prices stay text', () => {
    assert.equal(markdown()?.formulas, 3, 'two inline, one display');
    assert.equal(markdown()?.formulasLaidOut, 3);
    assert.match(agentText(), /It costs \$5 and \$10\./);
  });

  test('a Mermaid fence renders as a styled diagram; an invalid one stays code', async () => {
    await waitFor(() => markdown()?.diagrams === 1, 20_000, 'diagram rendered');
    assert.equal(markdown()?.diagramsStyled, 1, "Mermaid's CSS applies in the shadow root");
    assert.equal(markdown()?.mermaidSources, 1, 'the invalid fence is kept as code');
  });

  /** Clicks a copy button and returns what landed on the clipboard. */
  async function copyVia(selector: string): Promise<string> {
    await vscode.env.clipboard.writeText('');
    api.chat.testClick(sessionId, selector);
    let copied = '';
    const start = Date.now();
    while (!copied && Date.now() - start < 5000) {
      await new Promise((r) => setTimeout(r, 50));
      copied = await vscode.env.clipboard.readText();
    }
    return copied;
  }

  test('copying a diagram or display math copies its source', async () => {
    assert.equal(
      await copyVia('.mermaid-diagram .copy'),
      'graph TD\n  A[Start] --> B{Ok?}\n  B -->|yes| C[Done]',
    );
    assert.equal(
      await copyVia('.math-display .copy'),
      '$$\n\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}\n$$',
    );
  });

  test('copying a selection keeps its line breaks, with formulas and diagrams as source', () => {
    const copied = markdown()?.selectionCopy ?? '';
    assert.match(copied, /^Here is the fix:\n+const answer: number = 42; \/\/ the answer\n+Energy/);
    assert.match(
      copied,
      /Energy is \$E = mc\^2\$ and \$a\^2 \+ b\^2 = c\^2\$\. It costs \$5 and \$10\.\n+/,
    );
    assert.match(
      copied,
      /\n\$\$\n\\sum_\{i=1\}\^\{n\} i = \\frac\{n\(n\+1\)\}\{2\}\n\$\$\n+graph TD\n {2}A\[Start\] --> B\{Ok\?\}\n/,
    );
    assert.match(copied, /\n+this is not a diagram\s*$/);
  });

  test('no script, fetch or font is blocked by the CSP, and nothing is fetched remotely', () => {
    // Parsing SVG markup (Mermaid's own DOMPurify pass, our DOMParser step) reports its `style` attributes
    // and elements as inline-style violations: inert documents inherit the page's CSP. Nothing there is
    // applied anyway; the live page's styles go through the CSSOM / nonce, which the diagram test checks.
    const others = (markdown()?.cspViolations ?? []).filter(
      (v) => !/^style-src-(attr|elem) inline /.test(v),
    );
    assert.deepEqual(others, []);
  });
});
