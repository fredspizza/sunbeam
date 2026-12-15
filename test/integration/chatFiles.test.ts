import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as vscode from 'vscode';
import { type SunbeamApi } from '../../src/extension';
import { waitFor } from '../support/fakes';
import { mockLaunch } from '../support/mockAgent';
import { solidPng } from '../support/png';
import { ScriptedPrompter } from '../support/prompter';

const EXTENSION_ID = 'soliscode.sunbeam';
const HARNESS = 'mock-files';

/**
 * #187: files an agent returns are file cards in its message, at their place in the text, and `send_file` posts
 * cards after its tool call. Preview, Open, Save As and Copy Path work; files outside the session's folders ask
 * once per item and path (#210) before they open; http(s) links are never fetched.
 */
suite('Chat file cards (integration, #187)', function () {
  this.timeout(90_000);
  let api: SunbeamApi;
  let workspace: string;
  let fixture: string;
  let tmp: string;
  const prompter = new ScriptedPrompter();
  const config = () => vscode.workspace.getConfiguration('sunbeam');
  const rendered = (id: string) => api.chat.rendered(id);
  const cards = (id: string) => rendered(id)?.fileCards ?? [];
  const card = (id: string, name: string) => cards(id).find((c) => c.name === name);
  /** Clicks a card's action; the chat comes back first (opening a file covers it, and hidden chats get no clicks). */
  const click = async (id: string, name: string, action: string) => {
    api.chat.open(id);
    await waitFor(() => card(id, name) !== undefined, 10_000, `chat shown again for ${name}`);
    api.chat.testClick(id, `.file-card[data-file-name="${name}"] [data-action="file-${action}"]`);
  };
  const tabs = () =>
    vscode.window.tabGroups.all
      .flatMap((g) => g.tabs)
      .map((t) => ({ label: t.label, input: t.input }));
  /** `waitFor` with an asynchronous check. */
  async function waitForAsync(check: () => Promise<boolean>, what: string): Promise<void> {
    const start = Date.now();
    while (!(await check())) {
      if (Date.now() - start > 10_000) throw new Error(`Timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  const tabFor = (file: string) =>
    tabs().some((t) => (t.input as { uri?: vscode.Uri } | undefined)?.uri?.fsPath === file);

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    api.setInteractionBroker(undefined);
    api.setPrompter(prompter);
    workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    fixture = path.join(workspace, 'files-fixture');
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-files-test-'));
    await fs.mkdir(fixture, { recursive: true });
    await fs.writeFile(path.join(fixture, 'report.md'), '# Report\n');
    const launch = mockLaunch('files-v1');
    await config().update(
      'harnesses',
      [
        {
          id: HARNESS,
          displayName: 'Mock files',
          command: launch.command,
          args: launch.args,
          env: launch.env,
        },
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(() => !!api.registry.get(HARNESS), 5000, 'harness');
  });

  suiteTeardown(async () => {
    for (const s of api.store.topLevel()) if (s.connected) await api.sessions.close(s.id);
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await fs.rm(fixture, { recursive: true, force: true });
    await fs.rm(tmp, { recursive: true, force: true });
  });

  test('cards in the message and from send_file, with their actions', async () => {
    prompter.reset();
    const shot = path.join(tmp, 'shot.png');
    await fs.writeFile(shot, Buffer.from(solidPng(1, 1), 'base64'));
    const id = (await api.sessions.startSession(HARNESS, workspace)).id;
    api.chat.open(id);
    await waitFor(() => rendered(id)?.composerEnabled === true, 10_000, 'composer ready');
    await api.sessions.prompt(
      id,
      JSON.stringify({
        name: 'send_file',
        arguments: { paths: [shot], caption: 'The screenshot' },
      }),
    );
    await waitFor(() => cards(id).length === 7, 10_000, 'seven file cards');

    // send_file's card comes first (after its tool call), then the message's cards in text order.
    assert.deepEqual(
      cards(id).map((c) => [c.name, c.source]),
      [
        ['shot.png', 'file'],
        ['report.md', 'file'],
        ['notes.md', 'embedded'],
        ['spec.pdf', 'remote'],
        ['gone.txt', 'file'],
        ['remote.png', 'link'],
        ['away.txt', 'file'],
      ],
    );
    const node = api.store.getSession(id)!;
    const kinds = node.transcript.map((t) => t.kind);
    assert.equal(
      kinds.indexOf('files'),
      kinds.indexOf('toolCall') + 1,
      'right after the tool call',
    );
    assert.deepEqual(card(id, 'shot.png')?.flags, ['Outside session folders']);
    assert.equal(card(id, 'shot.png')?.thumbnail, false, 'no thumbnail outside the folders');
    await waitFor(
      () => card(id, 'gone.txt')?.flags.includes('Missing') === true,
      10_000,
      'missing',
    );
    assert.deepEqual(card(id, 'gone.txt')?.actions, ['file-copyPath']);
    // #209: a file URI naming a host is a link to copy, never looked at; a file outside the folders is not checked
    // until the user acts on it.
    assert.deepEqual(card(id, 'remote.png')?.actions, ['file-copyPath']);
    assert.deepEqual(card(id, 'away.txt')?.flags, ['Outside session folders']);
    assert.deepEqual(card(id, 'spec.pdf')?.actions, ['file-open', 'file-copyPath']);
    assert.deepEqual(card(id, 'notes.md')?.actions, [
      'file-preview',
      'file-open',
      'file-openSide',
      'file-saveAs',
    ]);
    assert.deepEqual(rendered(id)?.untitledButtons, []);

    // Preview opens the Markdown preview; Open opens the file in an editor.
    const report = path.join(fixture, 'report.md');
    await click(id, 'report.md', 'preview');
    await waitFor(
      () => tabs().some((t) => t.label.includes('Preview report.md')),
      10_000,
      'preview',
    );
    await click(id, 'report.md', 'open');
    await waitFor(() => tabFor(report), 10_000, 'report opened');

    // Copy Path: the local path, and the link itself for an http(s) link (never fetched).
    await click(id, 'report.md', 'copyPath');
    await waitForAsync(
      async () => (await vscode.env.clipboard.readText()) === report,
      'path copied',
    );
    await click(id, 'spec.pdf', 'copyPath');
    await waitForAsync(
      async () => (await vscode.env.clipboard.readText()) === 'https://example.com/spec.pdf',
      'link copied',
    );

    // Save As writes the embedded content where the user chose.
    const saved = path.join(tmp, 'saved-notes.md');
    prompter.saveFileValue = saved;
    await click(id, 'notes.md', 'saveAs');
    await waitForAsync(
      async () => (await fs.readFile(saved, 'utf8').catch(() => '')) === '# Notes\n',
      'saved',
    );
    assert.equal(prompter.saveDialogs[0]?.defaultPath, path.join(workspace, 'notes.md'));

    // Outside the folders: asked first; a no opens nothing, a yes is remembered for the item and path (#210).
    prompter.confirmAnswer = false;
    await click(id, 'shot.png', 'open');
    await waitFor(() => prompter.confirms.length === 1, 10_000, 'asked');
    assert.match(prompter.confirms[0]!.message, /outside this session's folders/);
    assert.equal(tabFor(shot), false);
    prompter.confirmAnswer = true;
    await click(id, 'shot.png', 'open');
    await waitFor(() => tabFor(shot), 10_000, 'opened after yes');
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await click(id, 'shot.png', 'preview');
    await waitFor(() => tabFor(shot), 10_000, 'opened again');
    assert.equal(prompter.confirms.length, 2, 'asked once per file after a yes');

    // #209: once the user opens a file outside the folders, its card is checked and shows Missing.
    api.chat.open(id);
    await waitFor(() => card(id, 'away.txt') !== undefined, 10_000, 'chat shown again');
    assert.equal(card(id, 'away.txt')?.flags.includes('Missing'), false, 'not checked before');
    await click(id, 'away.txt', 'open');
    await waitFor(() => prompter.confirms.length === 3, 10_000, 'asked for away.txt');
    api.chat.open(id);
    await waitFor(
      () => card(id, 'away.txt')?.flags.includes('Missing') === true,
      10_000,
      'checked after the user acted',
    );
  });

  test('send_file shows images, Markdown and text inline without a click (#241)', async () => {
    prompter.reset();
    const lines = (prefix: string) =>
      Array.from({ length: 30 }, (_, i) => `${prefix} ${String(i + 1)}`).join('\n');
    const shot = path.join(fixture, 'mockup.png');
    const plan = path.join(fixture, 'plan.md');
    const code = path.join(fixture, 'main.ts');
    await fs.writeFile(shot, Buffer.from(solidPng(40, 20), 'base64'));
    await fs.writeFile(plan, `# The plan\n\n${lines('- step')}\n`);
    await fs.writeFile(code, `${lines('// line')}\n`);
    const id = (await api.sessions.startSession(HARNESS, workspace)).id;
    api.chat.open(id);
    await waitFor(() => rendered(id)?.composerEnabled === true, 10_000, 'composer ready');
    await api.sessions.prompt(
      id,
      JSON.stringify({ name: 'send_file', arguments: { paths: [shot, plan, code] } }),
    );
    await waitFor(
      () =>
        card(id, 'mockup.png')?.preview === 'image' &&
        card(id, 'plan.md')?.preview === 'markdown' &&
        card(id, 'main.ts')?.preview === 'text',
      10_000,
      'previews shown',
    );
    // Stacked in the order sent, each with its own preview and the usual actions.
    assert.deepEqual(
      cards(id)
        .slice(0, 3)
        .map((c) => c.name),
      ['mockup.png', 'plan.md', 'main.ts'],
    );
    assert.equal(card(id, 'mockup.png')?.thumbnail, true);
    assert.ok(card(id, 'plan.md')?.previewText?.includes('The plan'), 'Markdown rendered');
    assert.equal(card(id, 'plan.md')?.previewMore, true, 'long Markdown is capped');
    assert.ok(card(id, 'plan.md')?.actions.includes('file-preview'));
    const text = () => card(id, 'main.ts')?.previewText ?? '';
    assert.ok(text().includes('// line 20'));
    assert.ok(!text().includes('// line 21'), 'the first 20 lines only');
    // A message's file card (not send_file) keeps the #187 card.
    assert.equal(card(id, 'report.md')?.preview, undefined);

    // Show more shows the rest.
    api.chat.testClick(
      id,
      '.file-card[data-file-name="main.ts"] [data-action="file-preview-more"]',
    );
    await waitFor(() => text().includes('// line 30'), 10_000, 'all lines after Show more');
  });
});
