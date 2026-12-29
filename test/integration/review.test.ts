/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { findingFingerprint, parseReview } from '../../src/chat/reviewFindings';
import { type SunbeamApi } from '../../src/extension';
import { FINDING_FORMAT_INTRO } from '../../src/prompts/variables';
import { waitFor } from '../support/fakes';
import { commitFile, git } from '../support/gitRepo';
import { mockLaunch } from '../support/mockAgent';
import { ScriptedPrompter } from '../support/prompter';

const EXTENSION_ID = 'soliscode.sunbeam';
const OK = 'export function avg(xs: number[]): number {\n  return 0;\n}\n';
const BUGGY =
  'export function avg(xs: number[]): number {\n  let s = 0;\n  for (let i = 0; i <= xs.length; i++) s += xs[i];\n  return s / xs.length;\n}\n';

suite('Code review (integration, #82)', function () {
  this.timeout(60_000);
  let api: SunbeamApi;
  let base: string;
  let repo: string;
  let mainTip: string;
  let featureCommit: string;
  const prompter = new ScriptedPrompter();
  const config = () => vscode.workspace.getConfiguration('sunbeam');

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    api.setInteractionBroker(undefined);
    api.setPrompter(prompter);
    const harness = (id: string, scenario: string) => {
      const launch = mockLaunch(scenario);
      return { id, displayName: id, command: launch.command, args: launch.args, env: launch.env };
    };
    await config().update(
      'harnesses',
      [
        harness('mock-review-codex', 'review-codex'),
        harness('mock-review-plain', 'review-plain'),
        // #248: a committee lead that delegates over the built-in MCP server, a reviewer and one that cannot launch.
        harness('mock-committee-lead', 'committee-lead'),
        harness('mock-committee-a', 'temp-review'),
        {
          id: 'mock-committee-broken',
          displayName: 'Broken',
          command: '/nonexistent/sunbeam-agent',
        },
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(
      () => !!api.registry.get('mock-review-codex') && !!api.registry.get('mock-review-plain'),
      5000,
      'review harnesses',
    );
    // Inside the workspace folder (VS Code opens no repositories outside it through the API).
    const workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    await fs.mkdir(path.join(workspace, '.git-tests'), { recursive: true });
    base = await fs.realpath(await fs.mkdtemp(path.join(workspace, '.git-tests', 'review-')));
    repo = path.join(base, 'repo');
    await fs.mkdir(repo);
    git(repo, 'init', '-q', '-b', 'main');
    mainTip = commitFile(repo, 'math.ts', OK, 'base');
    git(repo, 'checkout', '-q', '-b', 'feature');
    featureCommit = commitFile(repo, 'math.ts', BUGGY, 'Loop over the array');
    await fs.writeFile(path.join(repo, 'math.ts'), `${BUGGY}// wip\n`);
  });

  suiteTeardown(async () => {
    for (const s of api.store.topLevel()) if (s.connected) await api.sessions.close(s.id);
    // #248: the committee lead's delegates go with it (forgotten in the background).
    const ours = (cwd: string) => cwd === repo || cwd.startsWith(`${repo}${path.sep}`);
    for (const s of api.store.topLevel())
      if (ours(s.record.cwd) && !s.record.delegate) await api.sessions.forget(s.id);
    await waitFor(
      () => !api.store.topLevel().some((s) => ours(s.record.cwd)),
      10_000,
      "the suite's sessions forgotten",
    );
    await config().update('reviewPresets', undefined, vscode.ConfigurationTarget.Global);
    await config().update('delegation.maxRunning', undefined, vscode.ConfigurationTarget.Global);
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await fs.rm(base, { recursive: true, force: true });
  });

  setup(() => {
    prompter.reset();
  });

  async function start(harness: string): Promise<string> {
    // On `feature`, branched from `main`.
    const id = (await api.sessions.startSession(harness, repo, [], { baseRef: 'main' })).id;
    let mergeBase: string | undefined;
    const deadline = Date.now() + 10_000;
    while ((mergeBase = (await api.git.mergeBase(id))?.sha) !== mainTip && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 100));
    assert.equal(mergeBase, mainTip, 'merge-base with main');
    if (harness === 'mock-review-codex')
      await waitFor(
        () => api.store.getSession(id)!.commands.some((c) => c.name === 'review-commit'),
        5000,
        'commands advertised',
      );
    return id;
  }
  const agentText = (id: string) =>
    api.store
      .getSession(id)!
      .transcript.flatMap((t) => (t.kind === 'message' && t.role === 'agent' ? [t.text] : []))
      .join('\n');
  const userPrompts = (id: string) =>
    api.store
      .getSession(id)!
      .transcript.flatMap((t) => (t.kind === 'message' && t.role === 'user' ? [t.text] : []));
  const agentDone = (id: string, count: number) =>
    waitFor(
      () =>
        api.store
          .getSession(id)!
          .transcript.filter((t) => t.kind === 'message' && t.role === 'agent').length >= count &&
        api.store.getSession(id)!.state === 'idle',
      10_000,
      'review answered',
    );

  test('the actions send the Prompt Library prompts, also to Codex (#131)', async () => {
    const id = await start('mock-review-codex');
    await vscode.commands.executeCommand('sunbeam.review.uncommitted', id);
    await agentDone(id, 1);
    await vscode.commands.executeCommand('sunbeam.review.branch', { nodeId: id });
    await agentDone(id, 2);
    prompter.pickWith = (items) => items.find((i) => i.value === featureCommit);
    await vscode.commands.executeCommand('sunbeam.review.commit', id);
    await agentDone(id, 3);
    const sent = userPrompts(id);
    assert.ok(sent[0]?.startsWith('Review the uncommitted changes in this working tree'), sent[0]);
    assert.ok(
      sent[1]?.startsWith(
        `Review all changes on branch \`feature\` since it diverged from \`main\` at commit \`${mainTip.slice(0, 12)}\``,
      ),
      sent[1],
    );
    assert.ok(sent[2]?.startsWith(`Review commit \`${featureCommit.slice(0, 12)}\``), sent[2]);
    assert.ok(
      sent.every((t) => t.includes(FINDING_FORMAT_INTRO)),
      'every prompt asks for findings',
    );
    const commits = prompter.picks[0]!;
    assert.deepEqual(
      commits.filter((i) => !i.separator).map((i) => i.label),
      ['Loop over the array', '$(edit) Enter a SHA…'],
    );
    await api.sessions.close(id);
  });

  test("a harness override in the library sends Codex's own command (#131)", async () => {
    const shipped = api.promptLibrary.get('review-branch')!;
    await api.promptLibrary.save('review-branch', {
      ...shipped,
      overrides: { 'mock-review-codex': '/review-branch {{base}}' },
    });
    try {
      const codex = await start('mock-review-codex');
      await vscode.commands.executeCommand('sunbeam.review.branch', codex);
      await agentDone(codex, 1);
      assert.deepEqual(userPrompts(codex), ['/review-branch main']);
      // Other harnesses keep the default prompt.
      const plain = await start('mock-review-plain');
      await vscode.commands.executeCommand('sunbeam.review.branch', plain);
      await agentDone(plain, 1);
      assert.ok(userPrompts(plain)[0]?.startsWith('Review all changes on branch'));
      // A Codex-format reply to the native command still gives finding cards.
      api.chat.open(codex);
      await waitFor(
        () =>
          api.chat.rendered(codex)?.items.find((i) => i.kind === 'agent')?.findings?.fixButtons ===
          2,
        10_000,
        'cards for the native command',
      );
      await api.sessions.close(codex);
      await api.sessions.close(plain);
    } finally {
      await api.promptLibrary.reset('review-branch');
    }
  });

  test('Review File: from the Explorer menu, with the clicked file (#131)', async () => {
    const id = await start('mock-review-plain');
    api.chat.open(id);
    await waitFor(() => api.chat.lastActiveChat() === id, 10_000, 'chat active');
    await vscode.commands.executeCommand(
      'sunbeam.review.file',
      vscode.Uri.file(path.join(repo, 'math.ts')),
    );
    await agentDone(id, 1);
    const sent = userPrompts(id)[0] ?? '';
    assert.ok(sent.startsWith('Review the file `math.ts` for bugs'), sent);
    assert.ok(sent.includes(FINDING_FORMAT_INTRO));
    await api.sessions.close(id);
  });

  test('the composer Review button runs Review branch (#248); the palette command asks which review', async () => {
    const id = await start('mock-review-codex');
    api.chat.open(id);
    await waitFor(() => api.chat.rendered(id)?.composerEnabled === true, 10_000, 'chat ready');
    const review = api.chat.rendered(id)?.composer?.tools.find((b) => b.action === 'review');
    // Badged (#140): the button runs a Prompt Library prompt.
    assert.deepEqual(
      [review?.icon, review?.title],
      ['sunbeam-prompt-code-review', 'Review branch'],
    );
    api.chat.testClick(id, '[data-action="review"]');
    await agentDone(id, 1);
    assert.equal(prompter.picks.length, 0, 'no question');
    assert.ok(userPrompts(id)[0]?.startsWith('Review all changes on branch `feature`'));

    prompter.pickWith = (items) => items.find((i) => i.value === 'uncommitted');
    await vscode.commands.executeCommand('sunbeam.review', id);
    await agentDone(id, 2);
    assert.deepEqual(
      prompter.picks[0]?.map((i) => [i.value, i.description]),
      [
        ['uncommitted', undefined],
        ['branch', 'vs main'],
        ['commit', undefined],
        ['file', undefined],
      ],
    );
    // Each choice runs a review prompt: badged icons (#140).
    assert.deepEqual(
      prompter.picks[0].map((i) => /^\$\(([^)]+)\)/.exec(i.label)?.[1]),
      [
        'sunbeam-prompt-diff',
        'sunbeam-prompt-git-compare',
        'sunbeam-prompt-git-commit',
        'sunbeam-prompt-file-code',
      ],
    );
    assert.ok(userPrompts(id)[1]?.startsWith('Review the uncommitted changes'));
    await api.sessions.close(id);
  });

  test('Review Branch Committee (#248): delegates to every review preset, past the cap, and merges', async () => {
    await config().update('reviewPresets', undefined, vscode.ConfigurationTarget.Global);
    const id = await start('mock-committee-lead');
    api.chat.open(id);
    await waitFor(() => api.chat.rendered(id)?.composerEnabled === true, 10_000, 'chat ready');
    const button = () =>
      api.chat.rendered(id)?.composer?.tools.find((b) => b.action === 'review-committee');
    assert.equal(button()?.icon, 'sunbeam-prompt-organization');
    assert.equal(button()?.disabled, true, 'no review presets');
    assert.match(button()?.title ?? '', /No review presets/);
    // #248 review: the `//` list keeps it, dimmed; Enter only says why.
    api.chat.testInput(id, '//review branch committee');
    await waitFor(
      () => api.chat.rendered(id)?.suggestions?.items[0] === 'Review branch committee',
      5000,
      'listed',
    );
    api.chat.testKey(id, 'Enter');
    await waitFor(
      () => (api.chat.rendered(id)?.composerNotice ?? '').includes('No review presets'),
      5000,
      'the reason',
    );
    assert.equal(userPrompts(id).length, 0, 'nothing sent');
    api.chat.testInput(id, '');

    // One delegate turn at a time, but the committee's turn may start one per review preset.
    await config().update('delegation.maxRunning', 1, vscode.ConfigurationTarget.Global);
    await config().update(
      'reviewPresets',
      [{ harness: 'mock-committee-a' }, { harness: 'mock-committee-broken' }],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(() => button()?.disabled === false, 10_000, 'enabled with review presets');
    assert.equal(button()?.title, 'Review branch with committee (2 reviewers)');
    api.chat.testClick(id, '[data-action="review-committee"]');
    await waitFor(
      () => {
        const t = agentText(id);
        return t.includes('Verdict: fix the loop.') && api.store.getSession(id)!.state === 'idle';
      },
      30_000,
      'the committee answered',
    );
    const sent = userPrompts(id)[0] ?? '';
    assert.ok(sent.startsWith('Run a review committee for branch `feature`'), sent);
    assert.ok(sent.includes('- mock-committee-a — agent: `mock-committee-a`, no preset'), sent);
    assert.ok(sent.includes('- Broken — agent: `mock-committee-broken`, no preset'), sent);
    assert.ok(sent.includes(FINDING_FORMAT_INTRO), 'a review turn');

    const text = agentText(id);
    assert.ok(!text.includes('maxRunning'), `no delegate refused by the cap: ${text}`);
    assert.match(text, /"allFinished":\s*true/);
    assert.ok(text.includes('Stop the average loop before the end of the array'), 'the reply');
    assert.ok(text.includes('The delegate could not start'), 'the broken reviewer reported');
    assert.ok(text.includes('The delegate was ended.'), text);
    // The reviewer is a delegate under the lead, ended after its turn.
    const delegates = api.store
      .topLevel()
      .filter(
        (s) => s.record.delegate?.callerId === id && s.record.harnessId === 'mock-committee-a',
      );
    assert.equal(delegates.length, 1);
    // The merged answer renders as finding cards with fix buttons.
    await waitFor(
      () =>
        (api.chat
          .rendered(id)
          ?.items.filter((i) => i.kind === 'agent')
          .at(-1)?.findings?.fixButtons ?? 0) >= 1,
      10_000,
      'finding cards',
    );
    await api.sessions.close(id);

    // #248 review: inserted from `//` with Tab and sent by hand, the prompt still carries the allowance.
    const second = await start('mock-committee-lead');
    api.chat.open(second);
    await waitFor(() => api.chat.rendered(second)?.composerEnabled === true, 10_000, 'chat ready');
    api.chat.testInput(second, '//review branch committee');
    await waitFor(
      () => api.chat.rendered(second)?.suggestions?.items[0] === 'Review branch committee',
      5000,
      'listed',
    );
    api.chat.testKey(second, 'Tab');
    await waitFor(
      () => (api.chat.rendered(second)?.input ?? '').startsWith('Run a review committee'),
      10_000,
      'inserted',
    );
    api.chat.testKey(second, 'Enter');
    await waitFor(
      () =>
        agentText(second).includes('Verdict: fix the loop.') &&
        api.store.getSession(second)!.state === 'idle',
      30_000,
      'the second committee answered',
    );
    assert.ok(!agentText(second).includes('maxRunning'), agentText(second));
    assert.match(agentText(second), /"allFinished":\s*true/);
    await api.sessions.close(second);
  });

  test('findings render as cards; the link opens the file and the fix buttons send them (#164)', async () => {
    const id = await start('mock-review-codex');
    api.chat.open(id);
    await vscode.commands.executeCommand('sunbeam.review.uncommitted', id);
    await agentDone(id, 1);
    const agent = () => api.chat.rendered(id)?.items.find((i) => i.kind === 'agent');
    await waitFor(() => (agent()?.text ?? '').includes('P1'), 10_000, 'finding card');
    const text = agent()!.text;
    assert.ok(text.includes('Stop the average loop before the end of the array'), text);
    assert.ok(text.includes('math.ts:3'), text);
    // #164: a fix button per card, a checkbox per card and Fix All after them.
    assert.deepEqual(agent()!.findings, {
      fixButtons: 2,
      checkboxes: 2,
      selected: [],
      batch: 'Fix All',
    });
    assert.ok(!text.includes('Ask agent to fix'), text);

    // missing.ts does not exist: its location is plain text, not a link.
    api.chat.testClick(id, '[data-finding="1"] .finding-location a');
    api.chat.testClick(id, '[data-finding="0"] .finding-location a');
    await waitFor(
      () => vscode.window.activeTextEditor?.document.uri.fsPath === path.join(repo, 'math.ts'),
      10_000,
      'math.ts opened',
    );
    // #206: the file can become active before the link's selection is set, so wait for the cursor too. A timeout
    // falls through to the assertion, which reports the line actually found.
    const cursorLine = () => vscode.window.activeTextEditor?.selection.active.line;
    await waitFor(() => cursorLine() === 2, 5000, 'cursor on line 3').catch(() => undefined);
    assert.equal(cursorLine(), 2, 'cursor on the finding line');
    assert.ok(
      !vscode.workspace.textDocuments.some((d) => d.uri.fsPath.endsWith('missing.ts')),
      'no link for a missing file',
    );

    // The file opened in the chat's group: show the chat again.
    api.chat.open(id);
    await waitFor(() => api.chat.rendered(id)?.composerEnabled === true, 10_000, 'chat shown');
    api.chat.testClick(id, '[data-finding="0"] .finding-fix');
    await agentDone(id, 2);
    const fixOne =
      'Fix this review finding:\n\n[P1] Stop the average loop before the end of the array — math.ts:3\n' +
      'The `<=` condition reads `xs[xs.length]`, so `avg` returns `NaN`. Stop at `i < xs.length`.';
    assert.equal(userPrompts(id)[1], fixOne);

    // Fix Selected: only the ticked finding; the selection clears once sent.
    api.chat.testClick(id, '[data-finding="1"] .finding-select');
    await waitFor(
      () => agent()?.findings?.batch === 'Fix Selected (1)',
      10_000,
      'Fix Selected label',
    );
    assert.deepEqual(agent()!.findings!.selected, [1]);
    // A double click whose first click the host answers before the second arrives: by then the button reads
    // Fix All and is enabled again, so only the gesture check keeps the second click from sending every finding.
    api.chat.testClick(id, '[data-action="fix-findings"]', 1);
    await waitFor(() => agent()?.findings?.answers === 1, 10_000, 'host answered the first click');
    assert.equal(agent()!.findings!.batch, 'Fix All', 'selection cleared');
    assert.deepEqual(agent()!.findings!.selected, []);
    assert.equal(agent()!.findings!.pending, undefined, 'enabled again');
    api.chat.testClick(id, '[data-action="fix-findings"]', 2);
    // A later click in the same webview: anything the second click posted reaches the host before its report.
    api.chat.testClick(id, '[data-finding="0"] .finding-select');
    await waitFor(() => agent()?.findings?.batch === 'Fix Selected (1)', 10_000, 'later click');
    await agentDone(id, 3);
    assert.equal(
      userPrompts(id)[2],
      'Fix this review finding:\n\n[P3] Name the accumulator — missing.ts:1\n`s` is terse.',
    );
    assert.equal(userPrompts(id).length, 3, 'the second click sent nothing');
    assert.deepEqual(api.store.getSession(id)!.queuedPrompts, []);
    assert.equal(agent()!.findings!.answers, 1);
    api.chat.testClick(id, '[data-finding="0"] .finding-select');
    await waitFor(() => agent()?.findings?.batch === 'Fix All', 10_000, 'tick removed');

    // Fix All: every finding in one prompt.
    api.chat.testClick(id, '[data-action="fix-findings"]');
    await agentDone(id, 4);
    assert.equal(
      userPrompts(id)[3],
      'Fix these 2 review findings:\n\n' +
        '1. [P1] Stop the average loop before the end of the array — math.ts:3\n' +
        '   The `<=` condition reads `xs[xs.length]`, so `avg` returns `NaN`. Stop at `i < xs.length`.\n\n' +
        '2. [P3] Name the accumulator — missing.ts:1\n   `s` is terse.',
    );
    await waitFor(() => agent()?.findings?.answers === 2, 10_000, 'host answered Fix All');

    // The host checks each index against the fingerprint the webview rendered. A changed finding (the answer
    // still streaming) is the case of a valid index sent with another finding's fingerprint: refused, like an
    // unknown index. Each refusal answers the webview.
    const itemId = agent()!.id;
    // The review answer is the first agent message (this module's chat ids are not the extension's).
    const answer = api.store
      .getSession(id)!
      .transcript.find((t) => t.kind === 'message' && t.role === 'agent');
    assert.ok(answer?.kind === 'message');
    const [first, second] = parseReview(answer.text)!.flatMap((s) =>
      s.kind === 'finding' ? [findingFingerprint(s.finding)] : [],
    );
    await api.chat.testReceive(id, {
      type: 'fixFindings',
      itemId,
      indices: [0, 5],
      keys: [first, second],
    });
    await waitFor(() => agent()?.findings?.answers === 3, 10_000, 'host refused the index');
    await api.chat.testReceive(id, { type: 'fixFindings', itemId, indices: [0], keys: [second] });
    await waitFor(() => agent()?.findings?.answers === 4, 10_000, 'host refused the change');
    await api.chat.testReceive(id, { type: 'fixFindings', itemId, keys: [first] });
    await waitFor(() => agent()?.findings?.answers === 5, 10_000, 'Fix All of a grown review');
    await api.chat.testReceive(id, { type: 'fixFinding', itemId, index: 0, key: second });
    assert.equal(
      userPrompts(id).length,
      4,
      'nothing sent for an unknown index or a changed finding',
    );

    // A refused request (the session is closed) keeps the selection, and the button works again.
    api.chat.testClick(id, '[data-finding="0"] .finding-select');
    await waitFor(() => agent()?.findings?.batch === 'Fix Selected (1)', 10_000, 'ticked');
    await api.sessions.close(id);
    api.chat.testClick(id, '[data-action="fix-findings"]');
    await waitFor(() => agent()?.findings?.answers === 6, 10_000, 'host refused');
    assert.deepEqual(agent()!.findings, {
      fixButtons: 2,
      checkboxes: 2,
      selected: [0],
      batch: 'Fix Selected (1)',
      answers: 6,
    });
    assert.equal(userPrompts(id).length, 4, 'nothing sent');
  });

  test('review state is dropped when the review leaves the chat (#164)', async () => {
    const id = await start('mock-review-codex');
    api.chat.open(id);
    await vscode.commands.executeCommand('sunbeam.review.uncommitted', id);
    await agentDone(id, 1);
    const agent = () => api.chat.rendered(id)?.items.find((i) => i.kind === 'agent');
    await waitFor(() => agent()?.findings?.fixButtons === 2, 10_000, 'finding cards');
    const reviewId = agent()!.id;
    api.chat.testClick(id, '[data-finding="1"] .finding-select');
    await waitFor(() => agent()?.findings?.batch === 'Fix Selected (1)', 10_000, 'ticked');
    assert.deepEqual(api.chat.rendered(id)!.findingState, [reviewId]);

    // `/clear` starts the view after it: the review item leaves, and so does its state.
    await api.sessions.submit(id, '/clear');
    await agentDone(id, 2);
    await waitFor(
      () => !api.chat.rendered(id)!.items.some((i) => i.id === reviewId),
      10_000,
      'review removed',
    );
    assert.deepEqual(api.chat.rendered(id)!.findingState, []);
    await api.sessions.close(id);
  });

  test('without review commands: the branch prompt, and Claude-format findings', async () => {
    const id = await start('mock-review-plain');
    await vscode.commands.executeCommand('sunbeam.review.branch', id);
    await agentDone(id, 1);
    const sent = userPrompts(id)[0] ?? '';
    assert.ok(
      sent.startsWith('Review all changes on branch `feature` since it diverged from `main`'),
      sent,
    );
    assert.ok(sent.includes(`git diff ${mainTip.slice(0, 12)}`), sent);
    assert.ok(sent.includes(FINDING_FORMAT_INTRO));
    api.chat.open(id);
    await waitFor(
      () =>
        (api.chat.rendered(id)?.items.find((i) => i.kind === 'agent')?.text ?? '').includes(
          'Important',
        ),
      10_000,
      'Claude-format finding card',
    );
    // One finding (#164): its fix button only, no selection and no Fix All.
    assert.deepEqual(api.chat.rendered(id)?.items.find((i) => i.kind === 'agent')?.findings, {
      fixButtons: 1,
      checkboxes: 0,
      selected: [],
    });
    await api.sessions.close(id);
  });

  test('slash-command fallback: unadvertised commands send the library prompt (#223)', async () => {
    const id = await start('mock-review-codex'); // Advertises review, review-branch, review-commit.
    api.chat.open(id);
    // Advertised: runs natively, as typed.
    api.chat.sendPrompt(id, '/review');
    await agentDone(id, 1);
    // Not advertised: the Prompt Library's Grill me, its parameters filled in.
    api.chat.sendPrompt(id, '/grill-me the cache plan');
    await agentDone(id, 2);
    // Not advertised and no {{parameters}} in the body: appended after it. {{file}} is the active editor's.
    await vscode.window.showTextDocument(vscode.Uri.file(path.join(repo, 'math.ts')));
    api.chat.sendPrompt(id, '/review-file only the loop');
    await agentDone(id, 3);
    await config().update('prompts.slashCommandFallback', false, vscode.ConfigurationTarget.Global);
    try {
      api.chat.sendPrompt(id, '/learn caching');
      await agentDone(id, 4);
    } finally {
      await config().update(
        'prompts.slashCommandFallback',
        undefined,
        vscode.ConfigurationTarget.Global,
      );
    }
    const sent = userPrompts(id);
    assert.equal(sent[0], '/review');
    assert.ok(sent[1]?.startsWith('Grill me about this plan'), sent[1]);
    assert.ok(sent[1]?.includes('\n\nthe cache plan\n\n'), sent[1]);
    assert.ok(sent[2]?.startsWith('Review the file `math.ts`'), sent[2]);
    assert.ok(sent[2]?.endsWith('\n\nonly the loop'), sent[2]);
    assert.equal(sent[3], '/learn caching', 'setting off: sent as typed');
    await api.sessions.close(id);
  });

  test('slash-command fallback: order, attachments, a cancelled question, no chat tab (#223 review)', async () => {
    const id = await start('mock-review-plain'); // Advertises no commands.
    api.chat.open(id);
    const file = vscode.Uri.file(path.join(repo, 'math.ts')).toString();
    const rendered = () => api.chat.rendered(id);
    await waitFor(() => rendered() !== undefined, 10_000, 'chat rendered');
    // The commit question is open while a second message is sent: the command still goes first, with the chip.
    let answer = (): void => undefined;
    prompter.pickWith = (items) =>
      new Promise((resolve) => {
        answer = () => {
          resolve(items.find((i) => i.value === featureCommit));
        };
      });
    api.chat.attach(id, { uri: file, name: 'math.ts' });
    await waitFor(() => rendered()?.attachments.length === 1, 5000, 'chip shown');
    api.chat.sendPrompt(id, '/review-commit');
    await waitFor(() => rendered()?.attachments.length === 0, 5000, 'chip taken at once');
    api.chat.sendPrompt(id, 'second');
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(userPrompts(id).length, 0, 'the second message waits for the command');
    answer();
    await agentDone(id, 2);
    const messages = api.store
      .getSession(id)!
      .transcript.flatMap((t) => (t.kind === 'message' && t.role === 'user' ? [t] : []));
    assert.ok(messages[0]?.text.startsWith('Review commit `'), messages[0]?.text);
    assert.equal(messages[0]?.attachments?.length, 1, 'the chip went with the command');
    const second = messages[1];
    assert.ok(second);
    assert.equal(second.text, 'second');
    assert.equal((second.attachments ?? []).length, 0, 'no chip');

    // A cancelled question sends nothing and gives back the command and its chip, above a draft typed meanwhile.
    let cancel = (): void => undefined;
    prompter.pickWith = () =>
      new Promise((resolve) => {
        cancel = () => {
          resolve(undefined);
        };
      });
    api.chat.attach(id, { uri: file, name: 'math.ts' });
    await waitFor(() => rendered()?.attachments.length === 1, 5000, 'chip shown again');
    // This question, not the first one: until it is asked, `cancel` would answer nothing (#170).
    const asked = prompter.picks.length;
    api.chat.sendPrompt(id, '/review-commit');
    await waitFor(() => prompter.picks.length > asked, 5000, 'commit question open');
    api.chat.testInput(id, 'another draft');
    await waitFor(() => rendered()?.input === 'another draft', 5000, 'draft typed');
    cancel();
    await waitFor(
      () =>
        (rendered()?.input ?? '').includes('/review-commit') &&
        (rendered()?.input ?? '').includes('another draft') &&
        rendered()?.attachments.length === 1,
      5000,
      'command and chip given back, draft kept',
    );
    assert.equal(userPrompts(id).length, 2, 'nothing sent');
    // Closing the tab below drops the draft and its chip with it.

    // Without a chat tab (the prompt editor's Send) the fallback applies too, and sends keep their order across
    // the tab being opened while its question is open.
    prompter.pickWith = (items) =>
      new Promise((resolve) => {
        answer = () => {
          resolve(items.find((i) => i.value === featureCommit));
        };
      });
    const picksBefore = prompter.picks.length;
    api.chat.panelFor(id)?.dispose();
    await waitFor(() => api.chat.panelFor(id) === undefined, 5000, 'chat closed');
    api.chat.sendPrompt(id, '/review-commit');
    await waitFor(() => prompter.picks.length > picksBefore, 5000, 'commit question open');
    api.chat.open(id);
    await waitFor(() => rendered() !== undefined, 10_000, 'chat reopened');
    api.chat.sendPrompt(id, '/grill-me the plan');
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(userPrompts(id).length, 2, 'the chat send waits for the earlier one');
    answer();
    await agentDone(id, 4);
    assert.ok(userPrompts(id)[2]?.startsWith('Review commit `'), userPrompts(id)[2]);
    assert.ok(userPrompts(id)[3]?.startsWith('Grill me about this plan'), userPrompts(id)[3]);
    await api.sessions.close(id);
  });

  test('Review Commit… with a typed SHA; a disconnected session is refused', async () => {
    const id = await start('mock-review-plain');
    prompter.pickWith = (items) => items.find((i) => i.value === 'enter-sha');
    prompter.inputValue = featureCommit.slice(0, 8);
    await vscode.commands.executeCommand('sunbeam.review.commit', id);
    await agentDone(id, 1);
    assert.ok(userPrompts(id)[0]?.startsWith(`Review commit \`${featureCommit.slice(0, 8)}\``));
    await api.sessions.close(id);
    await vscode.commands.executeCommand('sunbeam.review.uncommitted', id);
    assert.equal(userPrompts(id).length, 1, 'nothing sent to a closed session');
  });
});
