/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { type RawSessionUpdate } from '../../src/acp/types';
import { createV1Adapter, createV2Adapter } from '../../src/model/adapters/adapters';
import { type InternalEvent } from '../../src/model/events';
import { MemoryLogger } from '../support/fakes';

const u = (sessionUpdate: string, rest: Record<string, unknown> = {}): RawSessionUpdate => ({
  sessionUpdate,
  ...rest,
});
const text = (t: string) => ({ type: 'text', text: t });

suite('ProtocolAdapterV1', () => {
  const logger = new MemoryLogger();
  const a = createV1Adapter(logger);
  const one = (update: RawSessionUpdate): InternalEvent => {
    const events = a.adapt(update);
    assert.equal(events.length, 1, JSON.stringify(events));
    return events[0]!;
  };

  test('message chunks (with and without messageId)', () => {
    assert.deepEqual(one(u('user_message_chunk', { content: text('hi') })), {
      type: 'MessageChunk',
      role: 'user',
      messageId: undefined,
      text: 'hi',
      attachments: undefined,
    });
    assert.deepEqual(one(u('agent_message_chunk', { messageId: 'm1', content: text('a') })), {
      type: 'MessageChunk',
      role: 'agent',
      messageId: 'm1',
      text: 'a',
      attachments: undefined,
    });
    const thought = one(
      u('agent_thought_chunk', { content: { type: 'image', data: 'x', mimeType: 'image/png' } }),
    );
    assert.equal(thought.type === 'MessageChunk' && thought.role, 'thought');
    assert.equal(
      thought.type === 'MessageChunk' && thought.text,
      '',
      'images are shown inline (#59), not as text',
    );
    assert.equal(thought.type === 'MessageChunk' && thought.attachments?.length, 1);
  });

  test('tool_call replaces, tool_call_update patches (null clears)', () => {
    const created = one(
      u('tool_call', {
        toolCallId: 't',
        title: 'Edit',
        kind: 'edit',
        status: 'pending',
        content: [],
        locations: [{ path: '/a', line: 2 }],
      }),
    );
    assert.equal(created.type, 'ToolCallUpsert');
    assert.equal(created.replace, true);
    assert.deepEqual(created.patch.locations, [{ path: '/a', line: 2 }]);
    const upd = one(u('tool_call_update', { toolCallId: 't', status: 'completed', title: null }));
    assert.equal(upd.type === 'ToolCallUpsert' && upd.replace, false);
    assert.equal(upd.type === 'ToolCallUpsert' && upd.patch.status, 'completed');
    assert.equal(upd.type === 'ToolCallUpsert' && upd.patch.title, null);
    assert.equal(upd.type === 'ToolCallUpsert' && upd.patch.kind, undefined);
  });

  test('legacy plan, plan_update (items + markdown), plan_removed', () => {
    assert.deepEqual(
      one(u('plan', { entries: [{ content: 'x', priority: 'high', status: 'pending' }] })),
      {
        type: 'PlanUpsert',
        plan: {
          planId: '__legacy',
          type: 'items',
          entries: [{ content: 'x', priority: 'high', status: 'pending' }],
        },
      },
    );
    assert.deepEqual(
      one(
        u('plan_update', {
          plan: { type: 'markdown', planId: 'p', content: '# P', path: '/p.md' },
        }),
      ),
      {
        type: 'PlanUpsert',
        plan: { planId: 'p', type: 'markdown', content: '# P', path: '/p.md' },
      },
    );
    assert.deepEqual(one(u('plan_removed', { planId: 'p' })), { type: 'PlanRemoved', planId: 'p' });
  });

  test('an unknown plan type is kept raw, not dropped', () => {
    const e = one(u('plan_update', { plan: { type: 'kanban', planId: 'k', columns: [] } }));
    assert.equal(e.type === 'PlanUpsert' && e.plan.type, 'kanban');
    assert.deepEqual(e.type === 'PlanUpsert' && 'raw' in e.plan && e.plan.raw, {
      type: 'kanban',
      planId: 'k',
      columns: [],
    });
  });

  test('modes, config options (id/group), commands, title', () => {
    assert.deepEqual(one(u('current_mode_update', { currentModeId: 'plan' })), {
      type: 'ModeChanged',
      modeId: 'plan',
    });
    const cfg = one(
      u('config_option_update', {
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            currentValue: 'b',
            options: [
              { group: 'g1', name: 'Fast', options: [{ value: 'a', name: 'A' }] },
              { group: 'g2', name: 'Smart', options: [{ value: 'b', name: 'B' }] },
            ],
          },
          {
            id: 'collab',
            name: 'Collaboration',
            category: 'collaboration_mode',
            type: 'boolean',
            currentValue: true,
          },
        ],
      }),
    );
    assert.equal(cfg.type, 'ConfigOptionsReplaced');
    assert.equal(cfg.options[0]!.grouped, true);
    assert.deepEqual(cfg.options[0]!.choices[1], {
      value: 'b',
      name: 'B',
      description: undefined,
      groupId: 'g2',
      groupName: 'Smart',
    });
    assert.equal(cfg.options[1]!.category, 'other', 'unknown category → other (#10)');
    assert.equal(cfg.options[1]!.rawCategory, 'collaboration_mode');
    assert.ok(logger.lines.some((l) => l.includes('collaboration_mode')));

    assert.deepEqual(
      one(
        u('available_commands_update', {
          availableCommands: [{ name: 'review', description: 'Review', input: { hint: 'path' } }],
        }),
      ),
      {
        type: 'CommandsChanged',
        commands: [{ name: 'review', description: 'Review', inputHint: 'path' }],
      },
    );
    assert.deepEqual(one(u('session_info_update', { title: 'T', updatedAt: null })), {
      type: 'TitleChanged',
      title: 'T',
      updatedAt: null,
    });
  });

  test('each unknown config category is logged once per logger (#220)', () => {
    const log = new MemoryLogger();
    const adapter = createV1Adapter(log);
    const update = (category: string) =>
      adapter.adapt(
        u('config_option_update', {
          configOptions: [{ id: 'x', name: 'X', category, type: 'boolean', currentValue: true }],
        }),
      );
    const logged = (category: string) =>
      log.lines.filter((l) => l.includes(`category "${category}"`)).length;
    update('collaboration_mode');
    update('collaboration_mode');
    update('collaboration_mode');
    update('vibe');
    update('vibe');
    assert.equal(logged('collaboration_mode'), 1);
    assert.equal(logged('vibe'), 1);
    // Another logger is a separate record, so tests never depend on order.
    const other = new MemoryLogger();
    createV1Adapter(other).adapt(
      u('config_option_update', {
        configOptions: [{ id: 'x', name: 'X', category: 'collaboration_mode' }],
      }),
    );
    assert.ok(other.lines.some((l) => l.includes('collaboration_mode')));
  });

  test('prompt suggestions (#88): text, resource links as file links, blanks and duplicates dropped', () => {
    assert.deepEqual(
      one(
        u('prompt_suggestions_update', {
          suggestions: [
            { prompt: [text('Run the tests')] },
            {
              prompt: [
                text('Review '),
                { type: 'resource_link', uri: 'file:///w/a.ts', name: 'a.ts' },
              ],
            },
            { prompt: [text('  ')] },
            { prompt: [text('Run the tests')] },
            'junk',
            { prompt: 'junk' },
          ],
        }),
      ),
      {
        type: 'PromptSuggestionsReplaced',
        suggestions: ['Run the tests', 'Review [a.ts](file:///w/a.ts)'],
      },
    );
    assert.deepEqual(one(u('prompt_suggestions_update', { suggestions: [] })), {
      type: 'PromptSuggestionsReplaced',
      suggestions: [],
    });
    assert.deepEqual(one(u('prompt_suggestions_update', {})), {
      type: 'PromptSuggestionsReplaced',
      suggestions: [],
    });
  });

  test('usage: v1 is a snapshot — omitted cost means unknown', () => {
    assert.deepEqual(
      one(u('usage_update', { used: 1, size: 10, cost: { amount: 0.5, currency: 'USD' } })),
      {
        type: 'UsageChanged',
        used: 1,
        size: 10,
        cost: { amount: 0.5, currency: 'USD' },
      },
    );
    assert.deepEqual(one(u('usage_update', { used: 2, size: 10 })), {
      type: 'UsageChanged',
      used: 2,
      size: 10,
      cost: null,
    });
  });

  test('subagent_update patch semantics', () => {
    const e = one(
      u('subagent_update', {
        sessionId: 'c',
        title: 'T',
        cwd: null,
        state: { state: 'idle', stopReason: 'end_turn' },
        capabilities: { cancel: {} },
      }),
    );
    assert.deepEqual(e, {
      type: 'SubagentUpsert',
      childId: 'c',
      patch: {
        title: 'T',
        description: undefined,
        cwd: null,
        additionalDirectories: undefined,
        state: { state: 'idle', stopReason: 'end_turn' },
        canCancel: true,
      },
    });
    const noCancel = one(u('subagent_update', { sessionId: 'c', capabilities: {} }));
    assert.equal(
      noCancel.type === 'SubagentUpsert' && noCancel.patch.canCancel,
      false,
      'omitted cancel inside capabilities = not allowed',
    );
  });

  test('session messages, notices, compaction', () => {
    assert.deepEqual(
      one(
        u('session_message', { messageId: 'sm', senderSessionId: 'c', content: [text('hello')] }),
      ),
      {
        type: 'SessionMessage',
        messageId: 'sm',
        senderSessionId: 'c',
        recipientSessionId: undefined,
        text: 'hello',
        chunk: false,
      },
    );
    assert.equal(
      one(u('session_message_chunk', { messageId: 'sm', content: text('!') })).type,
      'SessionMessage',
    );
    assert.deepEqual(one(u('notice', { severity: 'warning', title: 'Careful' })), {
      type: 'Notice',
      severity: 'warning',
      title: 'Careful',
      description: undefined,
    });
    assert.deepEqual(one(u('compaction_update', { compactionId: 'c1', status: 'completed' })), {
      type: 'Compaction',
      compactionId: 'c1',
      status: 'completed',
      error: undefined,
    });
    assert.deepEqual(
      a.adapt(u('compaction_summary_chunk', { compactionId: 'c1', content: text('s') })),
      [{ type: 'CompactionSummaryChunk', compactionId: 'c1', text: 's' }],
    );
  });

  test('unknown variants are kept raw; failing mappings never throw', () => {
    assert.deepEqual(a.adapt(u('future_variant', { x: 1 })), [
      {
        type: 'Unknown',
        variant: 'future_variant',
        raw: { sessionUpdate: 'future_variant', x: 1 },
      },
    ]);
    // A getter that throws while being mapped still yields an Unknown event.
    const hostile = u('usage_update');
    Object.defineProperty(hostile, 'used', {
      get() {
        throw new Error('boom');
      },
      enumerable: true,
    });
    const events = a.adapt(hostile);
    assert.equal(events[0]!.type, 'Unknown');
    assert.ok(logger.lines.some((l) => l.includes('boom')));
  });

  test('setup results: config options, legacy modes, commands', () => {
    const events = a.adaptSetup({
      sessionId: 's',
      configOptions: [
        {
          id: 'm',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'a',
          options: [{ value: 'a', name: 'A' }],
        },
      ],
      modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] },
      raw: {},
    });
    assert.deepEqual(
      events.map((e) => e.type),
      ['ConfigOptionsReplaced', 'ModesReplaced'],
    );
  });
});

suite('ProtocolAdapterV2', () => {
  const logger = new MemoryLogger();
  const a = createV2Adapter(logger);
  const one = (update: RawSessionUpdate): InternalEvent => {
    const events = a.adapt(update);
    assert.equal(events.length, 1, JSON.stringify(events));
    return events[0]!;
  };

  test('whole-message upserts by messageId', () => {
    assert.deepEqual(one(u('user_message', { messageId: 'u1', content: [text('a'), text('b')] })), {
      type: 'MessageUpsert',
      role: 'user',
      messageId: 'u1',
      text: 'ab',
      attachments: undefined,
    });
    assert.equal(
      one(u('agent_message', { messageId: 'a1', content: [text('x')] })).type,
      'MessageUpsert',
    );
    assert.equal(one(u('agent_thought', { messageId: 't1' })).type, 'MessageUpsert');
  });

  test('tool_call_update is an upsert with omit/null/value; cancelled status; capabilities', () => {
    const e = one(
      u('tool_call_update', {
        toolCallId: 't',
        status: 'cancelled',
        content: null,
        capabilities: { cancel: {} },
      }),
    );
    assert.equal(e.type === 'ToolCallUpsert' && e.replace, false);
    assert.equal(e.type === 'ToolCallUpsert' && e.patch.status, 'cancelled');
    assert.equal(e.type === 'ToolCallUpsert' && e.patch.content, null);
    assert.equal(e.type === 'ToolCallUpsert' && e.patch.canCancel, true);
    assert.deepEqual(
      one(
        u('tool_call_content_chunk', {
          toolCallId: 't',
          content: { type: 'content', content: text('x') },
        }),
      ),
      {
        type: 'ToolCallContentChunk',
        toolCallId: 't',
        content: { type: 'content', content: text('x') },
      },
    );
  });

  test('state_update', () => {
    assert.deepEqual(
      one(
        u('state_update', {
          state: 'idle',
          stopReason: 'error',
          error: { code: -1, message: 'x' },
        }),
      ),
      {
        type: 'StateChanged',
        state: { state: 'idle', stopReason: 'error', error: { code: -1, message: 'x' } },
      },
    );
    assert.deepEqual(one(u('state_update', { state: 'requires_action' })), {
      type: 'StateChanged',
      state: { state: 'requires_action' },
    });
  });

  test('configId naming and groupId; modes are a config option category', () => {
    const e = one(
      u('config_option_update', {
        configOptions: [
          {
            configId: 'mode',
            name: 'Mode',
            category: 'mode',
            type: 'select',
            currentValue: 'x',
            options: [{ groupId: 'g', name: 'G', options: [{ value: 'x', name: 'X' }] }],
          },
        ],
      }),
    );
    assert.equal(e.type === 'ConfigOptionsReplaced' && e.options[0]!.id, 'mode');
    assert.equal(e.type === 'ConfigOptionsReplaced' && e.options[0]!.choices[0]!.groupId, 'g');
  });

  test('usage: cost is a patch (omitted = unchanged, null = cleared)', () => {
    const omitted = one(u('usage_update', { used: 1, size: 2 }));
    assert.equal(omitted.type === 'UsageChanged' && omitted.cost, undefined);
    const cleared = one(u('usage_update', { used: 1, size: 2, cost: null }));
    assert.equal(cleared.type === 'UsageChanged' && cleared.cost, null);
  });

  test('replay_complete, terminal display, plans, subagents, unknown "_" variants', () => {
    assert.deepEqual(one(u('replay_complete')), { type: 'ReplayComplete' });
    // Agent terminals reach the model (#25: they were passed through as Unknown).
    assert.deepEqual(one(u('terminal_output_chunk', { terminalId: 't', data: 'eA==' })), {
      type: 'TerminalOutputChunk',
      terminalId: 't',
      dataBase64: 'eA==',
    });
    const term = one(
      u('terminal_update', { terminalId: 't', command: 'npm test', exitStatus: { exitCode: 0 } }),
    );
    assert.ok(term.type === 'TerminalUpsert');
    assert.equal(term.command, 'npm test');
    assert.deepEqual(term.exitStatus, {
      exitCode: 0,
      signal: null,
    });
    assert.equal(
      one(u('plan_update', { plan: { type: 'items', planId: 'p', entries: [] } })).type,
      'PlanUpsert',
    );
    assert.equal(
      one(u('subagent_update', { sessionId: 'c', state: { state: 'unknown' } })).type,
      'SubagentUpsert',
    );
    assert.equal(one(u('_vendor_thing', { y: 1 })).type, 'Unknown');
  });
});
