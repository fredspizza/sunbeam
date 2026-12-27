/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import {
  agentRefusesNewConversation,
  isClearCommand,
  isNewConversationRefusal,
  newConversationCommand,
  settingsCommand,
  settingsCommandArgument,
} from '../../src/model/commands';
import { SessionStore } from '../../src/model/SessionStore';
import { MemoryLogger } from '../support/fakes';

function session(commands: string[]) {
  const store = new SessionStore({ logger: new MemoryLogger(), debounceMs: 1 });
  store.addSession(
    {
      id: 's',
      harnessId: 'claude-agent',
      cwd: '/work/s',
      additionalDirectories: [],
      archived: false,
      createdAt: '2026-01-01T00:00:00.000Z',
      lastSeenAt: '2026-01-01T00:00:00.000Z',
    },
    { connected: true, protocolVersion: 1 },
  );
  store.apply('s', [
    { type: 'CommandsChanged', commands: commands.map((name) => ({ name })) },
    {
      type: 'ConfigOptionsReplaced',
      options: [
        {
          id: 'fast',
          name: 'Fast mode',
          category: 'speed',
          type: 'boolean',
          currentValue: false,
          choices: [],
          grouped: false,
        },
      ],
    },
    {
      type: 'ModesReplaced',
      modes: {
        current: 'default',
        available: [
          { id: 'default', name: 'Ask' },
          { id: 'plan', name: 'Plan' },
        ],
      },
    },
  ]);
  store.flush();
  return store.getSession('s')!;
}

suite('slash commands (#41, #56)', () => {
  test('/clear is recognized with or without arguments', () => {
    assert.ok(isClearCommand('  /clear'));
    assert.ok(isClearCommand('/clear now'));
    assert.ok(!isClearCommand('/clearly'));
  });

  test('#178: /clear, /reset and /new with the text after them', () => {
    assert.deepEqual(newConversationCommand('/clear'), { name: 'clear', rest: '' });
    assert.deepEqual(newConversationCommand('/reset  fix it\n'), { name: 'reset', rest: 'fix it' });
    assert.deepEqual(newConversationCommand('/new\nline two'), { name: 'new', rest: 'line two' });
    assert.equal(newConversationCommand('/clearly'), undefined);
    assert.equal(newConversationCommand(' /clear'), undefined, 'not after leading whitespace');
    assert.equal(newConversationCommand('/Clear'), undefined, 'case-sensitive, as Claude Code');
  });

  test('#178: which agents refuse /clear', () => {
    const s = session([]);
    const as = (name: string, version?: string) => ({
      ...s,
      agentInfo: { name, ...(version ? { version } : {}) },
    });
    const claude = '@agentclientprotocol/claude-agent-acp';
    assert.ok(agentRefusesNewConversation(as(claude, '0.117.1'), 'clear'));
    assert.ok(agentRefusesNewConversation(as(claude, '1.0.0'), 'new'));
    assert.ok(agentRefusesNewConversation(as(claude), 'clear'), 'unknown version: current');
    assert.ok(
      agentRefusesNewConversation(as('@zed-industries/claude-code-acp', '0.120.0'), 'clear'),
    );
    assert.ok(!agentRefusesNewConversation(as(claude, '0.116.0'), 'clear'), 'older ones accept it');
    assert.ok(!agentRefusesNewConversation(as('mock-agent', '9.0.0'), 'clear'));
    assert.ok(!agentRefusesNewConversation(s, 'clear'), 'no agent info');
    const own = { ...as(claude, '0.117.1'), commands: [{ name: 'clear' }] };
    assert.ok(!agentRefusesNewConversation(own, 'clear'), "the user's own /clear runs");
  });

  test('#178: the refusal is recognized by its message', () => {
    const text =
      "/clear would start a new conversation that this session can't follow. Start a new session to clear the context.";
    assert.ok(isNewConversationRefusal(new Error(`Invalid request: ${text}`)));
    assert.ok(isNewConversationRefusal({ message: 'Invalid request', data: text }));
    assert.ok(!isNewConversationRefusal(new Error('Invalid request')));
  });

  test('settings commands: boolean options and legacy modes', () => {
    const s = session(['fast', 'mode']);
    assert.deepEqual(settingsCommand(s, '/fast on'), {
      optionId: 'fast',
      value: true,
      optionName: 'Fast mode',
      valueName: 'On',
    });
    assert.equal(settingsCommand(s, '/fast OFF')?.value, false);
    assert.equal(settingsCommand(s, '/fast maybe'), undefined, 'not a boolean value');
    assert.equal(
      settingsCommand(s, '/mode plan')?.optionId,
      '__legacy_mode',
      'legacy modes stand in',
    );
    assert.equal(settingsCommand(s, '/mode'), undefined, 'no value: the agent answers it');
    assert.equal(settingsCommand(s, 'fast on'), undefined, 'not a slash command');
  });

  test('only commands the agent advertises', () => {
    const s = session([]);
    assert.equal(settingsCommand(s, '/fast on'), undefined);
    assert.equal(settingsCommand(s, '/mode plan'), undefined);
  });

  test('settings command arguments: every value it accepts, the current one marked (#80)', () => {
    const s = session(['fast', 'mode', 'review']);
    const fast = settingsCommandArgument(s, 'FAST');
    assert.deepEqual(fast, {
      optionName: 'Fast mode',
      currentLabel: 'Off',
      choices: [
        { value: 'on', name: 'On', current: false },
        { value: 'off', name: 'Off', current: true },
      ],
    });
    const mode = settingsCommandArgument(s, 'mode')!;
    assert.deepEqual(
      mode.choices.map((c) => [c.value, c.name, c.current]),
      [
        ['default', 'Ask', true],
        ['plan', 'Plan', false],
      ],
    );
    assert.equal(mode.currentLabel, 'Ask');
    for (const [name, arg] of [
      ['fast', fast],
      ['mode', mode],
    ] as const)
      for (const c of arg.choices)
        assert.ok(settingsCommand(s, `/${name} ${c.value}`), `/${name} ${c.value} is accepted`);
    assert.equal(settingsCommandArgument(s, 'review'), undefined, 'not a settings command');
    assert.equal(settingsCommandArgument(s, 'model'), undefined, 'not advertised');
    assert.equal(
      settingsCommandArgument(session([]), 'fast'),
      undefined,
      'only commands the agent advertises',
    );
  });
});
