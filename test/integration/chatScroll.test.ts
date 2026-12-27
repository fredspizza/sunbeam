/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { type RenderedChat } from '../../src/chat/ChatPanels';
import { type SunbeamApi } from '../../src/extension';
import { waitFor } from '../support/fakes';
import { mockLaunch } from '../support/mockAgent';

const EXTENSION_ID = 'soliscode.sunbeam';

/** #30: tool calls start collapsed; the transcript follows new content while it is at the bottom. */
suite('Chat view, collapsed tool calls and following new content (integration)', function () {
  // #39: room for every wait below to use its whole deadline on a slow run, so a failure names the wait.
  this.timeout(120_000);
  let api: SunbeamApi;
  let workspace: string;
  let sessionId: string;
  let turns = 0;
  const config = () => vscode.workspace.getConfiguration('sunbeam');
  const rendered = () => api.chat.rendered(sessionId);
  // Settled: a report taken after the items got their real heights (until then, `content-visibility`
  // sizes a new item at its placeholder height, so a report right after an update can be short).
  const followed = (r: RenderedChat) => r.scroll.overflows && r.scroll.atBottom;
  const tool = (title: string) =>
    rendered()?.items.find((i) => i.kind === 'tool' && i.text.includes(title));

  /** Sends a prompt and records every report until the turn has ended and the view has settled. */
  async function turn(settled: (r: RenderedChat) => boolean): Promise<RenderedChat[]> {
    const reports: RenderedChat[] = [];
    let last: RenderedChat | undefined;
    const watch = setInterval(() => {
      const r = rendered();
      if (r && r !== last) reports.push((last = r));
    }, 10);
    try {
      const done = ++turns;
      api.chat.testInput(sessionId, `turn ${done}`);
      api.chat.testClick(sessionId, '.send');
      await waitFor(
        () =>
          (rendered()?.items.filter((i) => i.text.includes('End of the reply.')).length ?? 0) ===
          done,
        15_000,
        `turn ${done} finished`,
      );
      await waitFor(() => api.store.get(sessionId)?.state === 'idle', 10_000, 'idle');
      await waitFor(() => settled(rendered()!), 15_000, `turn ${done} settled`);
    } finally {
      clearInterval(watch);
    }
    return reports;
  }

  /**
   * Scrolls, then waits for a report that shows the new position and pin state. #39: not just any new report; one
   * already on its way (a resize settling) can still show the old position.
   */
  async function scroll(to: 'top' | 'bottom'): Promise<void> {
    const there = (r: RenderedChat) =>
      to === 'top'
        ? r.scroll.scrollTop === 0 && !r.scroll.pinned
        : r.scroll.atBottom && r.scroll.pinned;
    api.chat.testScroll(sessionId, to);
    await waitFor(
      () => {
        const r = rendered();
        return !!r && there(r);
      },
      15_000,
      to === 'top'
        ? 'scrolled to the top, no longer following'
        : 'scrolled to the bottom, following',
    );
  }

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    api.setInteractionBroker(undefined);
    const launch = mockLaunch('chat-scroll');
    await config().update(
      'harnesses',
      [
        {
          id: 'mock-chat-scroll',
          displayName: 'Mock chat scroll',
          command: launch.command,
          args: launch.args,
          env: launch.env,
        },
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(() => !!api.registry.get('mock-chat-scroll'), 5000, 'scroll harness');
    sessionId = (await api.sessions.startSession('mock-chat-scroll', workspace)).id;
    api.chat.open(sessionId);
    await waitFor(() => rendered()?.composerEnabled === true, 10_000, 'composer ready');
  });

  suiteTeardown(async () => {
    for (const s of api.store.topLevel()) if (s.connected) await api.sessions.close(s.id);
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  test('at the bottom, the view follows streamed content; tool calls start collapsed', async () => {
    const reports = await turn(followed);
    const final = rendered()!;
    assert.ok(final.scroll.overflows, 'the transcript is taller than the view');
    assert.ok(final.scroll.pinned, 'still following');

    // Followed while streaming: the position kept moving down, ending each report at the bottom.
    const overflowing = reports.filter((r) => r.scroll.overflows);
    const tops = new Set(overflowing.map((r) => r.scroll.scrollTop));
    assert.ok(tops.size >= 3, `scrolled along (${[...tops].join(', ')})`);
    const behind = overflowing.filter((r) => !r.scroll.atBottom);
    assert.ok(
      behind.length <= overflowing.length / 4,
      `at the bottom in most reports (${behind.length} of ${overflowing.length} behind)`,
    );

    // Collapsed whatever their state: an in-progress call (seen while streaming) and one with a diff.
    const running = reports
      .map((r) => r.items.find((i) => i.text.includes('Run build')))
      .find((i) => i?.status === 'in_progress');
    assert.equal(running?.expanded, false, 'in-progress tool call collapsed');
    assert.equal(tool('Edit scroll.txt')?.expanded, false, 'tool call with a diff collapsed');
    assert.equal(tool('Run build')?.expanded, false, 'completed tool call collapsed');
  });

  test('a collapsed tool call takes one line; opened, it shows the whole title', async () => {
    // Shown tool calls fold into a line per run (#233): open the runs so the cards are laid out.
    const lines = () => rendered()?.toolGroups ?? [];
    for (const g of lines())
      if (!g.expanded) api.chat.testClick(sessionId, `.tool-group[data-group="${g.before}"]`);
    await waitFor(() => lines().every((g) => g.expanded), 15_000, 'runs opened');
    // Opening a long run stops following the bottom (#118): follow it again for the next tests.
    await scroll('bottom');
    const long = () => tool('--mode production');
    const collapsed = long();
    assert.ok(collapsed, 'long command rendered');
    assert.equal(collapsed.expanded, false);
    assert.equal(collapsed.oneLine, true, 'collapsed: one line');
    assert.match(collapsed.text, /third line of the command/, 'the whole title is still there');
    // A short title stays on one line too.
    assert.equal(tool('Run build')?.oneLine, true);

    api.chat.testClick(sessionId, `[data-id=${JSON.stringify(collapsed.id)}] summary`);
    await waitFor(() => long()?.expanded === true, 15_000, 'opened');
    assert.equal(long()?.oneLine, false, 'opened: the full, multi-line title');
  });

  test('an opened tool call stays open through updates', async () => {
    api.chat.testClick(
      sessionId,
      `[data-id=${JSON.stringify(tool('Edit scroll.txt')!.id)}] summary`,
    );
    await waitFor(() => tool('Edit scroll.txt')?.expanded === true, 15_000, 'opened');
    await turn(followed);
    assert.equal(tool('Edit scroll.txt')?.expanded, true, 'still open after another turn');
  });

  test('scrolled up, new content does not move the view; back at the bottom it follows again', async () => {
    await scroll('top');
    assert.equal(rendered()!.scroll.pinned, false, 'scrolling up stops following');
    await turn((r) => !r.scroll.pinned);
    const up = rendered()!.scroll;
    assert.equal(up.scrollTop, 0, 'the view stayed at the top');
    assert.equal(up.atBottom, false);

    await scroll('bottom');
    assert.equal(rendered()!.scroll.pinned, true, 'the bottom resumes following');
    await turn(followed);
    assert.equal(rendered()!.scroll.pinned, true, 'followed the new turn');
  });
});
