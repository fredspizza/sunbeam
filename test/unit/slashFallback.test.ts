/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import {
  BUILTIN_PROMPTS,
  RENAMED_BUILTIN_IDS,
  REVIEW_PROMPT_IDS,
} from '../../src/prompts/builtins';
import { composerPrompts, promptRow, sourceLabel } from '../../src/prompts/presentation';
import {
  effectiveLibrary,
  EMPTY_USER_LIBRARY,
  isTransformPrompt,
  nameError,
  parseUserLibrary,
  saveUserPrompt,
  storedUserLibrary,
  type UserLibraryState,
  type WorkspacePromptFile,
} from '../../src/prompts/libraryModel';
import {
  commandSlug,
  dropEmptyParameterLines,
  fallbackPrompt,
  nameSlug,
  parseSlashCommand,
  withParameters,
} from '../../src/prompts/slashFallback';
import { isReviewPrompt } from '../../src/chat/reviewCommands';
import {
  expandVariables,
  FINDING_FORMAT_INTRO,
  FINDINGS_BLOCK,
  usedVariables,
  withoutFindingsFormat,
} from '../../src/prompts/variables';

const lib = (user: UserLibraryState = EMPTY_USER_LIBRARY, workspace: WorkspacePromptFile[] = []) =>
  effectiveLibrary({ user, workspace, trusted: true });

const userPrompt = (id: string, name: string, body = `${name} body`) => ({
  id,
  name,
  description: '',
  body,
  overrides: {},
});

suite('Prompt Library: slash-command fallback (#223)', () => {
  test('parses a command and its parameters; plain text, paths and `//` are not commands', () => {
    assert.deepEqual(parseSlashCommand('/review'), { name: 'review', parameters: '' });
    assert.deepEqual(parseSlashCommand('  /debug the login test\nfails  '), {
      name: 'debug',
      parameters: 'the login test\nfails',
    });
    assert.deepEqual(parseSlashCommand('/acme:review now'), {
      name: 'acme:review',
      parameters: 'now',
    });
    assert.equal(parseSlashCommand('review this'), undefined);
    assert.equal(parseSlashCommand('/Users/me/file.ts is broken'), undefined);
    assert.equal(parseSlashCommand('//review'), undefined);
    assert.equal(parseSlashCommand('/'), undefined);
  });

  test('slugs: names become kebab case; a command drops its namespace', () => {
    assert.equal(nameSlug('Grill me'), 'grill-me');
    assert.equal(nameSlug('  Review: API rules! '), 'review-api-rules');
    assert.equal(commandSlug('Grill-Me'), 'grill-me');
    assert.equal(commandSlug('acme:security_review'), 'security-review');
  });

  test('matches a built-in by id, case-insensitively and without a namespace', () => {
    const l = lib();
    assert.equal(fallbackPrompt(l, [], '/review')?.prompt.id, REVIEW_PROMPT_IDS.uncommitted);
    assert.equal(fallbackPrompt(l, [], '/REVIEW-BRANCH')?.prompt.id, REVIEW_PROMPT_IDS.branch);
    assert.equal(fallbackPrompt(l, [], '/acme:grill-me')?.prompt.id, 'grill-me');
    assert.deepEqual(fallbackPrompt(l, [], '/debug tests hang')?.parameters, 'tests hang');
  });

  test('an advertised command runs natively; an unknown one is sent as typed', () => {
    const l = lib();
    assert.equal(fallbackPrompt(l, [{ name: 'review' }], '/review'), undefined);
    assert.equal(fallbackPrompt(l, [{ name: 'Review' }], '/review x'), undefined);
    assert.equal(fallbackPrompt(l, [], '/model sonnet'), undefined);
    assert.equal(fallbackPrompt(l, [], 'review'), undefined);
  });

  test('matches user and repository prompts by name; repository over user over built-in', () => {
    const user: UserLibraryState = {
      prompts: [userPrompt('user:1', 'Ship it'), userPrompt('user:2', 'Ship-it!')],
      deletedBuiltins: [],
    };
    assert.equal(fallbackPrompt(lib(user), [], '/ship-it')?.prompt.id, 'user:1');
    const ws: WorkspacePromptFile[] = [
      {
        file: '/r/ship.md',
        prompt: { name: 'SHIP it', description: '', body: 'x', overrides: {} },
      },
    ];
    assert.equal(fallbackPrompt(lib(user, ws), [], '/ship-it')?.prompt.source, 'workspace');
  });

  test('a built-in id wins over another prompt whose name slugs to it', () => {
    const user: UserLibraryState = {
      prompts: [userPrompt('user:1', 'Review')],
      deletedBuiltins: [],
    };
    assert.equal(
      fallbackPrompt(lib(user), [], '/review')?.prompt.id,
      REVIEW_PROMPT_IDS.uncommitted,
    );
  });

  test('a repository prompt replacing a built-in answers for its id', () => {
    const ws: WorkspacePromptFile[] = [
      {
        file: '/r/debug.md',
        prompt: { name: 'Debug', description: '', body: 'Our debug steps', overrides: {} },
      },
    ];
    const match = fallbackPrompt(lib(EMPTY_USER_LIBRARY, ws), [], '/debug');
    assert.ok(match);
    assert.equal(match.prompt.source, 'workspace');
    assert.equal(match.prompt.body, 'Our debug steps');
  });

  test("Sunbeam's own new-conversation commands are never replaced (#223 review)", () => {
    const user: UserLibraryState = {
      prompts: [
        userPrompt('user:1', 'Clear'),
        userPrompt('user:2', 'Reset'),
        userPrompt('user:3', 'New'),
      ],
      deletedBuiltins: [],
    };
    for (const command of ['/clear', '/reset now', '/new', '/Clear'])
      assert.equal(fallbackPrompt(lib(user), [], command), undefined, command);
    assert.equal(fallbackPrompt(lib(user), [], '/acme:clear')?.prompt.id, 'user:1');
  });

  test('a quoted transcript loses the findings format, so the prompt is no review (#223 review)', () => {
    const review = `Review commit \`abc\` for bugs.\n\n${FINDINGS_BLOCK}`;
    const transcript = `User:\n${review}\n\nAgent:\nNo findings.`;
    const recap = expandVariables('Recap:\n\n{{transcript}}', {
      transcript: withoutFindingsFormat(transcript),
    });
    assert.equal(isReviewPrompt(recap), false);
    assert.ok(recap.includes('Review commit `abc` for bugs.'));
    assert.ok(recap.includes('[the findings format]'));
    assert.equal(isReviewPrompt(`x ${FINDING_FORMAT_INTRO}`), true);
    assert.equal(withoutFindingsFormat(`a ${FINDING_FORMAT_INTRO} b`), 'a [the findings format] b');
  });

  test('transforms and deleted built-ins never answer', () => {
    assert.equal(fallbackPrompt(lib(), [], '/improve-prompt'), undefined);
    assert.equal(
      fallbackPrompt(lib({ prompts: [], deletedBuiltins: ['grill-me'] }), [], '/grill-me'),
      undefined,
    );
  });

  test('GitHub prompts never answer: they need an issue or pull request (#154 review)', () => {
    for (const command of ['/work-on-issue', '/work-on-pull-request', '/review-pull-request'])
      assert.equal(fallbackPrompt(lib(), [], command), undefined, command);
  });

  test('parameters: filled where the body uses them, else appended', () => {
    const body = 'Debug:\n\n{{parameters}}\n\nThen fix it.';
    const used = usedVariables(body);
    assert.equal(
      withParameters(expandVariables(body, { parameters: 'it hangs' }), used, 'it hangs'),
      'Debug:\n\nit hangs\n\nThen fix it.',
    );
    assert.equal(withParameters('Review.', [], 'only src/'), 'Review.\n\nonly src/');
    assert.equal(withParameters('Review.', [], ''), 'Review.');
  });

  test('empty parameters: their lines go, other blank lines and values stay (review)', () => {
    assert.equal(
      dropEmptyParameterLines('Debug:\n\n{{parameters}}\n\nThen fix it.'),
      'Debug:\n\nThen fix it.',
    );
    assert.equal(dropEmptyParameterLines('{{ parameters }}\n\nRecap.'), 'Recap.');
    assert.equal(dropEmptyParameterLines('Recap.\n\n{{parameters}}\n'), 'Recap.\n');
    // Inline: left for expandVariables (empty); blank runs elsewhere in the body are kept.
    assert.equal(dropEmptyParameterLines('A {{parameters}}\n\n\n\nB'), 'A {{parameters}}\n\n\n\nB');
    // Values are filled in afterwards, so their blank lines are untouched.
    const body = dropEmptyParameterLines('Recap:\n\n{{parameters}}\n\n{{selection}}');
    assert.equal(
      expandVariables(body, { selection: 'a\n\n\n\nb', parameters: '' }),
      'Recap:\n\na\n\n\n\nb',
    );
  });

  test("the user's own prompt with a built-in's name replaces it and answers its command (review)", () => {
    const user: UserLibraryState = {
      prompts: [userPrompt('user:1', 'debug', 'my debug steps')],
      deletedBuiltins: [],
    };
    const l = lib(user);
    const builtin = l.prompts.find((p) => p.id === 'debug');
    const own = l.prompts.find((p) => p.id === 'user:1');
    assert.equal(builtin?.shadowedBy, 'user:1');
    assert.equal(own?.builtinId, 'debug');
    assert.equal(fallbackPrompt(l, [], '/debug')?.prompt.id, 'user:1');
    assert.deepEqual(
      composerPrompts(l)
        .filter((p) => p.name.toLowerCase() === 'debug')
        .map((p) => p.id),
      ['user:1'],
    );
    assert.equal(sourceLabel(own), 'User (replaces a built-in)');
    assert.match(promptRow(builtin, l).description, /replaced by your prompt/);
    // It can be saved under that name; a new one can take another optional built-in's name, not a required one's.
    assert.equal(nameError(l, 'debug', 'user', 'user:1'), undefined);
    assert.equal(nameError(l, 'Learn', 'user'), undefined);
    assert.match(nameError(l, 'Review file', 'user') ?? '', /already exists/);
    // A repository prompt of that name replaces the user's, and keeps answering the command.
    const ws: WorkspacePromptFile[] = [
      { file: '/r/debug.md', prompt: { name: 'Debug', description: '', body: 'x', overrides: {} } },
    ];
    const l2 = lib(user, ws);
    assert.equal(l2.prompts.find((p) => p.id === 'user:1')?.shadowedBy, 'workspace:/r/debug.md');
    assert.equal(fallbackPrompt(l2, [], '/debug')?.prompt.source, 'workspace');
  });
});

suite('Prompt Library: built-ins for slash commands (#223)', () => {
  const COMMANDS = [
    'review',
    'review-branch',
    'review-commit',
    'review-file',
    'review-project',
    'code-review',
    'ultrareview',
    'security-review',
    'simplify',
    'verify',
    'debug',
    'init',
    'recap',
    'deep-research',
    'grill-me',
    'learn',
  ];

  test('each command has a built-in under its name, offered in the `//` list', () => {
    const offered = composerPrompts(lib()).map((p) => p.id);
    for (const id of COMMANDS) {
      const b = BUILTIN_PROMPTS.find((p) => p.id === id);
      assert.ok(b, id);
      assert.ok(!isTransformPrompt(b), `${id} is not a transform`);
      assert.ok(offered.includes(id), `${id} in the // list`);
    }
  });

  test('the new command prompts are optional; the Review ones stay required', () => {
    for (const id of Object.values(REVIEW_PROMPT_IDS))
      assert.ok(BUILTIN_PROMPTS.find((p) => p.id === id)?.required, id);
    for (const id of COMMANDS.slice(5))
      assert.equal(BUILTIN_PROMPTS.find((p) => p.id === id)?.required, false, id);
  });

  test('every renamed id points at a built-in (review)', () => {
    for (const [from, to] of Object.entries(RENAMED_BUILTIN_IDS)) {
      assert.ok(
        BUILTIN_PROMPTS.some((b) => b.id === to),
        `${from} → ${to}`,
      );
      assert.ok(!BUILTIN_PROMPTS.some((b) => b.id === from), `${from} is no longer used`);
    }
  });

  test('a renamed built-in is stored under its old id, for older versions on Settings Sync (review)', () => {
    const edited = saveUserPrompt(EMPTY_USER_LIBRARY, REVIEW_PROMPT_IDS.uncommitted, {
      name: 'Review uncommitted changes',
      description: '',
      body: 'mine',
      overrides: {},
    });
    const stored = storedUserLibrary(edited);
    assert.deepEqual(
      stored.prompts.map((p) => p.id),
      ['review-uncommitted'],
    );
    assert.deepEqual(parseUserLibrary(JSON.parse(JSON.stringify(stored))), edited);
  });

  test('edits and deletions stored under a renamed id carry over', () => {
    const state = parseUserLibrary({
      prompts: [userPrompt('review-uncommitted', 'My review', 'mine')],
      deletedBuiltins: ['review-uncommitted'],
    });
    assert.deepEqual(
      state.prompts.map((p) => p.id),
      [REVIEW_PROMPT_IDS.uncommitted],
    );
    const review = lib(state).prompts.find((p) => p.id === REVIEW_PROMPT_IDS.uncommitted);
    assert.ok(review);
    assert.equal(review.body, 'mine');
    assert.equal(review.edited, true);
    // Required: a stored deletion does not apply.
    assert.deepEqual(state.deletedBuiltins, []);
  });
});
