import assert from 'node:assert/strict';
import { BUILTIN_PROMPTS, REVIEW_PROMPT_IDS } from '../../src/prompts/builtins';
import { composerPrompts } from '../../src/prompts/presentation';
import {
  effectiveLibrary,
  EMPTY_USER_LIBRARY,
  isTransformPrompt,
  parseUserLibrary,
  type UserLibraryState,
  type WorkspacePromptFile,
} from '../../src/prompts/libraryModel';
import {
  commandSlug,
  fallbackPrompt,
  nameSlug,
  parseSlashCommand,
  withParameters,
} from '../../src/prompts/slashFallback';
import { expandVariables, usedVariables } from '../../src/prompts/variables';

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

  test('transforms and deleted built-ins never answer', () => {
    assert.equal(fallbackPrompt(lib(), [], '/improve-prompt'), undefined);
    assert.equal(
      fallbackPrompt(lib({ prompts: [], deletedBuiltins: ['grill-me'] }), [], '/grill-me'),
      undefined,
    );
  });

  test('parameters: filled where the body uses them, else appended; empty leaves no gap', () => {
    const body = 'Debug:\n\n{{parameters}}\n\nThen fix it.';
    const used = usedVariables(body);
    assert.equal(
      withParameters(expandVariables(body, { parameters: 'it hangs' }), used, 'it hangs'),
      'Debug:\n\nit hangs\n\nThen fix it.',
    );
    assert.equal(
      withParameters(expandVariables(body, { parameters: '' }), used, ''),
      'Debug:\n\nThen fix it.',
    );
    assert.equal(withParameters('Review.', [], 'only src/'), 'Review.\n\nonly src/');
    assert.equal(withParameters('Review.', [], ''), 'Review.');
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
