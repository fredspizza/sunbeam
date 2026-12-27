/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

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
/** A tiny valid WAV file (8 silent samples), the same as the scenario's ACP `audio` block (#188). */
const WAV_BASE64 =
  'UklGRjQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YRAAAAAAAAAAAAAAAAAAAAAAAAAA';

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
    // The scenario's `recording` link (#189 review): a video only its MIME type tells.
    await fs.writeFile(path.join(fixture, 'recording'), Buffer.from('a recording'));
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
    await waitFor(() => cards(id).length === 9, 10_000, 'nine file cards');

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
        ['recording', 'file'],
        ['audio.wav', 'embedded'],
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

  test('video cards: Open plays it in VS Code, Save As copies it, .mov opens in the default app (#189)', async () => {
    prompter.reset();
    const mp4 = path.join(fixture, 'run.mp4');
    const mov = path.join(fixture, 'run.mov');
    await fs.writeFile(mp4, Buffer.from('not really a video'));
    await fs.writeFile(mov, Buffer.from('not really a video either'));
    // #189 review: a video only its MIME type tells (the scenario's `recording` link, `video/mp4`), and symlinks.
    const recording = path.join(fixture, 'recording');
    const links = process.platform !== 'win32';
    const runnable = path.join(fixture, 'run.command');
    const alias = path.join(fixture, 'alias.mov');
    const fake = path.join(fixture, 'fake.mov');
    if (links) {
      await fs.rm(runnable, { force: true });
      await fs.rm(alias, { force: true });
      await fs.rm(fake, { force: true });
      await fs.symlink(mov, runnable);
      await fs.symlink(mov, alias);
      await fs.symlink(path.join(fixture, 'report.md'), fake);
    }
    const id = (await api.sessions.startSession(HARNESS, workspace)).id;
    api.chat.open(id);
    await waitFor(() => rendered(id)?.composerEnabled === true, 10_000, 'composer ready');
    await api.sessions.prompt(
      id,
      JSON.stringify({
        name: 'send_file',
        arguments: { paths: [mp4, mov, ...(links ? [runnable, alias, fake] : [])] },
      }),
    );
    await waitFor(() => card(id, 'run.mov') !== undefined, 10_000, 'video cards');
    // A card only: no inline player or preview; .mov adds Open in Default App.
    assert.equal(card(id, 'run.mp4')?.preview, undefined);
    assert.equal(card(id, 'run.mp4')?.thumbnail, false);
    assert.equal(card(id, 'run.mp4')?.actions.includes('file-openDefault'), false);
    assert.deepEqual(card(id, 'run.mov')?.actions.slice(0, 5), [
      'file-preview',
      'file-open',
      'file-openSide',
      'file-openDefault',
      'file-saveAs',
    ]);

    // Open: VS Code's built-in video preview.
    await click(id, 'run.mp4', 'open');
    await waitFor(() => tabFor(mp4), 10_000, 'video opened');
    const tab = vscode.window.tabGroups.all
      .flatMap((g) => g.tabs)
      .find((t) => (t.input as { uri?: vscode.Uri } | undefined)?.uri?.fsPath === mp4);
    assert.ok(tab?.input instanceof vscode.TabInputCustom);
    assert.equal(tab.input.viewType, 'vscode.videoPreview');

    // Save As copies the file where the user chose.
    const saved = path.join(tmp, 'saved-run.mp4');
    prompter.saveFileValue = saved;
    await click(id, 'run.mp4', 'saveAs');
    await waitForAsync(
      async () => (await fs.readFile(saved, 'utf8').catch(() => '')) === 'not really a video',
      'video saved',
    );

    // A video only its MIME type tells opens in the video preview too, not as a binary file (#189 review).
    await waitFor(() => card(id, 'recording') !== undefined, 10_000, 'recording card');
    await click(id, 'recording', 'open');
    await waitFor(() => tabFor(recording), 10_000, 'recording opened');
    const recordingTab = vscode.window.tabGroups.all
      .flatMap((g) => g.tabs)
      .find((t) => (t.input as { uri?: vscode.Uri } | undefined)?.uri?.fsPath === recording);
    assert.ok(recordingTab?.input instanceof vscode.TabInputCustom);
    assert.equal(recordingTab.input.viewType, 'vscode.videoPreview');

    // Open in Default App hands the resolved file to the system (recorded by the test prompter, never launched).
    const realMov = await fs.realpath(mov);
    await click(id, 'run.mov', 'openDefault');
    await waitFor(() => prompter.defaultAppFiles.length === 1, 10_000, 'default app');
    assert.deepEqual(prompter.defaultAppFiles, [realMov]);
    if (links) {
      // #189 review: the webview is untrusted. A forged Open in Default App for a symlink with a runnable name is
      // refused although it leads to a .mov; so is a .mov symlink to another file. A .mov alias opens its target.
      assert.equal(card(id, 'run.command')?.actions.includes('file-openDefault'), false);
      assert.equal(card(id, 'fake.mov')?.actions.includes('file-openDefault'), true);
      for (const name of ['run.command', 'fake.mov']) {
        const c = card(id, name)!;
        await api.chat.testReceive(id, {
          type: 'fileAction',
          itemId: c.itemId,
          index: c.index,
          ref: c.ref,
          action: 'openDefault',
        });
      }
      assert.deepEqual(prompter.defaultAppFiles, [realMov], 'nothing else handed to the system');
      await click(id, 'alias.mov', 'openDefault');
      await waitFor(() => prompter.defaultAppFiles.length === 2, 10_000, 'alias opened');
      assert.deepEqual(prompter.defaultAppFiles, [realMov, realMov], 'the target, not the link');
    }
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  test('audio cards play in the chat, open in VS Code and save through Save As (#188)', async () => {
    prompter.reset();
    const wav = Buffer.from(WAV_BASE64, 'base64');
    const mp3 = path.join(fixture, 'clip.mp3');
    const m4a = path.join(fixture, 'clip.m4a');
    const outside = path.join(tmp, 'away.mp3');
    await fs.writeFile(mp3, wav);
    await fs.writeFile(m4a, wav);
    await fs.writeFile(outside, wav);
    const id = (await api.sessions.startSession(HARNESS, workspace)).id;
    api.chat.open(id);
    await waitFor(() => rendered(id)?.composerEnabled === true, 10_000, 'composer ready');
    await api.sessions.prompt(
      id,
      JSON.stringify({ name: 'send_file', arguments: { paths: [mp3, m4a, outside] } }),
    );
    // The scenario's ACP `audio` block (embedded data) and the sent files inside the session's folder play inline.
    await waitFor(
      () => card(id, 'audio.wav')?.audio === true && card(id, 'clip.mp3')?.audio === true,
      10_000,
      'audio players',
    );
    await waitFor(() => card(id, 'clip.m4a')?.audio === true, 10_000, 'm4a player');
    assert.deepEqual(card(id, 'audio.wav')?.actions, [
      'file-preview',
      'file-open',
      'file-openSide',
      'file-saveAs',
    ]);
    // VS Code's audio preview does not play .m4a: it also opens in the default app.
    assert.equal(card(id, 'clip.mp3')?.actions.includes('file-openDefault'), false);
    assert.equal(card(id, 'clip.m4a')?.actions.includes('file-openDefault'), true);
    // Outside the session's folders nothing is read: no player until the user acts on it.
    assert.equal(card(id, 'away.mp3')?.audio, false);
    assert.deepEqual(card(id, 'away.mp3')?.flags, ['Outside session folders']);

    // Save As writes the embedded audio's bytes where the user chose.
    const saved = path.join(tmp, 'saved-audio.wav');
    prompter.saveFileValue = saved;
    await click(id, 'audio.wav', 'saveAs');
    await waitForAsync(
      async () => (await fs.readFile(saved).catch(() => Buffer.alloc(0))).equals(wav),
      'audio saved',
    );

    // Open plays embedded audio in VS Code's built-in audio preview (from its private temporary copy).
    await click(id, 'audio.wav', 'open');
    await waitFor(
      () =>
        vscode.window.tabGroups.all
          .flatMap((g) => g.tabs)
          .some(
            (t) =>
              t.input instanceof vscode.TabInputCustom &&
              t.input.viewType === 'vscode.audioPreview' &&
              path.basename(t.input.uri.fsPath) === 'audio.wav',
          ),
      10_000,
      'audio preview',
    );

    // Open on audio VS Code cannot play says so instead of showing the bytes in a text editor (#188 review).
    await click(id, 'clip.m4a', 'open');
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(tabFor(m4a), false, 'no editor for audio VS Code cannot play');

    // Open in Default App hands the .m4a to the system (recorded by the test prompter, never launched).
    await click(id, 'clip.m4a', 'openDefault');
    await waitFor(() => prompter.defaultAppFiles.length === 1, 10_000, 'default app');
    assert.deepEqual(prompter.defaultAppFiles, [await fs.realpath(m4a)]);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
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
  test('send_file shows an HTML file as a sanitized static preview (#243)', async () => {
    prompter.reset();
    const page = path.join(fixture, 'page.html');
    await fs.mkdir(path.join(fixture, 'img'), { recursive: true });
    await fs.writeFile(
      path.join(fixture, 'img', 'chart.png'),
      Buffer.from(solidPng(8, 8), 'base64'),
    );
    await fs.writeFile(
      page,
      `<!DOCTYPE html><html><head><title>T</title>
<meta http-equiv="refresh" content="0;url=https://example.invalid/">
<link rel="stylesheet" href="https://example.invalid/x.css">
<style>
@import url("https://example.invalid/i.css");
@font-face { font-family: X; src: url("https://example.invalid/f.woff"); }
body { color: rgb(1, 2, 3); }
.bg { background-image: url("https://example.invalid/bg.png"); }
.pin { position: fixed; top: 0; left: 0; }
html { contain: none !important; overflow: visible !important; position: fixed !important; inset: 0; z-index: 2147483647; }
:host { contain: none !important; overflow: visible !important; position: fixed !important; inset: 0; z-index: 2147483647 !important; }
.cover { position: fixed !important; inset: 0; width: 100vw; height: 100vh; background: red; }
.trick { background-image: url("data:,\\") url('data:"), url("https://example.invalid/t.png"), url("data:,')"); }
.nest { .x { color: red; } background-image: url("https://example.invalid/n.png"); }
.var { --u: u\\72l(https://example.invalid/v.png); background-image: var(--u); }
@scope (:host) { :scope { contain: none !important; overflow: visible !important; position: fixed !important; z-index: 2147483647 !important; } }
@scope { :scope { contain: none !important; overflow: visible !important; position: fixed !important; } }
@media all { @scope { :scope { overflow: visible !important; } } }
.short { background: var(--none, white) url("https://example.invalid/short.png"); }
@property --p { syntax: "*"; inherits: false; initial-value: url("https://example.invalid/p.png"); }
.prop { background-image: var(--p); }
</style>
<style media="print">body { color: rgb(7, 7, 7) !important; }</style>
<style type="text/plain">body { color: rgb(8, 8, 8) !important; }</style></head>
<body><h1>Quarterly report</h1>
<p class="pin" style="color: rgb(4, 5, 6); background: url(https://example.invalid/s.png)">Pinned</p>
<img src=" img/chart.png " alt="chart"><!-- <img src="img/chart.png"> --><img src="https://example.invalid/r.png" alt="remote">
<a href="https://example.invalid/" onclick="alert(1)">A link</a>
<script>document.title = 'ran'</script><div class="bg" onmouseover="alert(2)">bg</div>
<div class="cover"></div><div class="trick">t</div><div class="nest">n</div><div class="var">v</div>
<div class="short">s</div><div class="prop">p</div>
<div style="background: var(--none, white) url(https://example.invalid/si.png)">si</div>
<svg width="10" height="10"><rect width="10" height="10" fill="url(https://example.invalid/f.svg#p)"/><rect width="1" height="1" filter="url(#a) url(https://example.invalid/f.svg#b)"/><rect width="1" height="1" fill="url(#ok)"/><rect width="1" height="1" mask="image-set('https://example.invalid/m.png' 1x)"/></svg>
<form action="https://example.invalid/"><input name="q"></form>
<iframe src="https://example.invalid/"></iframe>
</body></html>`,
    );
    const id = (await api.sessions.startSession(HARNESS, workspace)).id;
    api.chat.open(id);
    await waitFor(() => rendered(id)?.composerEnabled === true, 10_000, 'composer ready');
    await api.sessions.prompt(
      id,
      JSON.stringify({ name: 'send_file', arguments: { paths: [page] } }),
    );
    const html = () => card(id, 'page.html')?.previewHtml ?? '';
    await waitFor(
      () => card(id, 'page.html')?.preview === 'html' && html().includes('src="data:image/png'),
      10_000,
      'HTML preview with its local image',
    );
    const preview = card(id, 'page.html');
    assert.ok(preview?.previewText?.includes('Quarterly report'), 'the page text');
    assert.ok(preview?.previewText?.includes('A link'), 'links keep their text');
    // The page's own styles apply (CSSOM in a shadow root), `body` matching the preview's root; print and non-CSS
    // `<style>` elements do not (#243 review).
    assert.equal(preview?.previewColor, 'rgb(1, 2, 3)');
    // Rules aimed at the host (`html`, `:host`, `!important`) and fixed positioning cannot cover the chat.
    assert.equal(preview.previewContained, true);
    assert.match(html(), /style="color: rgb\(4, 5, 6\);/, html());
    // Nothing that runs, loads or navigates is left.
    for (const gone of [
      '<script',
      'onclick',
      'onmouseover',
      'href',
      'example.invalid',
      '<form',
      '<input',
      '<iframe',
      '<meta',
      '<link',
    ])
      assert.ok(!html().includes(gone), `no ${gone}`);
    assert.equal((html().match(/<img /g) ?? []).length, 2);
    assert.ok(html().includes('fill="url(#ok)"'), 'local SVG references stay');
    assert.equal((html().match(/data-missing/g) ?? []).length, 1, 'the remote image is not loaded');
    // Nothing besides the inert parse's inline styles (see chatMarkdown) was blocked: nothing tried to load.
    const violations = (rendered(id)?.markdown?.cspViolations ?? []).filter(
      (v) => !/^style-src-(attr|elem) inline /.test(v),
    );
    assert.deepEqual(violations, []);
  });
});
