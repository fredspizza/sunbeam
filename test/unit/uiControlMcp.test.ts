/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BuiltinMcpHost, type McpConnection } from '../../src/mcp/BuiltinMcpHost';
import { createSunbeamMcpServer } from '../../src/mcp/ide/ideServer';
import { type IdeContextSource } from '../../src/mcp/ide/ideContext';
import { LoopbackMcpServer } from '../../src/mcp/LoopbackMcpServer';
import {
  type NewSessionDraft,
  type PromptDraft,
  type PromptInfo,
  type ProposalOutcome,
  type SessionInfo,
  type UiControlBinding,
  type UiControlPort,
} from '../../src/mcp/ui/uiControl';
import { ProposalTracker } from '../../src/mcp/ui/proposals';
import { MemoryLogger } from '../support/fakes';
import { connect, type ToolResult } from '../support/mcpClient';

const IDE_TOOLS = [
  'get_active_editor',
  'get_diagnostics',
  'get_open_editors',
  'get_terminal_output',
];
const UI_TOOLS = [
  'archive_session',
  'delete_prompt',
  'get_prompt',
  'get_prompt_proposal',
  'list_prompts',
  'list_sessions',
  'open_all_changes',
  'open_branch_graph',
  'open_file',
  'open_file_diff',
  'open_session_chat',
  'propose_prompt',
  'rename_session',
  'reveal_session',
  'send_file',
  'set_session_group',
  'start_session',
];

const noIde: IdeContextSource = {
  diagnostics: () => [],
  activeEditor: () => undefined,
  openEditors: () => [],
  terminalRuns: () => [],
};

const prompt = (over: Partial<PromptInfo> & { id: string }): PromptInfo => ({
  name: over.id,
  description: '',
  source: 'user',
  required: false,
  edited: false,
  body: 'text',
  overrides: {},
  ...over,
});

const session = (over: Partial<SessionInfo> & { id: string }): SessionInfo => ({
  title: over.id,
  harnessId: 'claude-acp',
  harness: 'Claude Agent',
  state: 'idle',
  connected: true,
  cwd: '/w',
  additionalDirectories: [],
  archived: false,
  temporaryRuns: 0,
  ...over,
});

/** A scriptable port that records what the tools did. */
class FakePort implements UiControlPort {
  calls: string[] = [];
  promptList: PromptInfo[] = [
    prompt({ id: 'user:1', name: 'Mine' }),
    prompt({ id: 'review-branch', name: 'Review', source: 'builtin', required: true }),
    prompt({ id: 'explain', name: 'Explain', source: 'builtin', edited: true }),
    prompt({
      id: 'workspace:/w/.sunbeam/prompts/a.md',
      name: 'Repo',
      source: 'workspace',
      file: '/w/.sunbeam/prompts/a.md',
    }),
  ];
  sessionList: SessionInfo[] = [
    session({ id: 's1', title: 'Caller' }),
    session({ id: 's2', title: 'Busy', state: 'running', group: 'g' }),
    session({ id: 's3', title: 'Old', archived: true }),
  ];
  proposal: ProposalOutcome = { outcome: 'saved', id: 'user:new', name: 'N' };
  proposed: { id: string | undefined; draft: PromptDraft; target: string }[] = [];
  confirmAnswer = true;
  confirms: string[] = [];
  forms: NewSessionDraft[] = [];
  repoPrompts = true;

  prompts(): Promise<PromptInfo[]> {
    return Promise.resolve(this.promptList);
  }
  /** Set: proposals stay open until `decide` is called (the user has not saved or closed the editor yet). */
  deferProposals = false;
  private decideProposal: ((outcome: ProposalOutcome) => void) | undefined;
  decide(outcome: ProposalOutcome): void {
    this.decideProposal?.(outcome);
  }
  proposePrompt(id: string | undefined, draft: PromptDraft, target: 'user' | 'workspace') {
    this.proposed.push({ id, draft, target });
    if (!this.deferProposals) return Promise.resolve(this.proposal);
    return new Promise<ProposalOutcome>((resolve) => {
      this.decideProposal = resolve;
    });
  }
  canWriteRepositoryPrompts(): boolean {
    return this.repoPrompts;
  }
  deletePrompt(id: string): Promise<void> {
    this.calls.push(`delete ${id}`);
    return Promise.resolve();
  }
  resetPrompt(id: string): Promise<void> {
    this.calls.push(`reset ${id}`);
    return Promise.resolve();
  }
  sessions(): SessionInfo[] {
    return this.sessionList;
  }
  /** Temporary session id → the session it runs for. */
  origins = new Map<string, string>();
  originOf(id: string): string | undefined {
    return this.origins.get(id);
  }
  renameSession(id: string, title: string | undefined): void {
    this.calls.push(`rename ${id} ${title ?? '<reset>'}`);
  }
  setArchived(id: string, archived: boolean): Promise<void> {
    this.calls.push(`archived ${id} ${archived}`);
    return Promise.resolve();
  }
  setGroup(id: string, group: string | undefined): void {
    this.calls.push(`group ${id} ${group ?? '<none>'}`);
  }
  openChat(id: string): void {
    this.calls.push(`chat ${id}`);
  }
  revealSession(id: string): Promise<void> {
    this.calls.push(`reveal ${id}`);
    return Promise.resolve();
  }
  harnesses() {
    return [
      { id: 'claude-acp', name: 'Claude Agent', presets: [{ id: 'plan', label: 'Plan' }] },
      { id: 'codex-acp', name: 'Codex', presets: [] },
    ];
  }
  formOpen = false;
  openNewSessionForm(draft: NewSessionDraft): Promise<'opened' | 'busy'> {
    if (this.formOpen) return Promise.resolve('busy');
    this.forms.push(draft);
    return Promise.resolve('opened');
  }
  openFile(file: string, line: number | undefined): Promise<void> {
    this.calls.push(`open ${file}${line ? `:${line}` : ''}`);
    return Promise.resolve();
  }
  /** Files `send_file` showed (#187), by session. */
  sent: { sessionId: string; files: readonly string[]; caption: string | undefined }[] = [];
  sendFiles(sessionId: string, files: readonly string[], caption: string | undefined): boolean {
    if (!this.sessionList.some((s) => s.id === sessionId)) return false;
    this.sent.push({ sessionId, files, caption });
    return true;
  }
  diffOutcome: 'merge-base' | 'agent-text' | 'file' | 'nothing' = 'merge-base';
  openFileDiff(sessionId: string, file: string) {
    this.calls.push(`diff ${sessionId} ${file}`);
    return Promise.resolve(this.diffOutcome);
  }
  /** The branch's changes as git reports them: each change's paths (current first, then a rename's original). */
  branchChanges: string[][] | undefined = [['/w/src/a.ts']];
  /** The changes the last `openAllChanges` showed. */
  shownChanges: string[][] = [];
  async openAllChanges(sessionId: string, keep: (paths: readonly string[]) => Promise<boolean>) {
    this.calls.push(`changes ${sessionId}`);
    if (!this.branchChanges) return undefined;
    const allowed = await Promise.all(this.branchChanges.map((c) => keep(c)));
    this.shownChanges = this.branchChanges.filter((_c, i) => allowed[i]);
    return {
      shown: this.shownChanges.length,
      hidden: this.branchChanges.length - this.shownChanges.length,
    };
  }
  graphOutcome: 'gitlens' | 'builtin' | 'unavailable' | 'no-repository' = 'gitlens';
  openBranchGraph(sessionId: string) {
    this.calls.push(`graph ${sessionId}`);
    return Promise.resolve(this.graphOutcome);
  }
  /** The details of the confirmations asked. */
  confirmDetails: string[] = [];
  confirm(message: string, detail: string): Promise<boolean> {
    this.confirms.push(message);
    this.confirmDetails.push(detail);
    return Promise.resolve(this.confirmAnswer);
  }
}

const text = (r: ToolResult) => r.content[0]?.text ?? '';
const parsed = (r: ToolResult) => JSON.parse(text(r)) as Record<string, unknown>;

suite('built-in MCP (#158): UI control tools', function () {
  this.timeout(20_000);
  let loopback: LoopbackMcpServer;
  let port: FakePort;
  let caller: string | undefined;
  let client: Awaited<ReturnType<typeof connect>>;
  let proposals: ProposalTracker;

  setup(async () => {
    loopback = new LoopbackMcpServer(new MemoryLogger());
    port = new FakePort();
    caller = 's1';
    proposals = new ProposalTracker();
    const ui: UiControlBinding = {
      port,
      caller: () => caller,
      roots: ['/w', '/extra'],
      proposals,
      proposalWaitMs: 200,
    };
    client = await connect(loopback, () =>
      createSunbeamMcpServer({ roots: ['/w', '/extra'], ui, version: '0' }),
    );
  });

  teardown(async () => {
    // The listener goes even when closing the client fails, or it keeps mocha from exiting (#196).
    try {
      await client.close();
    } finally {
      await loopback.dispose();
    }
  });

  test('closing the test client ends a tool call that never answers (#196)', async () => {
    let started: () => void = () => undefined;
    const called = new Promise<void>((r) => {
      started = r;
    });
    port.prompts = () => {
      started();
      return new Promise(() => undefined);
    };
    const call = client.call('list_prompts').then(
      () => 'answered',
      (err: unknown) => String(err),
    );
    await called;
    await client.close();
    assert.match(await call, /unreachable/, 'the call fails at once instead of waiting');
  });

  test('only the groups that are on are listed', async () => {
    assert.deepEqual(await client.tools(), UI_TOOLS);
    const both = await connect(loopback, () =>
      createSunbeamMcpServer({
        roots: ['/w'],
        source: noIde,
        ui: { port, caller: () => 's1', roots: ['/w'], proposals: new ProposalTracker() },
        version: '0',
      }),
    );
    assert.deepEqual(await both.tools(), [...IDE_TOOLS, ...UI_TOOLS].sort());
    await both.close();
  });

  test('prompts: listed without their text; read with it', async () => {
    const list = parsed(await client.call('list_prompts'))['prompts'] as Record<string, unknown>[];
    assert.equal(list.length, 4);
    assert.equal(list[0]?.['body'], undefined);
    const one = parsed(await client.call('get_prompt', { id: 'user:1' }));
    assert.equal(one['body'], 'text');
    assert.equal((await client.call('get_prompt', { id: 'nope' })).isError, true);
  });

  test('propose_prompt: a new prompt needs a name and a body, and waits for the user', async () => {
    assert.match(text(await client.call('propose_prompt', { name: 'N' })), /name and a body/);
    assert.equal(port.proposed.length, 0);
    const saved = parsed(
      await client.call('propose_prompt', { name: 'N', body: 'B', target: 'workspace' }),
    );
    assert.deepEqual(saved, { ok: true, saved: { id: 'user:new', name: 'N' } });
    assert.deepEqual(port.proposed[0], {
      id: undefined,
      draft: { name: 'N', description: '', body: 'B', overrides: {} },
      target: 'workspace',
    });
    port.proposal = { outcome: 'cancelled' };
    assert.equal(
      parsed(await client.call('propose_prompt', { name: 'N', body: 'B' }))['cancelled'],
      true,
    );
    port.proposal = { outcome: 'busy' };
    const busy = await client.call('propose_prompt', { name: 'N', body: 'B' });
    assert.equal(busy.isError, true);
    port.repoPrompts = false;
    const noRepo = await client.call('propose_prompt', {
      name: 'N',
      body: 'B',
      target: 'workspace',
    });
    assert.match(text(noRepo), /No workspace folder/);
  });

  test('propose_prompt: an undecided proposal answers pending; get_prompt_proposal learns the outcome', async () => {
    port.deferProposals = true;
    const pending = parsed(await client.call('propose_prompt', { name: 'N', body: 'B' }));
    assert.equal(pending['pending'], true, 'answered before the client gives up');
    const proposalId = String(pending['proposalId']);
    assert.equal(
      parsed(await client.call('get_prompt_proposal', { proposalId }))['pending'],
      true,
      'still open',
    );
    // The user saves while no call is waiting; the next call reports it.
    port.decide({ outcome: 'saved', id: 'user:late', name: 'N' });
    assert.deepEqual(parsed(await client.call('get_prompt_proposal', { proposalId })), {
      ok: true,
      saved: { id: 'user:late', name: 'N' },
    });
    assert.equal(port.proposed.length, 1, 'never proposed twice');
    assert.match(
      text(await client.call('get_prompt_proposal', { proposalId: 'proposal-99' })),
      /No pending proposal/,
    );
  });

  test('get_prompt_proposal: a waiting call returns as soon as the user decides', async () => {
    port.deferProposals = true;
    const proposalId = String(
      parsed(await client.call('propose_prompt', { name: 'N', body: 'B' }))['proposalId'],
    );
    const waiting = proposals.wait(proposalId, 5000);
    port.decide({ outcome: 'cancelled' });
    assert.deepEqual(await waiting, { outcome: 'cancelled' });
  });

  test('proposals are per session: another session cannot read them', async () => {
    port.deferProposals = true;
    const proposalId = String(
      parsed(await client.call('propose_prompt', { name: 'N', body: 'B' }))['proposalId'],
    );
    const other = await connect(loopback, () =>
      createSunbeamMcpServer({
        roots: ['/w'],
        ui: { port, caller: () => 's2', roots: ['/w'], proposals: new ProposalTracker() },
        version: '0',
      }),
    );
    try {
      assert.equal((await other.call('get_prompt_proposal', { proposalId })).isError, true);
    } finally {
      await other.close();
    }
  });

  test('propose_prompt: a change keeps the fields it leaves out', async () => {
    port.promptList[0] = prompt({
      id: 'user:1',
      name: 'Mine',
      description: 'd',
      overrides: { codex: 'c' },
    });
    await client.call('propose_prompt', { id: 'user:1', body: 'new' });
    assert.deepEqual(port.proposed[0]?.draft, {
      name: 'Mine',
      description: 'd',
      body: 'new',
      overrides: { codex: 'c' },
    });
    assert.equal((await client.call('propose_prompt', { id: 'gone', body: 'x' })).isError, true);
  });

  test('delete_prompt: confirmed first; declining changes nothing', async () => {
    port.confirmAnswer = false;
    assert.equal(parsed(await client.call('delete_prompt', { id: 'user:1' }))['cancelled'], true);
    assert.deepEqual(port.calls, []);
    port.confirmAnswer = true;
    await client.call('delete_prompt', { id: 'workspace:/w/.sunbeam/prompts/a.md' });
    assert.match(port.confirms[1] ?? '', /delete the prompt "Repo"/);
    assert.deepEqual(port.calls, ['delete workspace:/w/.sunbeam/prompts/a.md']);
  });

  test('delete_prompt: built-ins are never deleted; an edited one is reset', async () => {
    assert.match(
      text(await client.call('delete_prompt', { id: 'review-branch' })),
      /cannot be deleted/,
    );
    await client.call('delete_prompt', { id: 'explain' });
    assert.match(port.confirms[0] ?? '', /reset the prompt "Explain"/);
    assert.deepEqual(port.calls, ['reset explain']);
  });

  test('list_sessions: archived ones on request; the caller is marked', async () => {
    const list = parsed(await client.call('list_sessions'))['sessions'] as Record<
      string,
      unknown
    >[];
    assert.deepEqual(
      list.map((s) => s['id']),
      ['s1', 's2'],
    );
    assert.equal(list[0]?.['isCurrentSession'], true);
    assert.equal(list[1]?.['isCurrentSession'], undefined);
    const all = parsed(await client.call('list_sessions', { includeArchived: true }))['sessions'];
    assert.equal((all as unknown[]).length, 3);
  });

  test('rename and group: this session by default, any session by id', async () => {
    await client.call('rename_session', { title: ' New ' });
    await client.call('rename_session', { sessionId: 's2', title: '' });
    await client.call('set_session_group', { sessionId: 's2', group: 'x' });
    await client.call('set_session_group', {});
    assert.deepEqual(port.calls, [
      'rename s1 New',
      'rename s2 <reset>',
      'group s2 x',
      'group s1 <none>',
    ]);
    assert.match(
      text(await client.call('rename_session', { sessionId: 'zz', title: 't' })),
      /No session/,
    );
    caller = undefined;
    assert.match(text(await client.call('rename_session', { title: 't' })), /still starting/);
  });

  test('archive_session: never itself; a working session only after confirmation', async () => {
    assert.match(
      text(await client.call('archive_session', { sessionId: 's1' })),
      /cannot archive itself/,
    );
    port.confirmAnswer = false;
    assert.equal(
      parsed(await client.call('archive_session', { sessionId: 's2' }))['cancelled'],
      true,
    );
    assert.deepEqual(port.calls, []);
    port.confirmAnswer = true;
    await client.call('archive_session', { sessionId: 's2' });
    await client.call('archive_session', { sessionId: 's3', archived: false });
    assert.deepEqual(port.calls, ['archived s2 true', 'archived s3 false']);
    assert.equal(port.confirms.length, 2, 'restoring asks nothing');
  });

  test('archive_session: an idle session with temporary runs is archived only after confirmation', async () => {
    port.sessionList.push(session({ id: 's4', title: 'Reviewed', temporaryRuns: 2 }));
    const listed = parsed(await client.call('list_sessions'))['sessions'] as Record<
      string,
      unknown
    >[];
    assert.equal(listed.find((s) => s['id'] === 's4')?.['runningTemporarySessions'], 2);
    assert.equal(listed.find((s) => s['id'] === 's2')?.['runningTemporarySessions'], undefined);

    port.confirmAnswer = false;
    assert.equal(
      parsed(await client.call('archive_session', { sessionId: 's4' }))['cancelled'],
      true,
    );
    assert.deepEqual(port.calls, [], 'declined: nothing archived, the runs go on');
    assert.match(port.confirms[0] ?? '', /archive "Reviewed"/);
    assert.equal(
      port.confirmDetails[0],
      'That session has temporary sessions running for it. Archiving cancels 2 temporary sessions running ' +
        'for it and closes it.',
    );
    port.confirmAnswer = true;
    await client.call('archive_session', { sessionId: 's4' });
    assert.deepEqual(port.calls, ['archived s4 true']);

    // Working and with a run: one confirmation naming both.
    port.sessionList[1] = session({ id: 's2', title: 'Busy', state: 'running', temporaryRuns: 1 });
    await client.call('archive_session', { sessionId: 's2' });
    assert.equal(
      port.confirmDetails[2],
      'That session is still working. Archiving stops its turn, cancels 1 temporary session running for it ' +
        'and closes it.',
    );
  });

  test('archive_session: a temporary session never archives the session it runs for', async () => {
    caller = 'temp-1';
    port.origins.set('temp-1', 's2');
    const r = await client.call('archive_session', { sessionId: 's2' });
    assert.equal(r.isError, true);
    assert.match(text(r), /cannot archive the session it runs for/);
    assert.deepEqual(port.calls, []);
    assert.equal(port.confirms.length, 0, 'refused before asking');
    await client.call('archive_session', { sessionId: 's1' });
    assert.deepEqual(port.calls, ['archived s1 true'], 'other sessions still can be');
  });

  test('open chat and reveal', async () => {
    await client.call('open_session_chat', { sessionId: 's2' });
    await client.call('reveal_session', {});
    assert.deepEqual(port.calls, ['chat s2', 'reveal s1']);
  });

  test('start_session: validated, then the New Session form opens prefilled', async () => {
    assert.match(
      text(await client.call('start_session', { harnessId: 'x' })),
      /claude-acp \(Claude Agent\), codex-acp/,
    );
    assert.match(
      text(await client.call('start_session', { harnessId: 'claude-acp', presetId: 'y' })),
      /plan \(Plan\)/,
    );
    assert.equal(port.forms.length, 0);
    await client.call('start_session', {
      harnessId: 'claude-acp',
      presetId: 'plan',
      folder: 'sub',
      title: 'T',
      prompt: 'P',
    });
    await client.call('start_session', {});
    assert.deepEqual(port.forms, [
      { harnessId: 'claude-acp', presetId: 'plan', folder: '/w/sub', title: 'T', prompt: 'P' },
      { folder: '/w' },
    ]);

    // A form the user already has open is never replaced.
    port.formOpen = true;
    const busy = await client.call('start_session', { title: 'X' });
    assert.equal(busy.isError, true);
    assert.match(text(busy), /already has the New Session form open/);
    assert.equal(port.forms.length, 2);
  });

  test('send_file (#187): existing files, also outside the folders, with a caption; nothing on errors', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-send-'));
    try {
      const shot = path.join(dir, 'shot.png');
      await fs.writeFile(shot, 'png');
      const r = await client.call('send_file', { paths: [shot], caption: ' Here it is ' });
      assert.equal(r.isError, undefined, text(r));
      assert.deepEqual(port.sent, [{ sessionId: 's1', files: [shot], caption: 'Here it is' }]);
      for (const paths of [[shot, path.join(dir, 'gone.png')], [dir]]) {
        const bad = await client.call('send_file', { paths });
        assert.equal(bad.isError, true);
        assert.match(text(bad), /Not an existing file/);
      }
      assert.equal(port.sent.length, 1, 'a call with a bad path sends nothing');
      caller = undefined;
      assert.match(text(await client.call('send_file', { paths: [shot] })), /still starting/);
      caller = 's1';
      // Relative paths resolve against the session folder only (review).
      const rel = await client.call('send_file', { paths: ['shot.png'] });
      assert.equal(rel.isError, true, 'no such file in /w');
      const noRoots = await connect(loopback, () =>
        createSunbeamMcpServer({
          roots: [],
          ui: { port, caller: () => 's1', roots: [], proposals },
          version: '0',
        }),
      );
      try {
        const r = await noRoots.call('send_file', { paths: ['shot.png'] });
        assert.equal(r.isError, true);
        assert.match(text(r), /no folder to resolve it against/);
      } finally {
        await noRoots.close();
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("navigation: only the caller's folders, with its merge-base and branch", async () => {
    await client.call('open_file', { path: 'src/a.ts', line: 3 });
    await client.call('open_file', { path: '/extra/b.ts' });
    await client.call('open_file_diff', { path: 'src/a.ts' });
    await client.call('open_all_changes');
    await client.call('open_branch_graph');
    assert.deepEqual(port.calls, [
      'open /w/src/a.ts:3',
      'open /extra/b.ts',
      'diff s1 /w/src/a.ts',
      'changes s1',
      'graph s1',
    ]);
    for (const p of ['/etc/passwd', '../w2/x', '/w/../etc/hosts']) {
      const r = await client.call('open_file', { path: p });
      assert.equal(r.isError, true, p);
      assert.match(text(r), /outside the session's folders/);
    }
    assert.equal((await client.call('open_file_diff', { path: '/etc/passwd' })).isError, true);
    assert.equal(port.calls.length, 5);
  });

  test('open_file_diff and open_branch_graph report what actually opened', async () => {
    const diff = async () => client.call('open_file_diff', { path: 'src/a.ts' });
    assert.equal(parsed(await diff())['opened'], 'diff');
    port.diffOutcome = 'agent-text';
    assert.match(text(await diff()), /previous text/);
    port.diffOutcome = 'file';
    const file = parsed(await diff());
    assert.equal(file['opened'], 'file');
    assert.match(String(file['message']), /No diff is available.*opened the file instead/);
    port.diffOutcome = 'nothing';
    const nothing = await diff();
    assert.equal(nothing.isError, true);
    assert.match(text(nothing), /neither at the merge-base nor in the working tree/);

    assert.equal(parsed(await client.call('open_branch_graph'))['opened'], 'gitlens');
    port.graphOutcome = 'builtin';
    assert.equal(parsed(await client.call('open_branch_graph'))['opened'], 'builtin');
    for (const [outcome, message] of [
      ['unavailable', /No commit graph is available/],
      ['no-repository', /not in a git repository/],
    ] as const) {
      port.graphOutcome = outcome;
      const r = await client.call('open_branch_graph');
      assert.equal(r.isError, true, outcome);
      assert.match(text(r), message);
      assert.match(text(r), /Nothing was opened/);
    }

    port.branchChanges = [['/sibling/x.ts']];
    const none = parsed(await client.call('open_all_changes'));
    assert.equal(none['opened'], false);
  });

  test("open_all_changes: only changes in the caller's folders, both paths of a rename", async () => {
    port.branchChanges = [
      ['/w/src/a.ts'],
      ['/extra/b.ts'],
      ['/sibling/c.ts'],
      ['/w/moved.ts', '/sibling/old.ts'],
      ['/sibling/out.ts', '/w/was-in.ts'],
      ['/w/renamed.ts', '/w/src/before.ts'],
      ['/wx/prefix.ts'],
    ];
    const r = await client.call('open_all_changes');
    assert.equal(r.isError, undefined);
    assert.deepEqual(port.shownChanges, [
      ['/w/src/a.ts'],
      ['/extra/b.ts'],
      ['/w/renamed.ts', '/w/src/before.ts'],
    ]);
    assert.match(
      text(r),
      /Opened 3 changed files\. 4 changed files outside this session's folders left out\./,
    );

    port.branchChanges = [['/sibling/c.ts']];
    assert.match(
      text(await client.call('open_all_changes')),
      /No changes in this session's folders/,
    );
    port.branchChanges = undefined;
    const none = await client.call('open_all_changes');
    assert.equal(none.isError, true);
    assert.match(text(none), /No git changes/);
  });

  test('open_all_changes: a change reached through a symlink to outside the roots is left out', async () => {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-158-changes-')));
    const root = path.join(dir, 'session');
    const outside = path.join(dir, 'outside');
    await fs.mkdir(root);
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, 'secret.ts'), 'x');
    await fs.writeFile(path.join(root, 'own.ts'), 'x');
    await fs.symlink(outside, path.join(root, 'link'));
    const linked = await connect(loopback, () =>
      createSunbeamMcpServer({
        roots: [root],
        ui: { port, caller: () => 's1', roots: [root], proposals: new ProposalTracker() },
        version: '0',
      }),
    );
    try {
      port.branchChanges = [[path.join(root, 'own.ts')], [path.join(root, 'link', 'secret.ts')]];
      await linked.call('open_all_changes');
      assert.deepEqual(port.shownChanges, [[path.join(root, 'own.ts')]]);
    } finally {
      await linked.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

suite('built-in MCP (#158): tool groups on the host', function () {
  this.timeout(20_000);

  test('each group is read at every request; all off declares no server', async () => {
    const loopback = new LoopbackMcpServer(new MemoryLogger());
    const groups = { ideContext: false, uiControl: true, configuration: false, delegation: false };
    let registered: Parameters<LoopbackMcpServer['register']>[0] | undefined;
    const register = loopback.register.bind(loopback);
    loopback.register = async (factory) => {
      registered = factory;
      return register(factory);
    };
    const connection: McpConnection = {
      capabilities: { mcp: { stdio: true, http: true, sse: false, acp: false } },
      registerMcpServer: () => undefined,
      onDisconnected: () => ({ dispose: () => undefined }),
      isConnected: true,
    } as unknown as McpConnection;
    const host = new BuiltinMcpHost({
      groups: () => groups,
      source: noIde,
      ui: () => new FakePort(),
      loopback,
      bridge: { command: 'node', args: [], env: {} },
      version: '0',
      logger: new MemoryLogger(),
    });
    const spec = await host.attach(
      connection,
      { cwd: '/w', additionalDirectories: [] },
      { caller: () => 's1', delegate: false },
    );
    assert.equal(spec?.transport, 'http');
    assert.ok(registered);
    const client = await connect(loopback, registered);
    assert.deepEqual(await client.tools(), UI_TOOLS);
    groups.uiControl = false;
    groups.ideContext = true;
    assert.deepEqual(await client.tools(), IDE_TOOLS, 'turned off at the next request');
    await client.close();
    groups.ideContext = false;
    assert.equal(
      await host.attach(connection, { cwd: '/w', additionalDirectories: [] }),
      undefined,
    );
    await loopback.dispose();
  });
});
