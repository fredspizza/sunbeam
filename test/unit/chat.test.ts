/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  chatItems,
  chatView,
  elicitationFields,
  PROMPT_SUGGESTIONS_MAX,
  type ChatContext,
} from '../../src/chat/chatPresentation';
import { parseWebviewMessage } from '../../src/chat/webviewMessages';
import { BOTTOM_SLOP, followingHides, ScrollPin } from '../../src/chat/webview/scrollPin';
import { type InteractionBroker } from '../../src/acp/InteractionBroker';
import { normalizeConfigOptions } from '../../src/model/adapters/common';
import { SessionStore } from '../../src/model/SessionStore';
import { TrackingBroker } from '../../src/model/TrackingBroker';
import { type SessionRecord } from '../../src/model/types';
import { MemoryLogger } from '../support/fakes';

function record(id: string): SessionRecord {
  return {
    id,
    harnessId: 'mock',
    cwd: '/repo',
    additionalDirectories: [],
    archived: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    lastSeenAt: '2026-01-01T00:00:00.000Z',
  };
}

function setup(): { store: SessionStore; ctx: ChatContext } {
  const store = new SessionStore({ logger: new MemoryLogger(), debounceMs: 1 });
  store.addSession(record('s'), { connected: true });
  return { store, ctx: { store, harnessDisplayName: () => 'Mock Harness' } };
}

suite('chat view model', () => {
  test('session messages between a session and its subagent are marked to collapse (#260)', () => {
    const { store, ctx } = setup();
    store.addSession(record('other'), { connected: true });
    const message = (id: string, from: string, to: string) => ({
      type: 'SessionMessage' as const,
      messageId: id,
      senderSessionId: from,
      recipientSessionId: to,
      text: id,
      chunk: false,
    });
    store.apply('s', [
      { type: 'SubagentUpsert', childId: 'c', patch: { title: 'Child' } },
      message('to-child', 's', 'c'),
      message('from-child', 'c', 's'),
      message('to-other', 's', 'other'),
    ]);
    store.apply('c', [message('from-parent', 's', 'c')]);
    const flags = (id: string) =>
      chatItems(ctx, store.get(id)!).flatMap((i) =>
        i.kind === 'sessionMessage' ? [[i.text, i.subagent]] : [],
      );
    assert.deepEqual(flags('s'), [
      ['to-child', true],
      ['from-child', true],
      ['to-other', false],
    ]);
    assert.deepEqual(flags('c'), [['from-parent', true]], 'in the subagent’s chat too');
    // A restored, archived or reconnected session has no live subagent nodes: its transcript still names them.
    store.removeSession('c');
    assert.deepEqual(flags('s'), [
      ['to-child', true],
      ['from-child', true],
      ['to-other', false],
    ]);
  });

  test('#278 review: a session message whose sender and recipient come after its text is one collapsed card', () => {
    const { store, ctx } = setup();
    const msg = (messageId: string, text: string, chunk: boolean, from?: string, to?: string) => ({
      type: 'SessionMessage' as const,
      messageId,
      text,
      chunk,
      ...(from ? { senderSessionId: from } : {}),
      ...(to ? { recipientSessionId: to } : {}),
    });
    store.apply('s', [
      { type: 'SubagentUpsert', childId: 'c', patch: { title: 'Child' } },
      msg('m1', 'Hel', true),
      msg('m1', 'lo', true),
      // The sender and recipient alone, as a full message without content.
      msg('m1', '', false, 'c', 's'),
      // As a chunk without text, after a full message.
      msg('m2', 'Full', false),
      msg('m2', '', true, 's', 'c'),
      // A later full message with text replaces it.
      msg('m3', 'draft', false, 's', 'c'),
      msg('m3', 'final', false),
    ]);
    const cards = chatItems(ctx, store.get('s')!).flatMap((i) =>
      i.kind === 'sessionMessage' ? [[i.text, i.direction, i.otherTitle, i.subagent]] : [],
    );
    assert.deepEqual(cards, [
      ['Hello', 'from', 'Child', true],
      ['Full', 'to', 'Child', true],
      ['final', 'to', 'Child', true],
    ]);
  });

  test('messages, tool calls with diff / terminal / locations, plans, subagents, stop reasons', () => {
    const { store, ctx } = setup();
    store.apply('s', [
      { type: 'MessageUpsert', role: 'user', messageId: 'u1', text: 'hi' },
      { type: 'MessageChunk', role: 'agent', messageId: 'a1', text: 'Hel' },
      { type: 'MessageChunk', role: 'agent', messageId: 'a1', text: 'lo' },
      { type: 'MessageChunk', role: 'thought', messageId: 't1', text: 'hmm' },
      {
        type: 'ToolCallUpsert',
        toolCallId: 'c1',
        replace: true,
        patch: {
          title: 'Edit a.txt',
          kind: 'edit',
          status: 'in_progress',
          content: [
            { type: 'diff', path: '/repo/a.txt', oldText: 'x\n', newText: 'y\n' },
            { type: 'terminal', terminalId: 't-1' },
            { type: 'content', content: { type: 'text', text: '**done**' } },
          ],
          locations: [{ path: '/repo/a.txt', line: 3 }],
        },
      },
      {
        type: 'TerminalUpsert',
        terminalId: 't-1',
        command: 'npm test',
        outputBase64: Buffer.from('ok\n').toString('base64'),
        exitStatus: { exitCode: 0, signal: null },
      },
      { type: 'PlanUpsert', plan: { planId: 'p', type: 'items', entries: [{ content: 'step' }] } },
      { type: 'SubagentUpsert', childId: 'child', patch: { title: 'Helper' } },
      { type: 'StateChanged', state: { state: 'running' } },
      { type: 'StateChanged', state: { state: 'idle', stopReason: 'max_tokens' } },
    ]);
    const node = store.get('s')!;
    const items = chatItems(ctx, node);
    assert.deepEqual(
      items.map((i) => i.kind),
      // The turn edited a file, so it ends with a walkthrough (#73).
      ['user', 'agent', 'thought', 'tool', 'plan', 'subagent', 'walkthrough', 'turnEnd'],
    );
    const agent = items[1];
    assert.ok(agent?.kind === 'agent');
    assert.equal(agent.text, 'Hello', 'chunks merge in order');
    const tool = items[3];
    assert.ok(tool?.kind === 'tool');
    assert.equal(tool.status, 'in_progress');
    assert.deepEqual(tool.locations, [{ path: '/repo/a.txt', line: 3, label: 'a.txt:3' }]);
    assert.deepEqual(
      tool.blocks.map((b) => b.type),
      ['diff', 'terminal', 'markdown'],
    );
    const diff = tool.blocks[0];
    assert.ok(diff?.type === 'diff');
    assert.deepEqual(diff.lines, ['@@ -1,1 +1,1 @@', '-x', '+y']);
    const terminal = tool.blocks[1];
    assert.ok(terminal?.type === 'terminal');
    assert.equal(terminal.output, 'ok\n');
    assert.equal(terminal.running, false);
    assert.equal(terminal.exitCode, 0);
    const sub = items[5];
    assert.ok(sub?.kind === 'subagent');
    assert.equal(sub.title, 'Helper');
    const end = items[7];
    assert.ok(end?.kind === 'turnEnd' && end.error);
    // Ids are stable across calls; only changed items differ.
    const again = chatItems(ctx, node);
    assert.deepEqual(
      again.map((i) => i.id),
      items.map((i) => i.id),
    );
  });

  test('a /clear prompt hides everything before it', () => {
    const { store, ctx } = setup();
    store.apply('s', [
      { type: 'MessageUpsert', role: 'user', messageId: 'u1', text: 'hi' },
      { type: 'MessageChunk', role: 'agent', messageId: 'a1', text: 'Hello' },
      { type: 'PlanUpsert', plan: { planId: 'p', type: 'items', entries: [{ content: 'step' }] } },
    ]);
    const node = store.get('s')!;
    assert.equal(chatItems(ctx, node).length, 3);
    store.apply('s', [{ type: 'MessageUpsert', role: 'user', messageId: 'u2', text: ' /clear ' }]);
    assert.deepEqual(
      chatItems(ctx, node).map((i) => (i.kind === 'user' ? i.text : i.kind)),
      [' /clear '],
      'the /clear prompt stays, everything before it goes',
    );
    store.apply('s', [
      { type: 'MessageChunk', role: 'agent', messageId: 'a2', text: 'Cleared' },
      { type: 'MessageUpsert', role: 'user', messageId: 'u3', text: '/clearly not a clear' },
    ]);
    assert.deepEqual(
      chatItems(ctx, node).map((i) => i.kind),
      ['user', 'agent', 'user'],
      'only the /clear command itself clears',
    );
    assert.equal(node.transcript.length, 6, 'the transcript itself is kept');
  });

  test('v2 terminal chunks decode per chunk without breaking multi-byte characters', () => {
    const { store, ctx } = setup();
    const bytes = Buffer.from('price €5');
    store.apply('s', [
      {
        type: 'ToolCallUpsert',
        toolCallId: 'c',
        replace: false,
        patch: { content: [{ type: 'terminal', terminalId: 't' }] },
      },
      {
        type: 'TerminalOutputChunk',
        terminalId: 't',
        dataBase64: bytes.subarray(0, 7).toString('base64'),
      },
      {
        type: 'TerminalOutputChunk',
        terminalId: 't',
        dataBase64: bytes.subarray(7).toString('base64'),
      },
    ]);
    const tool = chatItems(ctx, store.get('s')!)[0];
    assert.ok(tool?.kind === 'tool');
    const t = tool.blocks[0];
    assert.ok(t?.type === 'terminal');
    assert.equal(t.output, 'price €5');
    assert.equal(t.running, true);
  });

  test('v2 diff blocks come from the git patch; the compaction summary is kept', () => {
    const { store, ctx } = setup();
    store.apply('s', [
      {
        type: 'ToolCallUpsert',
        toolCallId: 'c',
        replace: false,
        patch: {
          content: [
            {
              type: 'diff',
              changes: [{ operation: 'modify', path: '/repo/a.txt' }],
              patch: {
                format: 'git_patch',
                text: '--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-x\n+y\n',
              },
            },
          ],
        },
      },
      { type: 'Compaction', compactionId: 'k', status: 'completed' },
      { type: 'CompactionSummaryChunk', compactionId: 'k', text: 'summary' },
    ]);
    const [tool, compaction] = chatItems(ctx, store.get('s')!);
    assert.ok(tool?.kind === 'tool');
    const diff = tool.blocks[0];
    assert.ok(diff?.type === 'diff');
    assert.deepEqual(diff.lines, ['-x', '+y']);
    assert.equal(diff.label, 'a.txt');
    assert.ok(compaction?.kind === 'compaction');
    assert.equal(compaction.summary, 'summary');
  });

  test('header and composer: connected idle session, then a subagent', () => {
    const { store, ctx } = setup();
    store.apply('s', [{ type: 'SubagentUpsert', childId: 'c', patch: { title: 'Child' } }]);
    const top = chatView(ctx, store.get('s')!);
    assert.equal(top.composer.visible, true);
    assert.equal(top.composer.enabled, true);
    assert.match(top.header.subtitle, /Mock Harness/);
    const child = chatView(ctx, store.get('c')!);
    assert.equal(child.composer.visible, false, 'subagents are read-only');
    assert.deepEqual(child.header.subagentOf, { parentId: 's', parentTitle: 'repo' });
    store.setConnected('s', false);
    const off = chatView(ctx, store.get('s')!);
    assert.equal(off.composer.enabled, false);
    assert.match(off.composer.disabledReason ?? '', /Disconnected/);
  });

  test('a delegate (#29): read-only with a caller banner, and no reconnect banner between turns', () => {
    const { store, ctx } = setup();
    store.addSession(
      {
        ...record('d'),
        titleOverride: 'Fix parser · Codex',
        delegate: { callerId: 's', turn: { state: 'done', startedAt: '2026-12-11T10:00:00.000Z' } },
      },
      { connected: false },
    );
    const view = chatView(ctx, store.get('d')!);
    assert.equal(view.composer.visible, false, 'only the caller prompts a delegate');
    assert.deepEqual(view.header.delegateOf, {
      callerId: 's',
      callerTitle: 'repo',
      state: 'finished',
    });
    assert.equal(view.header.connection, undefined);
    store.setConnected('d', true);
    const live = chatView(ctx, store.get('d')!);
    assert.ok(
      live.header.settings.every((x) => !x.editable),
      'settings are read-only',
    );
    assert.equal(live.composer.canCycleMode, false);
    store.removeSession('s');
    assert.equal(
      chatView(ctx, store.get('d')!).header.delegateOf?.callerTitle,
      'a removed session',
    );
  });

  test('Steer is offered while a turn runs and the agent can steer; steered prompts are tagged (#84), generated ones named (#231)', () => {
    const { store, ctx } = setup();
    const node = store.getSession('s')!;
    assert.equal(chatView(ctx, node).composer.canSteer, false, 'idle');
    store.setPromptInFlight('s', true);
    assert.equal(chatView(ctx, node).composer.canSteer, false, 'the agent cannot steer');
    node.capabilities = { close: true, delete: true, steering: true };
    assert.equal(chatView(ctx, node).composer.canSteer, true);
    store.setConnected('s', false);
    assert.equal(chatView(ctx, node).composer.canSteer, false, 'disconnected');
    store.setConnected('s', true);
    store.setPromptInFlight('s', false);
    assert.equal(chatView(ctx, node).composer.canSteer, false, 'the turn ended');

    store.apply('s', [
      { type: 'MessageUpsert', role: 'user', messageId: 'u1', text: 'go' },
      { type: 'MessageUpsert', role: 'user', messageId: 'u2', text: 'only v2', steered: true },
      { type: 'MessageUpsert', role: 'user', messageId: 'u3', text: 'long', title: 'Review' },
    ]);
    const users = chatItems(ctx, node).flatMap((i) =>
      i.kind === 'user' ? [[i.text, i.steered === true, i.title]] : [],
    );
    assert.deepEqual(users, [
      ['go', false, undefined],
      ['only v2', true, undefined],
      ['long', false, 'Review'],
    ]);
  });

  test('composer while a turn runs: stays enabled and lists queued prompts; restoreQueue empties it', () => {
    const { store, ctx } = setup();
    store.setPromptInFlight('s', true);
    store.enqueuePrompt('s', 'next step', [{ uri: 'file:///a.ts', name: 'a.ts' }]);
    const running = chatView(ctx, store.get('s')!).composer;
    assert.equal(running.enabled, true, 'prompts can be typed and queued');
    assert.equal(running.disabledReason, undefined);
    assert.equal(running.running, true);
    assert.deepEqual(
      running.queued.map((q) => [q.text, q.attachments]),
      [['next step', ['a.ts']]],
    );
    store.enqueuePrompt('s', 'then this', []);
    store.restoreQueue('s');
    assert.deepEqual(chatView(ctx, store.get('s')!).composer.queued, []);
    const draft = store.takeRestoredDraft('s');
    assert.equal(draft?.text, 'next step\n\nthen this');
    assert.deepEqual(
      draft.attachments.map((a) => a.name),
      ['a.ts'],
    );
  });

  test('disconnecting hands queued prompts back instead of sending them later', () => {
    const { store } = setup();
    store.setPromptInFlight('s', true);
    store.enqueuePrompt('s', 'later', []);
    store.setConnected('s', false);
    assert.deepEqual(store.getSession('s')?.queuedPrompts, []);
    assert.equal(store.takeRestoredDraft('s')?.text, 'later');
  });

  test('header settings (#37, #88): model, thought level, mode, speed; editable only when connected', () => {
    const { store, ctx } = setup();
    assert.deepEqual(chatView(ctx, store.get('s')!).header.settings, [], 'none exposed');
    store.apply('s', [
      {
        type: 'ConfigOptionsReplaced',
        options: normalizeConfigOptions(
          [
            {
              id: 'mode',
              name: 'Mode',
              category: 'mode',
              type: 'select',
              currentValue: 'plan',
              options: [{ value: 'plan', name: 'Plan' }],
            },
            {
              id: 'effort',
              name: 'Effort',
              category: 'thought_level',
              type: 'select',
              currentValue: 'high',
              options: [{ value: 'high', name: 'High' }],
            },
            {
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              currentValue: 'default',
              options: [{ value: 'default', name: 'Default', description: 'Opus 5.5' }],
            },
            { id: 'fast', name: 'Fast', category: 'speed', type: 'boolean', currentValue: false },
          ],
          new MemoryLogger(),
        ),
      },
      { type: 'SubagentUpsert', childId: 'c', patch: { title: 'Child' } },
    ]);
    const top = chatView(ctx, store.get('s')!).header;
    assert.deepEqual(top.settings, [
      { optionId: 'model', label: 'Model', short: 'Model', value: 'Opus 5.5', editable: true },
      {
        optionId: 'effort',
        label: 'Thought Level',
        short: 'Thought',
        value: 'High',
        editable: true,
      },
      { optionId: 'mode', label: 'Mode', short: 'Mode', value: 'Plan', editable: true },
      { optionId: 'fast', label: 'Speed', short: 'Speed', value: 'Off', editable: true },
    ]);
    assert.equal(top.subtitle, 'Mock Harness', 'the model is in the settings, not the subtitle');
    const child = chatView(ctx, store.get('c')!).header;
    assert.deepEqual(child.settings, [], 'a subagent without its own options');
    assert.match(child.subtitle, /Opus 5\.5/, "its parent's model");
    store.setConnected('s', false);
    assert.ok(
      chatView(ctx, store.get('s')!).header.settings.every((x) => !x.editable),
      'read-only while disconnected',
    );
  });

  test('thoughts (#293): live while the latest drawn item of a running turn, then done', () => {
    const { store, ctx } = setup();
    const thought = () => {
      const item = chatItems(ctx, store.get('s')!).find((i) => i.kind === 'thought');
      return item?.kind === 'thought'
        ? { label: item.label, streaming: item.streaming }
        : undefined;
    };
    store.setPromptInFlight('s', true);
    store.apply('s', [
      { type: 'MessageChunk', role: 'thought', messageId: 't', text: 'First. Second' },
    ]);
    assert.deepEqual(thought(), { label: 'First.', streaming: true });
    // An unrecognized update is drawn as nothing: the thought goes on (#293 review).
    store.apply('s', [{ type: 'Unknown', variant: '_vendor_update', raw: {} }]);
    assert.equal(thought()?.streaming, true, 'not ended by an unknown update');
    store.apply('s', [{ type: 'MessageChunk', role: 'agent', messageId: 'a', text: 'Answer' }]);
    assert.equal(thought()?.streaming, false, 'ended by the answer');
    assert.match(thought()?.label ?? '', /^Thought for \d+s$/);
  });

  test('prompt suggestions (#88): idle and connected top-level sessions only', () => {
    const { store, ctx } = setup();
    const chips = (id = 's') => chatView(ctx, store.get(id)!).composer.promptSuggestions;
    assert.deepEqual(chips(), [], 'none reported');
    store.apply('s', [
      { type: 'PromptSuggestionsReplaced', suggestions: ['Run the tests', 'Commit'] },
      { type: 'SubagentUpsert', childId: 'c', patch: { title: 'Child' } },
    ]);
    store.apply('c', [{ type: 'PromptSuggestionsReplaced', suggestions: ['child'] }]);
    assert.deepEqual(chips(), ['Run the tests', 'Commit']);
    assert.deepEqual(chips('c'), [], 'a subagent has no composer');
    store.setConnected('s', false);
    assert.deepEqual(chips(), [], 'not while disconnected');
    store.setConnected('s', true);
    store.apply('s', [{ type: 'PromptSuggestionsReplaced', suggestions: ['again'] }]);
    store.setPromptInFlight('s', true);
    assert.deepEqual(chips(), [], 'a running turn clears them');
    store.setPromptInFlight('s', false);
    const many = Array.from({ length: PROMPT_SUGGESTIONS_MAX + 3 }, (_, i) => `s${String(i)}`);
    store.apply('s', [{ type: 'PromptSuggestionsReplaced', suggestions: many }]);
    assert.deepEqual(
      chips(),
      many.slice(0, PROMPT_SUGGESTIONS_MAX),
      'the first ones only (#88 review)',
    );
  });

  test('elicitation fields: enum, oneOf, number, boolean, multi-select, string', () => {
    const fields = elicitationFields({
      properties: {
        color: { type: 'string', enum: ['r', 'b'], enumNames: ['Red', 'Blue'] },
        size: { type: 'string', oneOf: [{ const: 's', title: 'Small' }] },
        n: { type: 'integer', default: 2 },
        ok: { type: 'boolean' },
        tags: { type: 'array', items: { enum: ['a', 'b'] } },
        name: { type: 'string', format: 'email', title: 'Email' },
      },
      required: ['color'],
    });
    assert.deepEqual(
      fields.map((f) => [f.name, f.type, f.required]),
      [
        ['color', 'enum', true],
        ['size', 'enum', false],
        ['n', 'integer', false],
        ['ok', 'boolean', false],
        ['tags', 'multi', false],
        ['name', 'string', false],
      ],
    );
    const color = fields[0];
    assert.ok(color?.type === 'enum');
    assert.deepEqual(color.options, [
      { value: 'r', label: 'Red' },
      { value: 'b', label: 'Blue' },
    ]);
  });
});

suite('v1 prompt echo (#18)', () => {
  test('an echoed user_message_chunk during the turn is dropped; other user chunks are kept', () => {
    const { store } = setup();
    const s = store.getSession('s')!;
    s.protocolVersion = 1;
    store.setPromptInFlight('s', true);
    store.apply('s', [
      { type: 'MessageUpsert', role: 'user', messageId: 'local-9', text: 'fix the bug' },
      { type: 'MessageChunk', role: 'user', text: 'fix the ' },
      { type: 'MessageChunk', role: 'user', text: 'bug' },
    ]);
    const users = () => s.transcript.filter((t) => t.kind === 'message' && t.role === 'user');
    assert.equal(users().length, 1, 'echo swallowed');
    store.apply('s', [{ type: 'MessageChunk', role: 'user', text: 'something else' }]);
    assert.equal(users().length, 2, 'a different user chunk is shown');
  });
});

suite('chat webview messages (untrusted input)', () => {
  test('valid messages pass; malformed ones are rejected', () => {
    assert.deepEqual(parseWebviewMessage({ type: 'send', text: 'hi', attachmentIds: ['a1'] }), {
      type: 'send',
      text: 'hi',
      attachmentIds: ['a1'],
    });
    assert.equal(parseWebviewMessage({ type: 'send', text: 1, attachmentIds: [] }), undefined);
    assert.deepEqual(
      parseWebviewMessage({ type: 'send', text: 'hi', attachmentIds: [], steer: true }),
      { type: 'send', text: 'hi', attachmentIds: [], steer: true },
      'Steer (#84)',
    );
    assert.deepEqual(
      parseWebviewMessage({ type: 'send', text: 'hi', attachmentIds: [], steer: 'yes' }),
      { type: 'send', text: 'hi', attachmentIds: [] },
      'only a true steer flag counts',
    );
    assert.deepEqual(parseWebviewMessage({ type: 'editQueued', id: 'q1' }), {
      type: 'editQueued',
      id: 'q1',
    });
    assert.equal(parseWebviewMessage({ type: 'removeQueued', id: 2 }), undefined);
    // #180: the Reset button carries the composer's draft.
    assert.deepEqual(parseWebviewMessage({ type: 'resetSession', draft: 'keep me' }), {
      type: 'resetSession',
      draft: 'keep me',
    });
    assert.equal(parseWebviewMessage({ type: 'resetSession' }), undefined);
    assert.equal(parseWebviewMessage({ type: 'openDiff', toolCallId: 'c', index: 1.5 }), undefined);
    assert.deepEqual(parseWebviewMessage({ type: 'changeSetting', optionId: 'model' }), {
      type: 'changeSetting',
      optionId: 'model',
    });
    assert.equal(parseWebviewMessage({ type: 'changeSetting', optionId: 3 }), undefined);
    assert.deepEqual(parseWebviewMessage({ type: 'toggleWalkthroughs' }), {
      type: 'toggleWalkthroughs',
    });
    assert.equal(parseWebviewMessage({ type: 'runCommand', command: 'rm -rf' }), undefined);
    assert.equal(parseWebviewMessage('ready'), undefined);
    assert.deepEqual(
      parseWebviewMessage({
        type: 'answerElicitation',
        key: 'k',
        action: 'accept',
        content: { a: 1, b: ['x'] },
      }),
      { type: 'answerElicitation', key: 'k', action: 'accept', content: { a: 1, b: ['x'] } },
    );
    assert.equal(
      parseWebviewMessage({
        type: 'answerElicitation',
        key: 'k',
        action: 'accept',
        content: { a: { nested: 1 } },
      }),
      undefined,
    );
    assert.equal(
      parseWebviewMessage({ type: 'answerElicitation', key: 'k', action: 'maybe' }),
      undefined,
    );
  });

  test('the test-mode report carries both header toggles and the buttons (#120)', () => {
    const toggle = { pressed: false, title: 'Show walkthroughs', icon: 'sunbeam-walk-off' };
    const plans = { pressed: true, title: 'Hide plans', icon: 'sunbeam-checklist' };
    const buttons = [{ name: 'toggle-walkthroughs', serial: 3, title: 'Show walkthroughs' }];
    const msg = parseWebviewMessage({
      type: 'rendered',
      items: [],
      walkthroughToggle: toggle,
      planToggle: plans,
      buttons,
    });
    assert.ok(msg?.type === 'rendered');
    assert.deepEqual(msg.walkthroughToggle, toggle);
    assert.deepEqual(msg.planToggle, plans);
    assert.deepEqual(msg.buttons, buttons);
    assert.equal(msg.toolToggle, undefined);
    const bare = parseWebviewMessage({ type: 'rendered', items: [] });
    assert.ok(bare?.type === 'rendered');
    assert.deepEqual(bare.buttons, [], 'missing buttons: none');
  });
});

suite('chat walkthrough and plan settings (#120, #122)', () => {
  test('declared like the tool-calls one: a visible boolean, on by default', () => {
    const pkg = JSON.parse(
      readFileSync(path.resolve(__dirname, '../../../package.json'), 'utf8'),
    ) as {
      contributes: {
        configuration: {
          properties: Record<string, { type: string; default: unknown; included?: boolean }>;
        };
      };
    };
    const props = pkg.contributes.configuration.properties;
    for (const key of [
      'sunbeam.chat.showToolCalls',
      'sunbeam.chat.showWalkthroughs',
      'sunbeam.chat.showPlans',
    ]) {
      const prop = props[key];
      assert.ok(prop, key);
      assert.equal(prop.type, 'boolean', key);
      assert.equal(prop.default, true, key);
      assert.notEqual(prop.included, false, `${key} is visible in Settings`);
    }
  });
});

suite('interaction broker (chat cards)', () => {
  const never: InteractionBroker = {
    requestPermission: () => new Promise(() => undefined),
    elicit: () => new Promise(() => undefined),
  };
  const request = {
    sessionId: 's',
    title: 'Run tests?',
    options: [
      { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
      { optionId: 'no', name: 'Reject', kind: 'reject_once' },
    ],
    raw: {},
  };

  test('a card answers with an offered option; the transcript keeps the outcome', async () => {
    const { store } = setup();
    const broker = new TrackingBroker(store, never);
    const answer = broker.requestPermission(request, new AbortController().signal);
    const [key] = broker.pendingKeys;
    assert.ok(key);
    assert.equal(store.get('s')?.state, 'requires_action');
    assert.equal(broker.answerPermission(key, 'not-offered'), false, 'unknown options are refused');
    assert.equal(broker.answerPermission(key, 'yes'), true);
    assert.deepEqual(await answer, { outcome: 'selected', optionId: 'yes' });
    assert.equal(store.interaction(key)?.outcome, 'Allow');
    assert.equal(store.get('s')?.pendingRequests.length, 0);
    assert.equal(broker.answerPermission(key, 'no'), false, 'answered once');
  });

  test('turn cancellation answers pending requests with cancelled', async () => {
    const { store } = setup();
    const broker = new TrackingBroker(store, never);
    const abort = new AbortController();
    const answer = broker.requestPermission(request, abort.signal);
    const elicit = broker.elicit(
      { sessionId: 's', mode: 'form', message: 'Name?', raw: {} },
      abort.signal,
    );
    abort.abort();
    assert.deepEqual(await answer, { outcome: 'cancelled' });
    assert.deepEqual(await elicit, { action: 'cancel' });
    const outcomes = [...(store.get('s')?.interactions.values() ?? [])].map((i) => i.outcome);
    assert.deepEqual(outcomes, ['Cancelled', 'Cancelled']);
  });

  test('accepted elicitation answers are kept and shown with labels (#95)', async () => {
    const { store, ctx } = setup();
    const broker = new TrackingBroker(store, never);
    const signal = new AbortController().signal;
    const schema = {
      type: 'object',
      properties: {
        color: { type: 'string', oneOf: [{ const: 'b', title: 'Blue' }] },
        tags: { type: 'array', items: { anyOf: [{ const: 'x', title: 'Ex' }, { const: 'y' }] } },
        loud: { type: 'boolean' },
        count: { type: 'integer', title: 'How many' },
        note: { type: 'string' },
      },
      required: ['color'],
    };
    const accepted = broker.elicit(
      { sessionId: 's', mode: 'form', message: 'Pick', requestedSchema: schema, raw: {} },
      signal,
    );
    const declined = broker.elicit(
      { sessionId: 's', mode: 'form', message: 'Again?', requestedSchema: schema, raw: {} },
      signal,
    );
    const [k1, k2] = broker.pendingKeys;
    assert.ok(k1 && k2);
    const content = { color: 'b', tags: ['x', 'y'], loud: false, count: 3, bogus: { a: 1 } };
    broker.answerElicitation(k1, { action: 'accept', content });
    broker.answerElicitation(k2, { action: 'decline' });
    await Promise.all([accepted, declined]);
    assert.deepEqual(
      store.interaction(k1)?.answers,
      { color: 'b', tags: ['x', 'y'], loud: false, count: 3 },
      'malformed values are dropped',
    );
    assert.equal(store.interaction(k2)?.answers, undefined, 'declined: no answers');

    const cards = chatItems(ctx, store.get('s')!).filter((i) => i.kind === 'elicitation');
    assert.deepEqual(
      cards.map((c) => [c.outcome, c.answers]),
      [
        ['Accepted', { color: 'Blue', tags: 'Ex, y', loud: 'No', count: '3' }],
        ['Declined', undefined],
      ],
    );
  });

  test('requests of unknown sessions go to the fallback broker', async () => {
    const { store } = setup();
    const fallback: InteractionBroker = {
      requestPermission: () => Promise.resolve({ outcome: 'selected', optionId: 'no' }),
      elicit: () => Promise.resolve({ action: 'decline' }),
    };
    const broker = new TrackingBroker(store, fallback);
    assert.deepEqual(
      await broker.requestPermission(
        { ...request, sessionId: 'other' },
        new AbortController().signal,
      ),
      { outcome: 'selected', optionId: 'no' },
    );
    assert.deepEqual(
      await broker.elicit({ mode: 'form', message: 'x', raw: {} }, new AbortController().signal),
      { action: 'decline' },
      'session-less elicitation',
    );
  });
});

suite('transcript follows new content at the bottom (#30)', () => {
  // A 500 px view over `height` px of content, scrolled to `top`.
  const at = (top: number, height = 2000) => ({
    scrollTop: top,
    scrollHeight: height,
    clientHeight: 500,
  });

  test('pinned at first; growth below the view does not unpin', () => {
    const pin = new ScrollPin();
    assert.equal(pin.pinned, true);
    pin.onScroll(at(1500)); // the webview scrolled to the bottom
    // More content arrived (no scroll event), then the webview scrolled again: still pinned.
    pin.onScroll(at(3500, 4000));
    assert.equal(pin.pinned, true);
  });

  test('scrolling up unpins; scrolling down short of the bottom stays unpinned; the bottom re-pins', () => {
    const pin = new ScrollPin();
    pin.onScroll(at(1500));
    pin.onScroll(at(1200));
    assert.equal(pin.pinned, false, 'scrolled up');
    pin.onScroll(at(1300));
    assert.equal(pin.pinned, false, 'scrolled down, not to the bottom');
    pin.onScroll(at(1500 - BOTTOM_SLOP));
    assert.equal(pin.pinned, true, 'back within the slop of the bottom');
  });

  test('a small move up within the slop keeps following', () => {
    const pin = new ScrollPin();
    pin.onScroll(at(1500));
    pin.onScroll(at(1500 - BOTTOM_SLOP + 1));
    assert.equal(pin.pinned, true);
  });

  test('content shrinking clamps the position at the bottom: still pinned', () => {
    const pin = new ScrollPin();
    pin.onScroll(at(1500));
    pin.onScroll(at(1000, 1500)); // a details element above was closed
    assert.equal(pin.pinned, true);
  });

  test('jumping to an item unpins unless it lands at the bottom; a snapshot pins', () => {
    const pin = new ScrollPin();
    pin.onScroll(at(1500));
    pin.unpin();
    pin.onScroll(at(600));
    assert.equal(pin.pinned, false);
    pin.pin();
    assert.equal(pin.pinned, true);
    pin.unpin();
    pin.onScroll(at(1500));
    assert.equal(pin.pinned, true, 'the item was at the bottom');
  });
});

suite('shell tool calls (#112)', () => {
  const call = (status: string) => ({
    type: 'ToolCallUpsert' as const,
    toolCallId: 'sh',
    replace: false,
    patch: {
      title: "python3 - <<'EOF'",
      kind: 'execute',
      status,
      rawInput: { command: "python3 - <<'EOF'\nprint(1)\nEOF", description: 'Patch the config' },
      content: [{ type: 'content', content: { type: 'text', text: 'Patch the config' } }],
    },
  });

  test('titled with the description; the command is highlighted code; the description echo is dropped', () => {
    const { store, ctx } = setup();
    const seen: string[] = [];
    store.onDidUpdateToolCall((c) => seen.push(`${c.sessionId}:${c.toolCall.status ?? ''}`));
    store.apply('s', [call('pending')]);
    const tool = chatItems(ctx, store.get('s')!)[0];
    assert.ok(tool?.kind === 'tool');
    assert.equal(tool.title, 'Patch the config');
    assert.deepEqual(tool.blocks, [
      {
        type: 'command',
        segments: [
          { lang: 'bash', text: "python3 - <<'EOF'\n" },
          { lang: 'python', text: 'print(1)\n' },
          { lang: 'bash', text: 'EOF' },
        ],
      },
    ]);
    assert.deepEqual(seen, ['s:pending']);
  });

  test('measured changes: a card block, Modified Files and the ended turn walkthrough', () => {
    const { store, ctx } = setup();
    store.apply('s', [call('pending'), call('completed')]);
    store.recordTurnEnd('s', 'end_turn');
    store.recordShellChanges('s', 'sh', {
      files: [
        { path: '/repo/a.py', kind: 'modified', repo: '/repo', before: 't1', after: 't2' },
        { path: '/repo/b.txt', kind: 'added' },
      ],
      overlap: true,
    });
    const node = store.get('s')!;
    assert.deepEqual(node.modifiedFiles.get('/repo/a.py')?.sources, ['shell']);
    const end = node.transcript.at(-1);
    assert.ok(end?.kind === 'turnEnd');
    assert.deepEqual(
      end.summary?.files.map((f) => f.path),
      ['/repo/a.py', '/repo/b.txt'],
    );
    assert.equal(node.modifiedFiles.get('/repo/b.txt')?.kind, 'added');
    const tool = chatItems(ctx, node).find((i) => i.kind === 'tool');
    assert.ok(tool?.kind === 'tool');
    assert.deepEqual(
      tool.blocks.find((b) => b.type === 'changes'),
      {
        type: 'changes',
        files: [
          { label: 'a.py', kind: 'modified', diff: true },
          { label: 'b.txt', kind: 'added', diff: false },
        ],
        overlap: true,
      },
    );
  });
});

suite('expanding a group at the bottom keeps its line in view (#118)', () => {
  test('following hides the line only when the content below it is taller than the view', () => {
    // View 500px; the line at 1000px. Content to 1400px: the bottom view starts at 900, the line shows.
    assert.equal(followingHides(1000, { scrollHeight: 1400, clientHeight: 500 }), false);
    // Content to 2000px: the bottom view starts at 1500, above it the line is gone.
    assert.equal(followingHides(1000, { scrollHeight: 2000, clientHeight: 500 }), true);
    // Content shorter than the view: nothing scrolls.
    assert.equal(followingHides(0, { scrollHeight: 300, clientHeight: 500 }), false);
  });
});
