/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import {
  addRegistryEntry,
  entryFromForm,
  formErrors,
  formFromEntry,
  newHarnessId,
  putEntry,
  rawEntries,
  registryCatalog,
  removeEntry,
  setEnabledEntry,
  type HarnessForm,
} from '../../src/harness/harnessCatalog';
import { buildHarnessDefinitions } from '../../src/harness/resolve';
import { type RegistryDocument } from '../../src/harness/types';

/** Shapes from the live registry (2026-12-11), trimmed. */
const REGISTRY: RegistryDocument = {
  agents: [
    { id: 'codex-acp', name: 'Codex', distribution: { npx: { package: 'codex-acp@1' } } },
    { id: 'zed-thing', name: 'Zed Thing', distribution: { npx: { package: 'zed@1' } } },
    {
      id: 'gemini',
      name: 'Gemini CLI',
      distribution: { npx: { package: '@google/gemini-cli@1' } },
    },
    {
      id: 'opencode',
      name: 'OpenCode',
      version: '1.2',
      description: 'Open source agent',
      distribution: {
        binary: { 'darwin-aarch64': { archive: 'https://x.invalid/a.zip', cmd: './oc' } },
      },
    },
    {
      id: 'opencode-v2',
      name: 'OpenCode (legacy ID)',
      description: 'Compatibility entry. Select OpenCode (opencode) for new installations.',
      distribution: { npx: { package: 'opencode@1' } },
    },
    {
      id: 'kimi',
      name: 'Kimi CLI',
      description: 'Archived by Moonshot AI. Use Kimi Code instead',
      distribution: { uvx: { package: 'kimi' } },
    },
    {
      id: 'kiro',
      name: 'Kiro',
      distribution: {
        binary: { 'linux-x86_64': { archive: 'https://x.invalid/k.zip', cmd: './kiro' } },
      },
    },
    { id: 'goose', name: 'goose', distribution: { npx: { package: 'goose@1' } } },
  ],
};

const form = (over: Partial<HarnessForm> = {}): HarnessForm => ({
  ...formFromEntry(undefined),
  ...over,
});

suite('Manage Harnesses: registry catalog (#160)', () => {
  test('Popular first in the chosen order, then the others by name, legacy and unavailable at the bottom', () => {
    const defs = buildHarnessDefinitions(
      REGISTRY,
      [{ id: 'my-gemini', registryId: 'gemini', displayName: 'Gemini' }],
      'darwin-aarch64',
    );
    const catalog = registryCatalog(REGISTRY, 'darwin-aarch64', defs);
    assert.deepEqual(
      catalog.map((e) => [e.group, e.agentId]),
      [
        ['popular', 'opencode'],
        ['popular', 'goose'],
        ['popular', 'gemini'],
        ['available', 'codex-acp'],
        ['available', 'zed-thing'],
        ['other', 'kimi'],
        ['other', 'kiro'],
        ['other', 'opencode-v2'],
      ],
    );
    const byId = new Map(catalog.map((e) => [e.agentId, e]));
    assert.deepEqual(byId.get('codex-acp')!.addedAs, { id: 'codex', name: 'Codex', builtin: true });
    assert.deepEqual(byId.get('gemini')!.addedAs, {
      id: 'my-gemini',
      name: 'Gemini',
      builtin: false,
    });
    assert.equal(byId.get('opencode')!.addedAs, undefined);
    assert.deepEqual(byId.get('opencode')!.kinds, ['binary']);
    assert.equal(
      byId.get('kiro')!.note,
      'No Kiro binary is published for this platform (darwin-aarch64).',
    );
    assert.equal(byId.get('kiro')!.addable, false);
    assert.equal(byId.get('kimi')!.note, 'Legacy: Archived by Moonshot AI. Use Kimi Code instead');
    assert.equal(byId.get('kimi')!.addable, true, 'legacy agents can still be added');
    assert.match(byId.get('opencode-v2')!.note!, /^Legacy: Compatibility entry/);
  });

  test('no registry: an empty catalog', () => {
    assert.deepEqual(registryCatalog(undefined, 'darwin-aarch64', []), []);
  });
});

suite('Manage Harnesses: settings list edits (#160)', () => {
  test('rawEntries keeps only object entries', () => {
    assert.deepEqual(rawEntries([{ id: 'a' }, 'x', null, [1], 3]), [{ id: 'a' }]);
    assert.deepEqual(rawEntries(undefined), []);
  });

  test('a registry agent gets its id, or the next free one', () => {
    assert.equal(newHarnessId('opencode', new Set()), 'opencode');
    assert.equal(newHarnessId('opencode', new Set(['opencode', 'opencode-2'])), 'opencode-3');
    assert.equal(newHarnessId('we!rd id', new Set()), 'we-rd-id');
    const added = addRegistryEntry([{ id: 'x', command: 'x' }], 'goose', new Set(['goose']));
    assert.equal(added.id, 'goose-2');
    assert.deepEqual(added.list, [
      { id: 'x', command: 'x' },
      { id: 'goose-2', registryId: 'goose' },
    ]);
  });

  test('enabled: false is added and removed; an entry left with only its id goes', () => {
    let list = setEnabledEntry([], 'codex', false);
    assert.deepEqual(list, [{ id: 'codex', enabled: false }]);
    list = setEnabledEntry(list, 'codex', true);
    assert.deepEqual(list, [], 'a built-in without overrides needs no entry');
    list = setEnabledEntry([{ id: 'oc', registryId: 'opencode' }], 'oc', false);
    assert.deepEqual(list, [{ id: 'oc', registryId: 'opencode', enabled: false }]);
    assert.deepEqual(setEnabledEntry(list, 'oc', true), [{ id: 'oc', registryId: 'opencode' }]);
    assert.deepEqual(setEnabledEntry([], 'codex', true), []);
    assert.deepEqual(removeEntry(list, 'oc'), []);
  });

  test('the form round-trips an entry; keys it does not edit are kept', () => {
    const entry = {
      id: 'oc',
      registryId: 'opencode',
      enabled: false,
      icon: 'rocket',
      displayName: 'OC',
      args: ['acp', '--port', '0'],
      env: { TOKEN: '${env:OC_TOKEN}', DEBUG: '1' },
      cwdPolicy: 'home',
      agentInstructions: '',
      presets: [{ id: 'fast', label: 'Fast', configOptions: { model: 'small' } }],
      mcpServers: { files: { command: 'mcp-files' } },
    };
    const f = formFromEntry(entry);
    assert.equal(f.instructionsMode, 'off');
    assert.deepEqual(f.env, [
      { name: 'TOKEN', value: '${env:OC_TOKEN}' },
      { name: 'DEBUG', value: '1' },
    ]);
    assert.deepEqual(entryFromForm('oc', entry, f), entry);
    // Arguments survive exactly: empty and space-padded ones too (#160 review).
    const odd = { id: 'x', command: 'x', args: ['', '  two words  ', '--flag'] };
    assert.deepEqual(entryFromForm('x', odd, formFromEntry(odd)), odd);
    // An explicit empty list (no arguments) differs from none set (the defaults).
    assert.deepEqual(formFromEntry({ id: 'codex', args: [] }).args, []);
    assert.equal(formFromEntry({ id: 'codex' }).args, null);
    assert.deepEqual(entryFromForm('codex', { id: 'codex', args: [] }, form({ args: [] })), {
      id: 'codex',
      args: [],
    });
    assert.deepEqual(formErrors(f, { taken: new Set(), needsCommand: false }), []);
  });

  test('emptied fields remove their keys, so the harness falls back to its defaults', () => {
    const before = {
      id: 'codex',
      command: 'x',
      args: ['a'],
      env: { A: '1' },
      agentInstructions: 'Be brief.',
    };
    assert.deepEqual(entryFromForm('codex', before, form()), { id: 'codex' });
    assert.deepEqual(
      entryFromForm('codex', before, form({ instructionsMode: 'custom', agentInstructions: 'Hi' })),
      { id: 'codex', agentInstructions: 'Hi' },
    );
    assert.deepEqual(putEntry([{ id: 'a' }, { id: 'codex', command: 'y' }], { id: 'codex' }), [
      { id: 'a' },
      { id: 'codex' },
    ]);
    assert.deepEqual(putEntry([{ id: 'a' }], { id: 'b', command: 'b' }), [
      { id: 'a' },
      { id: 'b', command: 'b' },
    ]);
  });

  test('a template in a preset does not block saving the form; invalid parts do (#168)', () => {
    const target = { taken: new Set<string>(), needsCommand: false };
    const preset = {
      id: 'p',
      configOptions: { model: '${env:MODEL}' },
      startupCommands: ['/login ${env:TOKEN}'],
    };
    assert.deepEqual(formErrors(form({ presets: JSON.stringify([preset]) }), target), []);
    const errors = formErrors(
      form({
        presets: JSON.stringify([{ ...preset, startupCommands: ['/login ${env:TOKEN}', 7] }]),
      }),
      target,
    );
    assert.equal(errors.length, 1);
    assert.match(errors[0] ?? '', /^Presets\[0\]\.startupCommands\[1\]: expected/);
  });

  test('form errors: id, command, env names, presets and MCP servers JSON', () => {
    const taken = new Set(['codex']);
    assert.deepEqual(
      formErrors(form({ command: 'x' }), { newId: 'bad id', taken, needsCommand: true }),
      ['The id uses letters, digits, ".", "_" or "-" (at most 64).'],
    );
    assert.deepEqual(
      formErrors(form({ command: 'x' }), { newId: 'codex', taken, needsCommand: true }),
      ['A harness with the id "codex" already exists.'],
    );
    assert.deepEqual(formErrors(form(), { newId: 'mine', taken, needsCommand: true }), [
      'Enter the command to launch.',
    ]);
    assert.deepEqual(
      formErrors(
        form({
          env: [
            { name: 'OK', value: '' },
            { name: '1BAD', value: 'x' },
            { name: '', value: 'x' },
            { name: 'OK', value: 'y' },
          ],
          presets: '{"id": 1}',
          mcpServers: '[',
        }),
        { taken, needsCommand: false },
      ).map((e) => e.replace(/MCP servers: .*/, 'MCP servers: <parse error>')),
      [
        '"1BAD" is not an environment variable name.',
        'An environment variable has no name.',
        'The environment variable OK is listed twice.',
        'Presets: expected a JSON array of presets.',
        'MCP servers: <parse error>',
      ],
    );
    const presetWarnings = formErrors(form({ presets: '[{"label": "No id"}]', mcpServers: '[]' }), {
      taken,
      needsCommand: false,
    });
    assert.equal(presetWarnings.length, 2);
    assert.match(presetWarnings[0]!, /^Presets\[0\]/);
    assert.equal(presetWarnings[1], 'MCP servers: expected a JSON object of servers by name.');
    // The session parser's checks (#160 review): an entry sessions would leave out is an error.
    assert.deepEqual(
      formErrors(
        form({ mcpServers: '{"broken": {}, "ok": {"command": "x"}, "odd": {"type": "ftp"}}' }),
        {
          taken,
          needsCommand: false,
        },
      ),
      [
        'MCP servers["broken"]: needs a "command" (stdio) or a "url" (http, sse).',
        'MCP servers["odd"]: unknown type "ftp" (expected stdio, http or sse).',
      ],
    );
  });
});
