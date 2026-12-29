/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { isReviewPrompt } from '../../src/chat/reviewCommands';
import {
  BUILTIN_PROMPTS,
  COMMITTEE_PROMPT_ID,
  GITHUB_PROMPT_IDS,
  REVIEW_PROMPT_IDS,
} from '../../src/prompts/builtins';
import {
  activePrompts,
  bodyFor,
  deleteUserPrompt,
  effectiveLibrary,
  EMPTY_USER_LIBRARY,
  nameError,
  parseUserLibrary,
  promptForBuiltin,
  repositoryReplacement,
  resetBuiltin,
  saveUserPrompt,
  type UserLibraryState,
  workspacePromptId,
} from '../../src/prompts/libraryModel';
import { composerPrompts, promptGroups, promptRow } from '../../src/prompts/presentation';
import { parsePromptFile, promptFileName, serializePromptFile } from '../../src/prompts/promptFile';
import { type PromptContent } from '../../src/prompts/types';
import {
  bodySummary,
  expandVariables,
  FINDING_FORMAT_INTRO,
  FINDINGS_BLOCK,
  isGitHubBody,
  usedVariables,
} from '../../src/prompts/variables';

const content = (name: string, body = `${name} body`): PromptContent => ({
  name,
  description: '',
  body,
  overrides: {},
});

const lib = (user: UserLibraryState = EMPTY_USER_LIBRARY, workspace = [], trusted = true) =>
  effectiveLibrary({ user, workspace, trusted });

suite('Prompt Library: variables (#131)', () => {
  test('used variables: known ones once, in order; unknown ones are text', () => {
    assert.deepEqual(usedVariables('{{file}} vs {{ base }} and {{file}} {{foo}} {{findings}}'), [
      'file',
      'base',
      'findings',
    ]);
  });

  test('expansion fills known values, keeps unknown ones and always expands {{findings}}', () => {
    assert.equal(
      expandVariables('`{{branch}}` {{x}} {{commit}}\n{{findings}}', { branch: 'f' }),
      `\`f\` {{x}} {{commit}}\n${FINDINGS_BLOCK}`,
    );
  });

  test('a prompt using {{findings}} is a review turn; one without is not', () => {
    assert.ok(isReviewPrompt(expandVariables('Look.\n\n{{findings}}', {})));
    assert.ok(FINDINGS_BLOCK.startsWith(FINDING_FORMAT_INTRO));
    assert.ok(!isReviewPrompt(expandVariables('Look at {{file}}.', { file: 'a.ts' })));
  });

  test('summary: first non-empty line, shortened', () => {
    assert.equal(bodySummary('\n\n  Review this.  \nMore'), 'Review this.');
    assert.equal(bodySummary('x'.repeat(200), 10), `${'x'.repeat(9)}…`);
  });
});

suite('Prompt Library: built-ins (#131)', () => {
  test('ships the required review prompts (#248: the committee too), Review project and Improve prompt (#134)', () => {
    const required = BUILTIN_PROMPTS.filter((p) => p.required).map((p) => p.id);
    assert.deepEqual(
      required.sort(),
      [
        ...Object.values(REVIEW_PROMPT_IDS),
        COMMITTEE_PROMPT_ID,
        ...Object.values(GITHUB_PROMPT_IDS),
      ].sort(),
    );
    assert.ok(BUILTIN_PROMPTS.some((p) => p.id === 'review-project' && !p.required));
    // The review prompts are review turns, Improve prompt a transform (the #223 command prompts: slashFallback).
    for (const id of [...Object.values(REVIEW_PROMPT_IDS), 'review-project', 'improve-prompt']) {
      const p = BUILTIN_PROMPTS.find((b) => b.id === id)!;
      assert.ok(usedVariables(p.body).includes(id === 'improve-prompt' ? 'input' : 'findings'), id);
    }
  });

  test('GitHub prompts (#154): fill their item, Review PR is a review turn, none in the // list', () => {
    const body = (id: string) => BUILTIN_PROMPTS.find((b) => b.id === id)!.body;
    assert.ok(usedVariables(body(GITHUB_PROMPT_IDS.issue)).includes('issue'));
    for (const id of [GITHUB_PROMPT_IDS.pullRequest, GITHUB_PROMPT_IDS.review])
      assert.ok(usedVariables(body(id)).includes('pullRequest'), id);
    assert.ok(usedVariables(body(GITHUB_PROMPT_IDS.review)).includes('findings'));
    const listed = composerPrompts(lib()).map((p) => p.id);
    for (const id of Object.values(GITHUB_PROMPT_IDS)) assert.ok(!listed.includes(id), id);
    assert.ok(listed.includes('review-branch'));
    assert.equal(isGitHubBody('{{ pullRequest }}'), true);
    assert.equal(isGitHubBody('{{base}} {{issues}}'), false);
  });

  test('every built-in appears unedited in an empty library', () => {
    const l = lib();
    assert.equal(l.prompts.length, BUILTIN_PROMPTS.length);
    assert.ok(l.prompts.every((p) => p.source === 'builtin' && !p.edited));
  });
});

suite('Prompt Library: user library (#131)', () => {
  test('an edited built-in keeps the user text; saving the shipped text makes it unedited again', () => {
    const shipped = BUILTIN_PROMPTS.find((p) => p.id === 'review-branch')!;
    let state = saveUserPrompt(EMPTY_USER_LIBRARY, 'review-branch', {
      ...shipped,
      body: 'Mine {{base}}',
    });
    const edited = promptForBuiltin(lib(state), 'review-branch')!;
    assert.equal(edited.body, 'Mine {{base}}');
    assert.ok(edited.edited && edited.required);
    // A new shipped default does not touch the edited copy: it is stored whole.
    const newer = effectiveLibrary({
      user: state,
      workspace: [],
      trusted: true,
      builtins: BUILTIN_PROMPTS.map((b) =>
        b.id === 'review-branch' ? { ...b, body: 'New default' } : b,
      ),
    });
    assert.equal(promptForBuiltin(newer, 'review-branch')!.body, 'Mine {{base}}');
    state = saveUserPrompt(state, 'review-branch', shipped);
    assert.deepEqual(state.prompts, []);
  });

  test('reset discards the edit', () => {
    const state = saveUserPrompt(EMPTY_USER_LIBRARY, 'review-file', content('Review file', 'x'));
    assert.equal(
      promptForBuiltin(lib(resetBuiltin(state, 'review-file')), 'review-file')!.edited,
      false,
    );
  });

  test('required built-ins cannot be deleted; optional ones and own prompts can', () => {
    assert.throws(() => deleteUserPrompt(EMPTY_USER_LIBRARY, 'review-commit'), /required/);
    let state = deleteUserPrompt(EMPTY_USER_LIBRARY, 'review-project');
    assert.ok(!lib(state).prompts.some((p) => p.id === 'review-project'));
    state = saveUserPrompt(state, 'user:1', content('Mine'));
    assert.ok(lib(state).prompts.some((p) => p.id === 'user:1' && p.source === 'user'));
    state = deleteUserPrompt(state, 'user:1');
    assert.ok(!lib(state).prompts.some((p) => p.id === 'user:1'));
  });

  test('stored state is validated', () => {
    const state = parseUserLibrary({
      prompts: [
        { id: 'user:a', name: 'A', body: 'a', overrides: { codex: 'c', bad: 1 } },
        { id: 'user:a', name: 'Dup', body: 'x' },
        { id: 'elsewhere', name: 'B', body: 'b' },
        { id: 'user:c', name: ' ', body: 'c' },
        'junk',
      ],
      deletedBuiltins: ['review-project', 'review-branch', 3],
    });
    assert.deepEqual(
      state.prompts.map((p) => [p.id, p.overrides]),
      [['user:a', {}]],
    );
    assert.deepEqual(state.deletedBuiltins, ['review-project']);
    assert.deepEqual(parseUserLibrary(undefined), EMPTY_USER_LIBRARY);
  });

  test('names are unique per library, case-insensitively', () => {
    const l = lib(saveUserPrompt(EMPTY_USER_LIBRARY, 'user:1', content('Mine')));
    assert.match(nameError(l, 'review BRANCH', 'user') ?? '', /already exists/);
    assert.equal(nameError(l, 'Review branch', 'user', 'review-branch'), undefined);
    assert.equal(nameError(l, 'Review branch', 'workspace'), undefined);
    assert.match(nameError(l, '  ', 'user') ?? '', /Enter a name/);
  });

  test('the harness override is used when it has text', () => {
    const p = { ...content('P', 'default'), overrides: { codex: '/review', claude: ' ' } };
    assert.equal(bodyFor(p, 'codex'), '/review');
    assert.equal(bodyFor(p, 'claude'), 'default');
    assert.equal(bodyFor(p, 'antigravity'), 'default');
  });
});

suite('Prompt Library: repository prompts (#131)', () => {
  const file = (name: string, body = 'ws') => ({
    file: `/ws/.sunbeam/prompts/${name}.md`,
    prompt: content(name, body),
  });

  test('a repository prompt wins a name clash and stands in for the built-in', () => {
    const l = effectiveLibrary({
      user: EMPTY_USER_LIBRARY,
      workspace: [file('review branch', 'team review')],
      trusted: true,
    });
    const ws = promptForBuiltin(l, 'review-branch')!;
    assert.equal(ws.source, 'workspace');
    assert.equal(ws.body, 'team review');
    assert.ok(!ws.required, 'the repository copy can be deleted');
    const shipped = l.prompts.find((p) => p.id === 'review-branch')!;
    assert.equal(shipped.shadowedBy, workspacePromptId(file('review branch').file));
    assert.ok(!activePrompts(l).includes(shipped));
  });

  test('a user prompt named like an active repository prompt needs a confirmation (#133)', () => {
    const user = saveUserPrompt(EMPTY_USER_LIBRARY, 'user:1', content('Team prompt'));
    const l = effectiveLibrary({
      user,
      workspace: [file('Team prompt'), file('Review commit')],
      trusted: false,
    });
    const ws = l.prompts.find((p) => p.source === 'workspace' && p.name === 'Team prompt')!;
    // A new user prompt, or a rename to that name: the repository prompt is named, whatever the case.
    assert.equal(repositoryReplacement(l, ' team PROMPT ', 'user'), ws);
    const other = effectiveLibrary({
      user: saveUserPrompt(user, 'user:2', content('Other')),
      workspace: [file('Team prompt')],
      trusted: true,
    });
    assert.equal(
      repositoryReplacement(other, 'Team prompt', 'user', 'user:2')?.name,
      'Team prompt',
    );
    // Re-saving a prompt that already had the name is not a new clash.
    assert.equal(repositoryReplacement(l, 'team prompt', 'user', 'user:1'), undefined);
    // Repository targets are checked by nameError; unrelated names are fine.
    assert.equal(repositoryReplacement(l, 'Team prompt', 'workspace'), undefined);
    assert.equal(repositoryReplacement(l, 'Mine', 'user'), undefined);
    // An ignored repository prompt (an untrusted replacement of a required one) hides nothing.
    assert.equal(repositoryReplacement(l, 'Review commit', 'user'), undefined);
    assert.ok(l.ignored.some((i) => i.name === 'Review commit'));
    // A required prompt renamed to it: in an untrusted workspace the repository prompt is the one ignored
    // (#133 review); in a trusted one it replaces the required prompt.
    assert.equal(repositoryReplacement(l, 'Team prompt', 'user', 'review-branch'), undefined);
    assert.equal(
      repositoryReplacement(other, 'Team prompt', 'user', 'review-branch')?.name,
      'Team prompt',
    );
  });

  test('replacing a required prompt needs a trusted workspace; other repository prompts do not', () => {
    const l = effectiveLibrary({
      user: EMPTY_USER_LIBRARY,
      workspace: [file('Review commit'), file('Team prompt')],
      trusted: false,
    });
    assert.equal(promptForBuiltin(l, 'review-commit')!.source, 'builtin');
    assert.deepEqual(
      l.ignored.map((i) => i.name),
      ['Review commit'],
    );
    assert.match(l.ignored[0]!.reason, /trusted workspace/);
    assert.ok(l.prompts.some((p) => p.name === 'Team prompt' && p.source === 'workspace'));
  });

  test('duplicate repository names and unreadable files are ignored with a reason', () => {
    const l = effectiveLibrary({
      user: EMPTY_USER_LIBRARY,
      workspace: [
        { file: '/ws/.sunbeam/prompts/a.md', prompt: content('Same') },
        { file: '/ws/.sunbeam/prompts/b.md', prompt: content('same') },
        { file: '/ws/.sunbeam/prompts/c.md', error: 'The front matter has no name.' },
      ],
      trusted: true,
    });
    assert.deepEqual(
      l.ignored.map((i) => i.reason),
      ['Another repository prompt has the same name.', 'The front matter has no name.'],
    );
  });
});

suite('Prompt Library: file format (#131)', () => {
  test('round trip with overrides and quoted values', () => {
    const prompt: PromptContent = {
      name: 'Review: API',
      description: '"Quoted" # not a comment',
      body: 'Default body\n\nwith {{file}}',
      overrides: { codex: '/review-branch {{base}}', 'claude-agent': 'Claude body' },
    };
    const text = serializePromptFile(prompt);
    assert.ok(text.startsWith('---\nname: "Review: API"\n'), text);
    const parsed = parsePromptFile(text);
    assert.ok(parsed.ok);
    assert.deepEqual(parsed.prompt, prompt);
  });

  test('hand-written files: CRLF, single quotes, unknown keys', () => {
    const parsed = parsePromptFile(
      "---\r\nname: 'It''s mine'\r\nauthor: x\r\n---\r\n\r\nBody\r\n<!-- sunbeam:override codex -->\r\nC\r\n",
    );
    assert.ok(parsed.ok);
    assert.deepEqual(parsed.prompt, {
      name: "It's mine",
      description: '',
      body: 'Body',
      overrides: { codex: 'C' },
    });
  });

  test('errors', () => {
    assert.deepEqual(parsePromptFile('Body'), {
      ok: false,
      error: 'The file does not start with ---.',
    });
    assert.equal(parsePromptFile('---\nname: x\n').ok, false);
    assert.equal(parsePromptFile('---\ndescription: x\n---\nb').ok, false);
  });

  test('file names', () => {
    assert.equal(promptFileName('Review: API rules!', []), 'review-api-rules.md');
    assert.equal(promptFileName('A', ['a.md', 'A-2.md']), 'a-3.md');
    assert.equal(promptFileName('???', []), 'prompt.md');
  });
});

suite('Prompt Library view: grouped by source (#146)', () => {
  const withAll = () => {
    let user = saveUserPrompt(EMPTY_USER_LIBRARY, 'user:1', content('Mine'));
    user = saveUserPrompt(user, 'review-file', content('Review file', 'edited'));
    return effectiveLibrary({
      user,
      workspace: [
        { file: '/ws/.sunbeam/prompts/team.md', prompt: content('Team') },
        { file: '/ws/.sunbeam/prompts/bad.md', error: 'The front matter has no name.' },
      ],
      trusted: true,
    });
  };

  test('groups in order Built-in, User, Repository, Not used; each prompt in its source group', () => {
    const l = withAll();
    const groups = promptGroups(l);
    assert.deepEqual(
      groups.map((g) => [g.id, g.label]),
      [
        ['group:builtin', 'Built-in'],
        ['group:user', 'User'],
        ['group:workspace', 'Repository'],
        ['group:ignored', 'Not used'],
      ],
    );
    assert.ok(groups[0]!.prompts.every((p) => p.source === 'builtin'));
    assert.ok(groups[0]!.prompts.some((p) => p.id === 'review-file' && p.edited));
    assert.deepEqual(
      groups[1]!.prompts.map((p) => p.name),
      ['Mine'],
    );
    assert.deepEqual(
      groups[2]!.prompts.map((p) => p.name),
      ['Team'],
    );
    assert.deepEqual(
      groups[3]!.ignored.map((i) => i.file),
      ['/ws/.sunbeam/prompts/bad.md'],
    );
    const names = groups[0]!.prompts.map((p) => p.name);
    assert.deepEqual(
      names,
      [...names].sort((a, b) => a.localeCompare(b)),
    );
  });

  test('empty groups are left out', () => {
    assert.deepEqual(
      promptGroups(lib()).map((g) => g.kind),
      ['builtin'],
    );
  });

  test('a shadowed built-in stays in Built-in; the repository prompt replacing it is in Repository', () => {
    const l = effectiveLibrary({
      user: EMPTY_USER_LIBRARY,
      workspace: [{ file: '/ws/.sunbeam/prompts/rb.md', prompt: content('Review branch') }],
      trusted: true,
    });
    const groups = promptGroups(l);
    const builtin = groups.find((g) => g.kind === 'builtin')!;
    const repo = groups.find((g) => g.kind === 'workspace')!;
    assert.ok(builtin.prompts.some((p) => p.id === 'review-branch' && p.shadowedBy));
    assert.deepEqual(
      repo.prompts.map((p) => p.builtinId),
      ['review-branch'],
    );
  });

  test('grouped rows leave out the plain source tag but keep edited', () => {
    const l = withAll();
    const row = (id: string, grouped: boolean) =>
      promptRow(
        l.prompts.find((p) => p.id === id || p.name === id)!,
        l,
        grouped,
      ).description;
    assert.match(row('review-file', false), /built-in, edited/);
    assert.match(row('review-file', true), /^required · edited$/);
    assert.equal(row('Mine', false), 'user');
    assert.equal(row('Mine', true), '');
    assert.equal(row('Team', false), 'repository');
    assert.equal(row('Team', true), '');
  });
});
