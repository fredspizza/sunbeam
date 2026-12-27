/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { inheritedOrigin, replacementPatches } from '../../src/model/replaceSession';
import { type SessionRecord } from '../../src/model/types';
import { LEGACY_MODE_OPTION_ID } from '../../src/model/config';
import { type HarnessProbeResult, type HarnessProbeState } from '../../src/model/harnessProbe';
import { type RepoInfo } from '../../src/git/WorktreeService';
import { describeStartOptions } from '../../src/views/newSessionPresentation';
import {
  type FormContext,
  type FormLookups,
  NewSessionFormModel,
} from '../../src/views/newSession/formModel';

const REPO: RepoInfo = {
  root: '/repo',
  branch: 'feature',
  head: 'abc1234',
  branches: ['feature', 'main'],
};

const context: FormContext = {
  harnesses: [
    { id: 'claude', displayName: 'Claude Agent' },
    {
      id: 'codex',
      displayName: 'Codex',
      launchError: 'codex-acp not found',
      startPresets: [{ id: 'rc', label: 'Remote', configOptions: [], startupCommands: [] }],
    },
  ],
  recentHarnesses: ['codex'],
  workspaceFolders: [{ name: 'repo', path: '/repo' }],
  recentFolders: ['/plain'],
};

function lookups(extra: Partial<FormLookups> = {}): FormLookups {
  return {
    repoInfo: (dir) => Promise.resolve(dir === '/repo' ? REPO : undefined),
    branchExists: (_root, name) => Promise.resolve(REPO.branches.includes(name)),
    isDirectory: (p) => Promise.resolve(p === '/repo' || p === '/plain'),
    exists: (p) => Promise.resolve(p === '/taken'),
    worktreeLocation: (root, branch) => `${root}.worktrees/${branch.replace(/\//g, '-')}`,
    now: () => new Date(2026, 11, 8, 9, 5),
    probe: () => ({ running: false }),
    ...extra,
  };
}

async function model(
  prefill?: ConstructorParameters<typeof NewSessionFormModel>[2],
  extra: Partial<FormLookups> = {},
) {
  const m = new NewSessionFormModel(context, lookups(extra), prefill);
  await m.init();
  return m;
}

suite('New Session form model (#32)', () => {
  test('defaults: last used harness, first folder, current checkout; fields follow the choices', async () => {
    const m = await model();
    let v = m.view();
    assert.equal(v.title, 'New Session');
    assert.equal(v.fields.harness.value, 'codex', 'last used first');
    assert.deepEqual(
      v.fields.harness.choices?.map((c) => c.value),
      ['codex', 'claude'],
    );
    assert.equal(v.fields.harness.hint, '⚠ codex-acp not found', 'launch problem shown');
    assert.equal(v.fields.preset.visible, true, 'Codex has presets');
    assert.deepEqual(
      v.fields.preset.choices?.map((c) => c.value),
      ['', 'rc'],
    );
    assert.equal(v.fields.folder.value, '/repo');
    assert.equal(v.fields.isolation.visible, true, 'a git folder');
    assert.equal(v.fields.isolation.value, 'current');
    assert.equal(v.fields.branch.visible, false);

    await m.change('harness', 'claude');
    v = m.view();
    assert.equal(v.fields.preset.visible, false, 'no presets');
    await m.change('folder', '/plain');
    assert.equal(m.view().fields.isolation.visible, false, 'not a git folder');
    await m.change('folder', '/nowhere');
    assert.equal(m.view().fields.folder.error, 'This folder does not exist.');
    await m.change('folder', 'relative/path');
    assert.equal(m.view().fields.folder.error, 'Enter an absolute path.');
  });

  test('new worktree: derived branch and location, live errors, edits stop the derivation', async () => {
    const m = await model();
    await m.change('isolation', 'worktree');
    let v = m.view();
    assert.equal(v.fields.branch.value, 'agent/codex-20261208-0905');
    assert.equal(v.fields.location.value, '/repo.worktrees/agent-codex-20261208-0905');
    assert.equal(v.fields.source.value, 'feature', 'the current branch');
    assert.deepEqual(
      v.fields.source.choices?.map((c) => c.value),
      ['feature', 'main'],
    );

    await m.change('branch', 'main');
    assert.equal(m.view().fields.branch.error, 'A branch named "main" already exists.');
    await m.change('branch', 'bad..name');
    assert.ok(m.view().fields.branch.error, 'invalid name');
    await m.change('branch', 'agent/x');
    v = m.view();
    assert.equal(v.fields.branch.error, undefined);
    assert.equal(v.fields.location.value, '/repo.worktrees/agent-x', 'location follows the branch');

    // The form re-sends text fields on Create: the same value is no edit (#32 regression).
    await m.change('location', '/repo.worktrees/agent-x');
    await m.change('branch', 'agent/y');
    assert.equal(m.view().fields.location.value, '/repo.worktrees/agent-y');

    await m.change('location', '/taken');
    assert.equal(m.view().fields.location.error, '/taken already exists.');
    await m.change('branch', 'agent/z');
    assert.equal(m.view().fields.location.value, '/taken', 'a typed location is kept');
    assert.equal(await m.validate(), false);
    await m.change('location', '/free');
    assert.equal(await m.validate(), true);
    await m.change('source', 'main');
    await m.change('prompt', '  do it  ');
    assert.equal(await m.validate(), true, 'the re-check keeps the chosen source');
    assert.deepEqual(m.toPlan(), {
      harnessId: 'codex',
      harnessName: 'Codex',
      folder: '/repo',
      worktree: { repoRoot: '/repo', branch: 'agent/z', source: 'main', path: '/free' },
      prompt: 'do it',
      title: 'free',
      presetId: undefined,
      mcpServers: 'default',
      replaces: undefined,
    });
  });

  test('another repository starts from its own current branch', async () => {
    const other: RepoInfo = { root: '/other', branch: 'main', branches: ['feature', 'main'] };
    const m = new NewSessionFormModel(
      { ...context, workspaceFolders: [{ name: 'other', path: '/other' }] },
      lookups({
        repoInfo: (dir) =>
          Promise.resolve(dir === '/repo' ? REPO : dir === '/other' ? other : undefined),
        isDirectory: () => Promise.resolve(true),
      }),
    );
    await m.init();
    await m.change('isolation', 'worktree');
    assert.equal(m.view().fields.source.value, 'main');
    await m.change('folder', '/repo');
    assert.equal(m.view().fields.source.value, 'feature', "not the previous repository's branch");
  });

  test('#237: the default preset and the harness default presets', async () => {
    const withPresets: FormContext = {
      ...context,
      harnesses: [
        {
          id: 'claude',
          displayName: 'Claude Agent',
          startPresets: [
            { id: 'opus', label: 'Opus', configOptions: [], startupCommands: [] },
            { id: 'plan', label: 'Plan', configOptions: [], startupCommands: [] },
          ],
        },
        ...context.harnesses.slice(1),
      ],
    };
    const open = async (
      designations: FormContext['designations'],
      prefill?: ConstructorParameters<typeof NewSessionFormModel>[2],
    ) => {
      const m = new NewSessionFormModel({ ...withPresets, designations }, lookups(), prefill);
      await m.init();
      return m;
    };
    // The global default wins over the most recently used harness (Codex).
    let m = await open({
      defaultPreset: { harness: 'claude', preset: 'opus' },
      harnessDefaults: { codex: 'rc', claude: 'plan' },
      review: [],
    });
    assert.equal(m.view().fields.harness.value, 'claude');
    assert.equal(m.view().fields.preset.value, 'opus');
    // Choosing a harness selects its default preset.
    await m.change('harness', 'codex');
    assert.equal(m.toPlan().presetId, 'rc');
    await m.change('harness', 'claude');
    assert.equal(m.toPlan().presetId, 'plan');
    // No global default: the most recent harness with its default preset.
    m = await open({ harnessDefaults: { codex: 'rc' }, review: [] });
    assert.equal(m.view().fields.harness.value, 'codex');
    assert.equal(m.toPlan().presetId, 'rc');
    // A missing default preset: the harness's default; a missing harness: the most recent one.
    m = await open({
      defaultPreset: { harness: 'claude', preset: 'gone' },
      harnessDefaults: { claude: 'plan' },
      review: [],
    });
    assert.equal(m.toPlan().presetId, 'plan');
    m = await open({ defaultPreset: { harness: 'removed' }, harnessDefaults: {}, review: [] });
    assert.equal(m.view().fields.harness.value, 'codex');
    assert.equal(m.toPlan().presetId, undefined);
    // A missing harness default preset: the harness defaults only.
    m = await open({ harnessDefaults: { codex: 'gone' }, review: [] });
    assert.equal(m.toPlan().presetId, undefined);
    // A prefill wins and keeps its own preset (none here).
    m = await open(
      {
        defaultPreset: { harness: 'claude', preset: 'opus' },
        harnessDefaults: { codex: 'rc' },
        review: [],
      },
      { harnessId: 'codex', folder: '/repo' },
    );
    assert.equal(m.view().fields.harness.value, 'codex');
    assert.equal(m.toPlan().presetId, undefined);
  });

  test('a new harness resets the preset and, unless edited, the branch name', async () => {
    const m = await model();
    await m.change('preset', 'rc');
    assert.equal(m.toPlan().presetId, 'rc');
    await m.change('harness', 'claude');
    assert.equal(m.toPlan().presetId, undefined);
    await m.change('isolation', 'worktree');
    assert.equal(m.view().fields.branch.value, 'agent/claude-20261208-0905');
  });

  test('current checkout: worktree errors do not block; busy and form errors', async () => {
    const m = await model();
    await m.change('isolation', 'worktree');
    await m.change('branch', 'main');
    await m.change('isolation', 'current');
    assert.equal(await m.validate(), true, 'worktree fields are ignored');
    assert.equal(m.toPlan().worktree, undefined);
    m.setBusy(false, 'The session did not start.');
    assert.equal(m.view().formError, 'The session did not start.');
    await m.change('prompt', 'x');
    assert.equal(m.view().formError, undefined, 'cleared by an edit');
  });

  test('title (#34): the folder name until typed; a cleared title goes back to the default', async () => {
    const m = await model();
    assert.equal(m.view().fields.title.value, 'repo', 'last part of the folder');
    await m.change('isolation', 'worktree');
    assert.equal(
      m.view().fields.title.value,
      'agent-codex-20261208-0905',
      'a new worktree: its folder',
    );
    await m.change('branch', 'agent/x');
    assert.equal(m.view().fields.title.value, 'agent-x', 'follows the location');
    await m.change('isolation', 'current');
    await m.change('folder', '/plain');
    assert.equal(m.view().fields.title.value, 'plain');

    await m.change('title', '  Fix the login  ');
    await m.change('folder', '/repo');
    assert.equal(m.view().fields.title.value, 'Fix the login', 'a typed title is kept');
    assert.equal(m.toPlan().title, 'Fix the login');
    await m.change('title', '');
    assert.equal(m.view().fields.title.value, 'repo', 'cleared: the default again');
    assert.equal(m.toPlan().title, 'repo');
  });

  test('prefilled from a session it replaces (#33)', async () => {
    const m = await model({
      harnessId: 'codex',
      presetId: 'rc',
      folder: '/plain',
      replaces: { sessionId: 'old-1', title: 'Fix the plans' },
    });
    const v = m.view();
    assert.equal(v.title, 'New Session from "Fix the plans"');
    assert.equal(v.replaces, 'Fix the plans');
    assert.equal(v.fields.preset.value, 'rc');
    assert.equal(v.fields.folder.value, '/plain');
    assert.equal(v.fields.title.value, 'Fix the plans', "the replaced session's title (#34)");
    await m.change('folder', '/repo');
    assert.equal(m.toPlan().title, 'Fix the plans', 'kept when the folder changes');
    assert.equal(m.toPlan().replaces, 'old-1');

    const gone = await model({
      harnessId: 'removed',
      presetId: 'rc',
      folder: '/repo',
      replaces: { sessionId: 'old-2', title: 'Gone' },
    });
    assert.equal(gone.view().fields.harness.value, 'codex', 'an unknown harness falls back');
    assert.equal(gone.toPlan().presetId, undefined, 'its preset too');
  });

  test('prefilled worktree for an issue (#154): worktree, branch, title and prompt', async () => {
    const m = await model({
      folder: '/repo',
      title: 'Fix it',
      prompt: 'Work on #3',
      worktree: { repoRoot: '/repo', branch: 'issue-3-fix-it' },
    });
    const v = m.view();
    assert.equal(v.fields.isolation.value, 'worktree');
    assert.equal(v.fields.branch.value, 'issue-3-fix-it');
    assert.equal(v.fields.location.value, '/repo.worktrees/issue-3-fix-it');
    assert.equal(v.fields.source.value, 'feature', 'the current branch');
    assert.equal(v.fields.title.value, 'Fix it');
    assert.equal(v.fields.prompt.value, 'Work on #3');
    await m.change('harness', 'claude');
    assert.equal(m.view().fields.branch.value, 'issue-3-fix-it', 'not re-derived');
    assert.equal(await m.validate(), true);
    assert.deepEqual(m.toPlan().worktree, {
      repoRoot: '/repo',
      branch: 'issue-3-fix-it',
      source: 'feature',
      path: '/repo.worktrees/issue-3-fix-it',
    });

    const plain = await model({
      folder: '/plain',
      worktree: { repoRoot: '/repo', branch: 'issue-3-fix-it' },
    });
    assert.equal(plain.view().fields.isolation.visible, false, 'no repository: current folder');
    assert.equal(plain.toPlan().worktree, undefined);
  });

  test('prefilled pull request checkout (#154): a Source choice that fetches on Create', async () => {
    const pullRequest = {
      label: 'Pull request #7 (origin/fix/it)',
      branch: 'fix/it',
      fetches: [
        { remote: 'origin', refspec: '+refs/heads/main:refs/remotes/origin/main' },
        { remote: 'origin', refspec: '+refs/heads/fix/it:refs/remotes/origin/fix/it' },
      ],
      startPoint: 'refs/remotes/origin/fix/it',
      upstream: 'refs/remotes/origin/fix/it',
      push: { remote: 'origin', ref: 'fix/it' },
      baseRef: 'refs/remotes/origin/main',
    };
    const prompt = 'Work on pull request #7 (`git diff refs/remotes/origin/main...HEAD`).';
    const m = await model({
      folder: '/repo',
      prompt,
      worktree: { repoRoot: '/repo', branch: 'fix/it', pullRequest },
    });
    let v = m.view();
    assert.equal(v.fields.source.value, ':pull-request');
    assert.deepEqual(
      v.fields.source.choices?.map((c) => c.value),
      [':pull-request', 'feature', 'main'],
    );
    assert.equal(v.fields.source.choices[0]?.label, 'Pull request #7 (origin/fix/it)');
    assert.match(v.fields.source.hint ?? '', /base is origin\/main\./, 'shown short (review)');
    assert.doesNotMatch(v.fields.prompt.hint ?? '', /⚠/);
    assert.doesNotMatch(v.fields.source.hint ?? '', /git push/, 'same name: a plain push works');
    assert.equal(await m.validate(), true);
    assert.deepEqual(m.toPlan().worktree, {
      repoRoot: '/repo',
      branch: 'fix/it',
      source: 'refs/remotes/origin/fix/it',
      path: '/repo.worktrees/fix-it',
      fetches: pullRequest.fetches,
      upstream: 'refs/remotes/origin/fix/it',
      baseRef: 'refs/remotes/origin/main',
    });

    // A renamed branch needs an explicit push target (review), shell-quoted.
    await m.change('branch', 'pr-7-fix-it');
    assert.match(m.view().fields.source.hint ?? '', /git push origin HEAD:fix\/it/);
    await m.change('branch', 'fix/it');

    // Another source: a plain worktree from that branch.
    await m.change('source', 'main');
    assert.equal(m.toPlan().worktree?.fetches, undefined);
    assert.equal(m.toPlan().worktree?.source, 'main');
    // The untouched pull request prompt no longer fits: the prompt field warns (review).
    assert.match(m.view().fields.prompt.hint ?? '', /^⚠ Written for the pull request checkout/);
    await m.change('prompt', `${prompt} Edited.`);
    assert.doesNotMatch(m.view().fields.prompt.hint ?? '', /⚠/, "an edited prompt is the user's");
    await m.change('prompt', prompt);
    await m.change('source', ':pull-request');
    assert.doesNotMatch(m.view().fields.prompt.hint ?? '', /⚠/);

    // Another folder: the pull request is not offered there; back in its repository it is again.
    await m.change('folder', '/plain');
    await m.change('folder', '/repo');
    await m.change('isolation', 'worktree');
    v = m.view();
    assert.equal(v.fields.source.value, 'feature', 'a new folder starts from its current branch');
    assert.equal(v.fields.source.choices?.[0]?.value, ':pull-request');
  });

  test('settings (#212): from the probe, the preset fills them in, choices go into the plan', async () => {
    const select = (id: string, category: 'model' | 'mode', current: string, values: string[]) => ({
      id,
      name: id,
      category,
      type: 'select',
      currentValue: current,
      choices: values.map((value) => ({ value, name: value })),
      grouped: false,
    });
    const result: HarnessProbeResult = {
      harnessId: 'codex',
      probedAt: '2026-12-14T00:00:00.000Z',
      protocolVersion: 1,
      options: [
        select('model', 'model', 'gpt', ['gpt', 'mini']),
        select('mode', 'mode', 'auto', ['auto', 'read']),
      ],
    };
    const states: Record<string, HarnessProbeState> = {
      codex: { running: false, result },
      claude: { running: false, error: 'needs sign-in' },
    };
    const presetContext: FormContext = {
      ...context,
      harnesses: [
        context.harnesses[0]!,
        {
          ...context.harnesses[1]!,
          startPresets: [
            {
              id: 'rc',
              label: 'Read only',
              configOptions: [{ configId: 'mode', value: 'read' }],
              startupCommands: [],
            },
          ],
        },
      ],
    };
    const m = new NewSessionFormModel(
      presetContext,
      lookups({ probe: (id) => states[id] ?? { running: true } }),
    );
    await m.init();
    assert.deepEqual(
      m.view().settings.map((f) => [f.label, f.value]),
      [
        ['Model', 'gpt'],
        ['Mode', 'auto'],
      ],
    );
    assert.equal(m.view().settingsNote, undefined);
    m.changeSetting('model', 'mini');
    assert.deepEqual(m.toPlan().configOptions, [{ configId: 'model', value: 'mini' }]);
    await m.change('preset', 'rc');
    assert.deepEqual(
      m.view().settings.map((f) => f.value),
      ['gpt', 'read'],
      'a preset fills the fields in again',
    );
    assert.deepEqual(m.toPlan().configOptions, [{ configId: 'mode', value: 'read' }]);

    await m.change('harness', 'claude');
    assert.deepEqual(m.view().settings, []);
    assert.deepEqual(m.view().settingsNote, {
      text: "Settings unavailable: needs sign-in. The session starts with the agent's defaults.",
      retry: true,
    });
    assert.equal(m.toPlan().configOptions, undefined, 'no settings: the agent decides');
    states['claude'] = { running: true };
    assert.deepEqual(m.view().settingsNote, {
      text: 'Loading the settings of Claude Agent…',
      retry: false,
    });
    states['claude'] = {
      running: false,
      result: { ...result, harnessId: 'claude' },
      error: 'timed out',
    };
    assert.match(
      m.view().settingsNote?.text ?? '',
      /^Settings from 2026-12-14; checking again failed: timed out/,
    );
  });

  test('settings (#212): "new session from this one" starts with the old settings', async () => {
    const result: HarnessProbeResult = {
      harnessId: 'codex',
      probedAt: '2026-12-14T00:00:00.000Z',
      protocolVersion: 1,
      options: [],
      modes: {
        current: 'ask',
        available: [
          { id: 'ask', name: 'Ask' },
          { id: 'code', name: 'Code' },
        ],
      },
    };
    const m = await model(
      {
        harnessId: 'codex',
        folder: '/repo',
        settings: [{ configId: LEGACY_MODE_OPTION_ID, value: 'code' }],
        replaces: { sessionId: 'old', title: 'Old' },
      },
      { probe: () => ({ running: false, result }) },
    );
    assert.deepEqual(m.toPlan().configOptions, [
      { configId: LEGACY_MODE_OPTION_ID, value: 'code' },
    ]);
  });
});

suite('New Session: Remote Control and Save as Start Option (#222)', () => {
  const select = (id: string, category: 'model' | 'mode', current: string, values: string[]) => ({
    id,
    name: id,
    category,
    type: 'select' as const,
    currentValue: current,
    choices: values.map((value) => ({ value, name: value })),
    grouped: false,
  });
  const result: HarnessProbeResult = {
    harnessId: 'claude',
    probedAt: '2026-12-14T00:00:00.000Z',
    protocolVersion: 1,
    options: [
      select('model', 'model', 'opus', ['opus', 'sonnet']),
      select('mode', 'mode', 'default', ['default', 'plan']),
    ],
  };
  const rcContext: FormContext = {
    ...context,
    recentHarnesses: ['claude'],
    harnesses: [
      {
        id: 'claude',
        displayName: 'Claude Agent',
        remoteControlCommand: '/remote-control',
        startPresets: [
          {
            id: 'plan-rc',
            label: 'Plan remotely',
            configOptions: [{ configId: 'mode', value: 'plan' }],
            meta: { a: 1 },
            startupCommands: [
              { text: '/hello', rerunOnReconnect: false },
              { text: '/remote-control', rerunOnReconnect: true },
            ],
          },
        ],
      },
      context.harnesses[1]!,
    ],
  };
  const probe = (state: HarnessProbeState) => lookups({ probe: () => state });

  test('the checkbox shows for harnesses with a command, follows the preset, goes into the plan', async () => {
    const m = new NewSessionFormModel(rcContext, probe({ running: false, result }));
    await m.init();
    assert.equal(m.view().fields.remoteControl.visible, true);
    assert.equal(m.view().fields.remoteControl.value, 'false');
    assert.equal(m.toPlan().remoteControl, false);
    await m.change('remoteControl', 'true');
    assert.equal(m.toPlan().remoteControl, true);
    await m.change('preset', 'plan-rc');
    assert.equal(m.view().fields.remoteControl.value, 'true', 'the preset has it');
    await m.change('remoteControl', 'false');
    assert.equal(m.toPlan().remoteControl, false, 'cleared over the preset');
    await m.change('harness', 'codex');
    assert.equal(m.view().fields.remoteControl.visible, false, 'Codex has no command');
    assert.equal(m.toPlan().remoteControl, undefined);
  });

  test('a replaced session started with the former built-in preset keeps Remote Control', async () => {
    const m = new NewSessionFormModel(rcContext, probe({ running: false, result }), {
      harnessId: 'claude',
      presetId: 'remote-control',
      remoteControl: true,
      folder: '/repo',
    });
    await m.init();
    assert.equal(m.view().fields.preset.value, '', 'the preset is gone: defaults');
    assert.equal(m.view().fields.remoteControl.value, 'true');
  });

  test('the draft pins every shown setting, keeps the preset extras, follows the checkbox', async () => {
    const m = new NewSessionFormModel(rcContext, probe({ running: false, result }));
    await m.init();
    let draft = m.startOptionDraft();
    assert.ok(!('unavailable' in draft));
    assert.deepEqual(draft.spec, {
      configOptions: [
        { configId: 'model', value: 'opus' },
        { configId: 'mode', value: 'default' },
      ],
      startupCommands: [],
    });
    assert.equal(m.view().saveStartOption.enabled, true);

    await m.change('preset', 'plan-rc');
    m.changeSetting('model', 'sonnet');
    await m.change('remoteControl', 'false');
    draft = m.startOptionDraft();
    assert.ok(!('unavailable' in draft));
    assert.equal(draft.base?.id, 'plan-rc');
    assert.deepEqual(draft.spec, {
      configOptions: [
        { configId: 'model', value: 'sonnet' },
        { configId: 'mode', value: 'plan' },
      ],
      meta: { a: 1 },
      startupCommands: [{ text: '/hello', rerunOnReconnect: false }],
    });
    await m.change('remoteControl', 'true');
    draft = m.startOptionDraft();
    assert.ok(!('unavailable' in draft));
    assert.deepEqual(draft.spec.startupCommands, [
      { text: '/hello', rerunOnReconnect: false },
      { text: '/remote-control', rerunOnReconnect: true },
    ]);
  });

  test('Remote Control from the harness defaults: never doubled in the draft, a warning when cleared', async () => {
    const withDefaults: FormContext = {
      ...rcContext,
      harnesses: [
        {
          ...rcContext.harnesses[0]!,
          startDefaults: {
            configOptions: [],
            startupCommands: [{ text: '/remote-control', rerunOnReconnect: true }],
          },
        },
      ],
    };
    const m = new NewSessionFormModel(withDefaults, probe({ running: false, result }));
    await m.init();
    assert.equal(m.view().fields.remoteControl.value, 'true');
    assert.match(m.view().fields.remoteControl.hint ?? '', /cannot turn it off/);
    let draft = m.startOptionDraft();
    assert.ok(!('unavailable' in draft));
    assert.deepEqual(draft.spec.startupCommands, [], 'the defaults run it already');
    assert.equal(draft.warning, undefined);
    await m.change('remoteControl', 'false');
    draft = m.startOptionDraft();
    assert.ok(!('unavailable' in draft));
    assert.match(draft.warning ?? '', /harness defaults of Claude Agent run \/remote-control/);
    // Saved: the option cannot express "off", so this session keeps the cleared box (review of #222).
    m.presetSaved('plan-rc');
    assert.equal(m.view().fields.preset.value, 'plan-rc');
    assert.equal(m.view().fields.remoteControl.value, 'false');
    assert.equal(m.toPlan().remoteControl, false);
  });

  test('without probe data the button is disabled and says why; a saved preset is chosen', async () => {
    const state: { s: HarnessProbeState } = { s: { running: true } };
    const m = new NewSessionFormModel(rcContext, lookups({ probe: () => state.s }));
    await m.init();
    assert.deepEqual(m.view().saveStartOption, {
      enabled: false,
      reason: 'The settings of Claude Agent are not loaded yet, so there is nothing to save.',
    });
    state.s = { running: false, result };
    m.changeSetting('model', 'sonnet');
    await m.change('remoteControl', 'true');
    m.presetSaved('plan-rc');
    const v = m.view();
    assert.equal(v.fields.preset.value, 'plan-rc');
    assert.deepEqual(
      v.settings.map((f) => f.value),
      ['opus', 'plan'],
      'the edits made way for the preset',
    );
    m.presetSaved('unknown');
    assert.equal(m.view().fields.preset.value, 'plan-rc', 'an unknown id changes nothing');
  });
});

suite('replacing a session (#33)', () => {
  const old: SessionRecord = {
    id: 'old',
    harnessId: 'claude',
    cwd: '/repo.worktrees/agent-x',
    additionalDirectories: [],
    titleOverride: 'Fix the plans',
    baseRef: 'main',
    startCommit: 'abc',
    createdWorktree: '/repo.worktrees/agent-x',
    createdBranch: 'agent/x',
    worktreeRepo: '/repo',
    archived: false,
    group: 'Team A',
    createdAt: '2026-12-08T00:00:00.000Z',
    lastSeenAt: '2026-12-08T00:00:00.000Z',
  };

  test('the same folder inherits the base and the worktree; another folder or a new worktree nothing', () => {
    assert.deepEqual(inheritedOrigin(old, old.cwd, false), {
      baseRef: 'main',
      startCommit: 'abc',
      createdWorktree: '/repo.worktrees/agent-x',
      createdBranch: 'agent/x',
      worktreeRepo: '/repo',
    });
    assert.equal(inheritedOrigin(old, '/elsewhere', false), undefined);
    assert.equal(inheritedOrigin(old, old.cwd, true), undefined);
    const plain: SessionRecord = {
      ...old,
      baseRef: undefined,
      startCommit: undefined,
      createdWorktree: undefined,
      createdBranch: undefined,
      worktreeRepo: undefined,
    };
    assert.equal(inheritedOrigin(plain, old.cwd, false), undefined, 'nothing recorded');
  });

  test('the new session takes the place; the old one is archived and gives up the worktree', () => {
    assert.deepEqual(replacementPatches(old, true), {
      forNew: { group: 'Team A' },
      forOld: {
        archived: true,
        createdWorktree: undefined,
        createdBranch: undefined,
        worktreeRepo: undefined,
      },
    });
    assert.deepEqual(replacementPatches(old, false).forOld, { archived: true });
  });
});

suite('New Session: MCP servers (#159)', () => {
  const probeResult: HarnessProbeResult = {
    harnessId: 'claude',
    probedAt: '2026-12-17T00:00:00.000Z',
    protocolVersion: 1,
    options: [],
  };
  const mcpContext: FormContext = {
    ...context,
    recentHarnesses: ['claude'],
    harnesses: [
      {
        id: 'claude',
        displayName: 'Claude Agent',
        startPresets: [
          { id: 'review', label: 'Review', configOptions: [], startupCommands: [], mcpServers: [] },
          {
            id: 'front',
            label: 'Frontend',
            configOptions: [],
            startupCommands: [],
            mcpServers: ['figma'],
          },
          { id: 'plain', label: 'Plain', configOptions: [], startupCommands: [] },
        ],
      },
      context.harnesses[1]!,
    ],
    mcpServers: [
      { name: 'figma', scope: 'managed', inDefault: false, transport: 'http' },
      { name: 'github', scope: 'user', inDefault: true, transport: 'http' },
    ],
  };
  async function mcpModel(prefill?: ConstructorParameters<typeof NewSessionFormModel>[2]) {
    const m = new NewSessionFormModel(
      mcpContext,
      lookups({ probe: () => ({ running: false, result: probeResult }) }),
      prefill,
    );
    await m.init();
    return m;
  }

  test("starts with the preset's value: Default, or its Custom list", async () => {
    const m = await mcpModel();
    assert.deepEqual(m.view().mcp, {
      choices: mcpContext.mcpServers,
      value: null,
      presetValue: null,
      overridden: false,
    });
    assert.equal(m.toPlan().mcpServers, 'default');
    await m.change('preset', 'front');
    assert.deepEqual(m.view().mcp.value, ['figma']);
    assert.deepEqual(m.toPlan().mcpServers, ['figma']);
    await m.change('preset', 'review');
    assert.deepEqual(m.toPlan().mcpServers, [], 'an empty Custom list sends no listed servers');
  });

  test('a change overrides the preset for this session; picking another preset drops it', async () => {
    const m = await mcpModel();
    await m.change('preset', 'front');
    m.setMcp(['figma', 'github']);
    assert.deepEqual(m.view().mcp.value, ['figma', 'github']);
    assert.deepEqual(m.view().mcp.presetValue, ['figma']);
    assert.equal(m.view().mcp.overridden, true);
    assert.deepEqual(m.toPlan().mcpServers, ['figma', 'github']);
    await m.change('preset', 'plain');
    assert.equal(m.view().mcp.value, null, "the new preset's value");
    assert.equal(m.view().mcp.overridden, false);
    m.setMcp(['github']);
    await m.change('harness', 'codex');
    assert.equal(m.view().mcp.overridden, false, 'a new harness drops it too');
  });

  test("Reset: the preset's own value again is no override", async () => {
    const m = await mcpModel();
    await m.change('preset', 'front');
    m.setMcp(null);
    assert.equal(m.view().mcp.overridden, true);
    m.setMcp(['figma']);
    assert.equal(m.view().mcp.overridden, false);
  });

  test('no override once the preset is edited to match the chosen list (review finding)', async () => {
    const m = await mcpModel();
    await m.change('preset', 'front');
    m.setMcp(['github']);
    assert.equal(m.view().mcp.overridden, true);
    await m.setHarnesses(
      mcpContext.harnesses.map((h) =>
        h.id === 'claude'
          ? {
              ...h,
              startPresets: h.startPresets?.map((p) =>
                p.id === 'front' ? { ...p, mcpServers: ['github'] } : p,
              ),
            }
          : h,
      ),
    );
    assert.equal(m.view().mcp.overridden, false);
  });

  test('the start option summary names a Custom MCP list (review finding)', () => {
    const base = { configOptions: [], startupCommands: [] };
    assert.equal(describeStartOptions({ ...base, mcpServers: ['a', 'b'] }), 'MCP servers: a, b');
    assert.equal(describeStartOptions({ ...base, mcpServers: [] }), 'MCP servers: none');
    assert.equal(describeStartOptions(base), '');
  });

  test('Save as Start Option keeps the Custom list; "new session from this one" starts with the old one', async () => {
    const m = await mcpModel();
    m.setMcp(['github']);
    const draft = m.startOptionDraft();
    assert.ok(!('unavailable' in draft));
    assert.deepEqual(draft.spec.mcpServers, ['github']);
    m.setMcp(null);
    const plainDraft = m.startOptionDraft();
    assert.ok(!('unavailable' in plainDraft));
    assert.equal(plainDraft.spec.mcpServers, undefined, 'Default saves no list');
    const replaced = await mcpModel({
      harnessId: 'claude',
      presetId: 'front',
      mcpServers: null,
      replaces: { sessionId: 's', title: 'Old' },
    });
    assert.equal(replaced.view().mcp.value, null, 'the session used Default, the preset is Custom');
    assert.equal(replaced.view().mcp.overridden, true);
    assert.equal(replaced.toPlan().mcpServers, 'default');
  });

  test('servers added or removed meanwhile show in the choices', async () => {
    const m = await mcpModel();
    m.setMcpChoices([{ name: 'new', scope: 'workspace', inDefault: true, transport: 'stdio' }]);
    assert.deepEqual(
      m.view().mcp.choices.map((c) => c.name),
      ['new'],
    );
  });
});
