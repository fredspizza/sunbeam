/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * The prompts Sunbeam ships (#131). Required ones power the Review actions (#82) and the GitHub Pull Requests
 * extension's row actions (#154), and cannot be deleted; users can edit all of them, and an edited built-in keeps
 * the user's text when these defaults change.
 *
 * Ids follow the harnesses' slash command names where one exists (#223): the slash-command fallback finds a
 * built-in by its id, so `/review` in a session whose agent does not offer it sends the `review` prompt.
 */
import { type PromptContent } from './types';

export interface BuiltinPrompt extends PromptContent {
  id: string;
  required: boolean;
}

/** The built-in transform the prompt editor's Improve button runs by default (#134). */
export const IMPROVE_PROMPT_ID = 'improve-prompt';

/** Ids of the prompts the Review actions send. */
export const REVIEW_PROMPT_IDS = {
  uncommitted: 'review',
  branch: 'review-branch',
  commit: 'review-commit',
  file: 'review-file',
} as const;

/** The prompt the Review Branch Committee actions send (#248). */
export const COMMITTEE_PROMPT_ID = 'review-branch-committee';

/** The first prompts of the GitHub Pull Requests extension's row actions (#154). */
export const GITHUB_PROMPT_IDS = {
  issue: 'work-on-issue',
  pullRequest: 'work-on-pull-request',
  review: 'review-pull-request',
} as const;

/**
 * Built-in ids that were renamed (#223): old id → new id. The user library keeps storing the old id, so an older
 * Sunbeam on the same Settings Sync account still knows the edit and doesn't drop it when it writes the library.
 */
export const RENAMED_BUILTIN_IDS: Readonly<Record<string, string>> = {
  'review-uncommitted': REVIEW_PROMPT_IDS.uncommitted,
};

export const BUILTIN_PROMPTS: readonly BuiltinPrompt[] = [
  {
    id: REVIEW_PROMPT_IDS.uncommitted,
    name: 'Review uncommitted changes',
    description: 'Review the working tree changes (staged, unstaged and untracked) for bugs',
    body:
      'Review the uncommitted changes in this working tree (`git diff HEAD`, plus untracked files) for bugs.\n\n' +
      '{{findings}}\n',
    overrides: {},
    required: true,
  },
  {
    id: REVIEW_PROMPT_IDS.branch,
    name: 'Review branch',
    description: "Review all of the branch's changes since it diverged from its base",
    body:
      'Review all changes on branch `{{branch}}` since it diverged from `{{base}}` at commit `{{mergeBase}}` ' +
      '(`git diff {{mergeBase}}`: committed and uncommitted, plus untracked files) for bugs.\n\n{{findings}}\n',
    overrides: {},
    required: true,
  },
  {
    id: COMMITTEE_PROMPT_ID,
    name: 'Review branch committee',
    description:
      'Have every review preset review the branch as your delegates, then merge their findings into one list',
    body: [
      'Run a review committee for branch `{{branch}}` (all changes since it diverged from `{{base}}` at commit ' +
        '`{{mergeBase}}`). You coordinate: do not review the code on your own.',
      '',
      "The reviewers, as Sunbeam's `delegate` tool takes them (use exactly these `agent` and `preset` ids):",
      '',
      '{{reviewPresets}}',
      '',
      '1. Start every reviewer at once: call `delegate` for each with `wait: false`, `worktree: false`, the title ' +
        '`Review · <reviewer>` and the review prompt below, unchanged.',
      '2. Wait for all of them with one `get_delegate_result` call that lists every `delegateIds`; while ' +
        '`allFinished` is false, call it again with the ones still running. When a result says ' +
        "`replyTruncated`, get that reviewer's whole reply with `get_delegate_result` and its `delegateId` alone.",
      '3. Merge the findings of the reviewers that answered. Findings about the same problem are one finding, ' +
        'even when their titles, lines or wording differ: keep the clearest title and explanation, and the ' +
        'highest severity any reviewer gave it. Re-read the code for every finding you are not sure about and ' +
        'for findings the reviewers disagree on, and drop the ones that are not real.',
      '4. Call `end_delegate` for every reviewer.',
      '5. Answer with the merged findings in the format the review prompt asks for, most severe first. Under each ' +
        "finding's explanation add an indented line `Found by: <reviewer>, <reviewer>`. Before your overall " +
        'verdict, list the reviewers that failed, timed out or gave no usable answer, if any.',
      '',
      'The review prompt for every reviewer:',
      '',
      '---',
      '',
      'Review all changes on branch `{{branch}}` since it diverged from `{{base}}` at commit `{{mergeBase}}` ' +
        '(`git diff {{mergeBase}}`: committed and uncommitted, plus untracked files) for bugs.',
      '',
      '{{findings}}',
      '',
      '---',
      '',
    ].join('\n'),
    overrides: {},
    required: true,
  },
  {
    id: REVIEW_PROMPT_IDS.commit,
    name: 'Review commit',
    description: 'Review one commit for bugs',
    body: 'Review commit `{{commit}}` (`git show {{commit}}`) for bugs.\n\n{{findings}}\n',
    overrides: {},
    required: true,
  },
  {
    id: REVIEW_PROMPT_IDS.file,
    name: 'Review file',
    description: 'Review one file for bugs',
    body:
      'Review the file `{{file}}` for bugs: read the whole file, and the code it calls where needed.\n\n' +
      '{{findings}}\n',
    overrides: {},
    required: true,
  },
  {
    id: 'review-project',
    name: 'Review project',
    description: 'Review the whole project: architecture, bugs, risky code and missing tests',
    body:
      'Review this project as a whole. Look at its structure and architecture, then for bugs, risky code, ' +
      'security problems and important gaps in the tests. Focus on what matters most; skip style nits.\n\n' +
      '{{findings}}\n',
    overrides: {},
    required: false,
  },
  // Slash commands some harnesses run natively and others do not (#223): the fallback sends these instead.
  {
    id: 'code-review',
    name: 'Code review',
    description: 'Review the current changes for correctness bugs, the way /code-review does',
    body:
      'Review the current changes for correctness bugs: the uncommitted changes (`git diff HEAD`, plus untracked ' +
      'files), or when there are none, the last commit. Read enough of the surrounding code to be sure each ' +
      'finding is real; skip style and naming nits.\n\n{{parameters}}\n\n{{findings}}\n',
    overrides: {},
    required: false,
  },
  {
    id: 'ultrareview',
    name: 'Ultra review',
    description: 'A deep, multi-pass review of the branch for bugs, the way /ultrareview does',
    body:
      'Do a deep review of all changes on branch `{{branch}}` since it diverged from `{{base}}` ' +
      '(`git diff {{mergeBase}}`, plus untracked files). Work in passes: first correctness and edge cases, then ' +
      'concurrency, error handling and resource leaks, then security, then missing or wrong tests. For every ' +
      'candidate finding, re-read the code and try to disprove it; report only what survives.\n\n' +
      '{{parameters}}\n\n{{findings}}\n',
    overrides: {},
    required: false,
  },
  {
    id: 'security-review',
    name: 'Security review',
    description:
      'Review the pending changes for security vulnerabilities, the way /security-review does',
    body:
      'Do a security review of the pending changes on this branch (`git diff {{mergeBase}}`, plus untracked ' +
      'files). Look for injection (shell, SQL, path, template), unsafe deserialization, missing authentication or ' +
      'authorization checks, secrets in code or logs, unsafe file or network access, weak cryptography and ' +
      'dangerous defaults. Report only vulnerabilities with a concrete exploit path; for each, say how it would ' +
      'be exploited.\n\n{{parameters}}\n\n{{findings}}\n',
    overrides: {},
    required: false,
  },
  {
    id: 'simplify',
    name: 'Simplify',
    description:
      'Clean up the changed code: reuse, simplification and efficiency, the way /simplify does',
    body:
      'Look at the code changed in this working tree (`git diff HEAD`, plus untracked files) and improve its ' +
      'quality without changing behavior: reuse existing helpers instead of duplicates, remove dead or ' +
      'needlessly complex code, fix obvious inefficiencies, and keep the code at the right level of ' +
      'abstraction. Do not hunt for bugs. Apply the changes, then summarize what you changed and why.\n\n' +
      '{{parameters}}\n',
    overrides: {},
    required: false,
  },
  {
    id: 'verify',
    name: 'Verify',
    description: 'Check that the recent work actually does what was asked, the way /verify does',
    body:
      'Verify the work done in this session: compare what was asked with what was changed, then build, run the ' +
      'relevant tests and, where possible, run the changed code to see it work. Report what you checked, what ' +
      'passed, what failed (with the output) and anything left unverified. Do not change files unless a check ' +
      'needs a fix I asked for.\n\n{{parameters}}\n',
    overrides: {},
    required: false,
  },
  {
    id: 'debug',
    name: 'Debug',
    description: 'Find the root cause of a problem before fixing it, the way /debug does',
    body:
      'Help me debug this problem:\n\n{{parameters}}\n\n' +
      'Reproduce it first (a command, a test or a minimal script). Then form hypotheses, check each with ' +
      'evidence (logs, a debugger, extra output) and narrow it down to the root cause. Explain the cause, then ' +
      'propose the smallest fix and how to verify it. Ask me before making large changes.\n',
    overrides: {},
    required: false,
  },
  {
    id: 'init',
    name: 'Init',
    description: 'Write an agent instructions file for this repository, the way /init does',
    body:
      'Analyze this repository and write an `AGENTS.md` at its root for AI coding agents (update it if it ' +
      'exists). Cover: what the project is, how to build, lint, test and run it (exact commands, including how ' +
      'to run a single test), the code layout and architecture that is not obvious from file names, ' +
      'conventions, and pitfalls. Be concise; do not list every file or repeat what the code says.\n\n' +
      '{{parameters}}\n',
    overrides: {
      'claude-agent':
        'Analyze this repository and write a `CLAUDE.md` at its root for Claude Code (update it if it exists; ' +
        'if an `AGENTS.md` exists, have `CLAUDE.md` import it with `@AGENTS.md` and add only Claude-specific ' +
        'notes). Cover: what the project is, how to build, lint, test and run it (exact commands, including how ' +
        'to run a single test), the code layout and architecture that is not obvious from file names, ' +
        'conventions, and pitfalls. Be concise; do not list every file or repeat what the code says.\n\n' +
        '{{parameters}}\n',
    },
    required: false,
  },
  {
    id: 'recap',
    name: 'Recap',
    description: 'Summarize this session so far, the way /recap does',
    body:
      'Give me a short recap of this session so far: the goal, what was decided, what was changed (files and ' +
      'why), what was tested and the result, and what is still open or next. Use the conversation below; do ' +
      'not change any files.\n\n{{parameters}}\n\n<conversation>\n{{transcript}}\n</conversation>\n',
    overrides: {},
    required: false,
  },
  {
    id: 'deep-research',
    name: 'Deep research',
    description:
      'Research a question across sources and write a cited report, the way /deep-research does',
    body:
      'Research this question in depth:\n\n{{parameters}}\n\n' +
      'Break it into sub-questions, search several independent sources (and this codebase where relevant), ' +
      'compare what they say and note where they disagree. Then write a structured report: a short answer ' +
      'first, then the findings by sub-question, each claim with its source, and what remains uncertain. Do not ' +
      'change any files.\n',
    overrides: {},
    required: false,
  },
  {
    id: 'grill-me',
    name: 'Grill me',
    description: 'Question me about a plan until it is clear, the way /grill-me does',
    body:
      'Grill me about this plan or idea before any work starts:\n\n{{parameters}}\n\n' +
      'Ask me pointed questions, a few at a time, about the goal, scope, edge cases, risks, alternatives and how ' +
      "we'll know it works. Challenge weak answers and assumptions. Look at the code when it helps you ask " +
      'better questions. Keep going until the plan is clear, then summarize the decisions. Do not change any ' +
      'files.\n',
    overrides: {},
    required: false,
  },
  {
    id: 'learn',
    name: 'Learn',
    description: 'Teach me how something in this codebase works, the way /learn does',
    body:
      'Teach me how this works in this codebase:\n\n{{parameters}}\n\n' +
      'Start with the big picture, then walk through the key files and functions in the order the code runs, ' +
      'with short excerpts and `path:line` references. Explain why it is built this way, not only what it does. ' +
      'End with a few questions I could answer to check my understanding. Do not change any files.\n',
    overrides: {},
    required: false,
  },
  {
    id: GITHUB_PROMPT_IDS.issue,
    name: 'Work on issue',
    description: 'The first prompt of Start Sunbeam Session for Issue (GitHub Issues view)',
    body:
      'Work on this GitHub issue:\n\n{{issue}}\n\n' +
      'Read the code the issue concerns first and ask me if anything is unclear. Then implement it, with ' +
      'tests.\n',
    overrides: {},
    required: true,
  },
  {
    id: GITHUB_PROMPT_IDS.pullRequest,
    name: 'Work on pull request',
    description:
      'The first prompt of Start Sunbeam Session for Pull Request (GitHub Pull Requests view)',
    body:
      'Work on this GitHub pull request:\n\n{{pullRequest}}\n\n' +
      'It is checked out in this working tree; its base is `{{base}}`. Read its changes ' +
      '(`git diff {{base}}...HEAD`), then tell me briefly what it does and wait for my instructions.\n',
    overrides: {},
    required: true,
  },
  {
    id: GITHUB_PROMPT_IDS.review,
    name: 'Review pull request',
    description: 'The first prompt of Review Pull Request with Sunbeam (GitHub Pull Requests view)',
    body:
      'Review this GitHub pull request:\n\n{{pullRequest}}\n\n' +
      'It is checked out in this working tree. Review all of its changes since it diverged from `{{base}}` ' +
      '(`git diff {{base}}...HEAD`) for bugs.\n\n{{findings}}\n',
    overrides: {},
    required: true,
  },
  {
    id: IMPROVE_PROMPT_ID,
    name: 'Improve prompt',
    description:
      'Rewrite the prompt editor text into a clearer, more complete prompt for a coding agent',
    body:
      'Improve the prompt below, which I am about to send to an AI coding agent working in this repository. ' +
      'Make it clear, specific and complete: state the goal, the relevant files or code, constraints, edge ' +
      'cases and how to check the result. Keep my intent, language and any details I gave; do not invent ' +
      'requirements. Look at the code if it helps you be specific, but do not modify any files.\n\n' +
      '<prompt>\n{{input}}\n</prompt>\n',
    overrides: {},
    required: false,
  },
];
