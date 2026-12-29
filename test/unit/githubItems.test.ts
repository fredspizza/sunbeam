/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import {
  MAX_BODY,
  issueBranchName,
  issueFromElement,
  itemBlock,
  pullRequestBranchName,
  pullRequestCheckout,
  pullRequestFromElement,
  remoteFor,
  repoOfRemoteUrl,
  repoOfWebUrl,
  shellArg,
  titleSlug,
  type GitHubPullRequest,
} from '../../src/links/githubItems';
import { fetchFailure, parseRemotes } from '../../src/git/worktrees';
import { FINDING_FORMAT_INTRO, FINDINGS_BLOCK } from '../../src/prompts/variables';

/** Shaped like the GitHub Pull Requests extension's `IssueModel` (0.188.0). */
function issueModel(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number: 154,
    title: 'GitHub Pull Requests integration',
    body: 'Add actions.',
    html_url: 'https://github.com/soliscode/sunbeam/issues/154',
    remote: { owner: 'soliscode', repositoryName: 'sunbeam' },
    item: { number: 154, title: 'GitHub Pull Requests integration', url: 'https://github.com/x' },
    ...overrides,
  };
}

/** `GitHubRef` of the extension: ref, label, sha, repositoryCloneUrl, owner, name. */
function ref(name: string, owner: string, repo: string): Record<string, unknown> {
  return {
    ref: name,
    label: `${owner}:${name}`,
    sha: 'abc',
    owner,
    name: repo,
    repositoryCloneUrl: { owner, repositoryName: repo },
  };
}

/** Shaped like a `PRNode`: the row's element wraps the `PullRequestModel`. */
function prNode(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    label: '#7 Fix it',
    pullRequestModel: {
      ...issueModel({
        number: 7,
        title: 'Fix it',
        body: 'Fixes #1',
        html_url: 'https://github.com/soliscode/sunbeam/pull/7',
      }),
      base: ref('main', 'soliscode', 'sunbeam'),
      head: ref('fix/it', 'soliscode', 'sunbeam'),
      ...overrides,
    },
  };
}

suite('GitHub Pull Requests items (#154)', () => {
  suite('issueFromElement', () => {
    test('reads an IssueModel', () => {
      assert.deepEqual(issueFromElement(issueModel()), {
        number: 154,
        title: 'GitHub Pull Requests integration',
        body: 'Add actions.',
        url: 'https://github.com/soliscode/sunbeam/issues/154',
        repo: { owner: 'soliscode', name: 'sunbeam', host: 'github.com' },
      });
    });

    test('falls back to the raw item and the remote', () => {
      const issue = issueFromElement({
        item: { number: 3, title: 'T', url: 'https://ghe.example.com/a/b/issues/3' },
      });
      assert.deepEqual(issue?.repo, { owner: 'a', name: 'b', host: 'ghe.example.com' });
      assert.equal(issue.body, '');
      const viaRemote = issueFromElement(
        issueModel({ html_url: 'https://example.com/odd', item: undefined }),
      );
      assert.deepEqual(viaRemote?.repo, { owner: 'soliscode', name: 'sunbeam' }, 'no host known');
    });

    test('gives undefined for folders, other shapes and throwing getters', () => {
      for (const el of [
        undefined,
        null,
        'issue',
        42,
        { label: 'My Issues' },
        { number: 0, title: 'x', html_url: 'https://github.com/a/b/issues/0' },
        { number: 1, title: '', html_url: 'https://github.com/a/b/issues/1' },
        { number: 1, title: 'x', html_url: 'not a url' },
      ])
        assert.equal(issueFromElement(el), undefined);
      const throwing = {
        get number(): number {
          throw new Error('disposed');
        },
      };
      assert.equal(issueFromElement(throwing), undefined);
    });
  });

  suite('pullRequestFromElement', () => {
    test('reads a PRNode', () => {
      const pr = pullRequestFromElement(prNode());
      assert.equal(pr?.number, 7);
      assert.equal(pr.baseRef, 'main');
      assert.deepEqual(pr.head, {
        ref: 'fix/it',
        repo: { owner: 'soliscode', name: 'sunbeam', host: 'github.com' },
      });
      assert.deepEqual(pr.repo, { owner: 'soliscode', name: 'sunbeam', host: 'github.com' });
    });

    test("the extension's real GraphQL shape: name is the branch, the clone URL has the repository (review)", () => {
      // 0.188.0 builds head/base as GitHubRef(ref, label, sha, cloneUrl, owner, name = the branch, …).
      const graphRef = (branch: string) => ({
        ref: branch,
        owner: 'soliscode',
        name: branch,
        repositoryCloneUrl: { owner: 'soliscode', repositoryName: 'sunbeam', host: 'github.com' },
      });
      const pr = pullRequestFromElement(
        prNode({
          base: graphRef('main'),
          head: graphRef('fix/it'),
          item: { head: { ref: 'fix/it', repo: { owner: 'soliscode', name: 'fix/it' } } },
        }),
      );
      assert.deepEqual(pr?.head, {
        ref: 'fix/it',
        repo: { owner: 'soliscode', name: 'sunbeam', host: 'github.com' },
      });
      // The raw item alone: its clone URL wins over repo.name (also the branch there).
      const raw = pullRequestFromElement(
        prNode({
          head: undefined,
          item: {
            head: {
              ref: 'fix/it',
              repo: {
                owner: 'soliscode',
                name: 'fix/it',
                cloneUrl: 'https://github.com/soliscode/sunbeam.git',
              },
            },
          },
        }),
      );
      assert.deepEqual(raw?.head, {
        ref: 'fix/it',
        repo: { owner: 'soliscode', name: 'sunbeam', host: 'github.com' },
      });
    });

    test('a deleted head branch (isRemoteHeadDeleted) is left out: only pull/<N>/head has it (review)', () => {
      assert.equal(pullRequestFromElement(prNode({ isRemoteHeadDeleted: true }))?.head, undefined);
      const viaItem = pullRequestFromElement(prNode({ item: { isRemoteHeadDeleted: true } }));
      assert.equal(viaItem?.head, undefined);
      assert.ok(viaItem);
    });

    test('reads the raw item when the refs are missing', () => {
      const pr = pullRequestFromElement(
        prNode({
          base: undefined,
          head: undefined,
          item: {
            base: { ref: 'dev', repo: { owner: { login: 'soliscode' }, name: 'sunbeam' } },
            head: { ref: 'feature', repo: { owner: 'someone', name: 'sunbeam' } },
          },
        }),
      );
      assert.equal(pr?.baseRef, 'dev');
      assert.deepEqual(pr.head, {
        ref: 'feature',
        repo: { owner: 'someone', name: 'sunbeam', host: 'github.com' },
      });
    });

    test('a head without a repository (deleted fork) is left out', () => {
      const pr = pullRequestFromElement(prNode({ head: { ref: 'x' } }));
      assert.equal(pr?.head, undefined);
    });

    test('gives undefined without a base, and for issues and folders', () => {
      assert.equal(pullRequestFromElement(prNode({ base: undefined })), undefined);
      assert.equal(pullRequestFromElement(issueModel()), undefined);
      assert.equal(pullRequestFromElement({ label: 'All Open' }), undefined);
    });
  });

  test('URLs, with their host', () => {
    const gh = { owner: 'o', name: 'n', host: 'github.com' };
    assert.deepEqual(repoOfWebUrl('https://github.com/o/n/pull/3'), gh);
    assert.deepEqual(repoOfWebUrl('https://GHE.Example.com/o/n/issues/1')?.host, 'ghe.example.com');
    assert.equal(repoOfWebUrl('https://github.com/o/n'), undefined);
    for (const url of [
      'https://github.com/o/n.git',
      'https://github.com/o/n',
      'https://user@github.com/o/n/',
      'https://www.github.com/o/n',
      'git@github.com:o/n.git',
      'git@github.com:o/n.GIT',
      'git@github.com:/o/n.git',
      'ssh://git@github.com/o/n.git',
      'ssh://git@ssh.github.com:443/o/n.git',
    ])
      assert.deepEqual(repoOfRemoteUrl(url), gh, url);
    assert.deepEqual(repoOfRemoteUrl('git@github-work:o/n.git'), { ...gh, host: 'github-work' });
    // SCP-style without a user (review), but not a URL with a scheme or a Windows path.
    assert.deepEqual(repoOfRemoteUrl('github.com:o/n.git'), gh);
    assert.equal(repoOfRemoteUrl('C:/o/n'), undefined);
    assert.equal(repoOfRemoteUrl('C:\\o\\n'), undefined);
    assert.equal(repoOfRemoteUrl('file:///o/n'), undefined);
    assert.equal(repoOfRemoteUrl('/local/path'), undefined);
  });

  test('fetchFailure names the sign-in cause (review)', () => {
    assert.equal(
      fetchFailure('origin', 'fatal: bad ref', 'cli'),
      'Fetching from origin failed: fatal: bad ref',
    );
    const message =
      "Command failed\nfatal: could not read Username for 'https://github.com': terminal prompts disabled";
    const auth = fetchFailure('origin', message, 'cli');
    assert.match(auth, /^Fetching from origin needs a sign-in/);
    assert.match(auth, /gh auth setup-git/);
    // The Git extension asks for credentials itself: its error is reported as is (review).
    assert.equal(
      fetchFailure('origin', message, 'extension'),
      `Fetching from origin failed: ${message}`,
    );
  });

  test('shellArg quotes only what a shell would read (review)', () => {
    assert.equal(shellArg('refs/remotes/origin/fix/it'), 'refs/remotes/origin/fix/it');
    assert.equal(shellArg('HEAD:feat/x-1.2@v'), 'HEAD:feat/x-1.2@v');
    assert.equal(shellArg('a$(rm -rf ~)'), "'a$(rm -rf ~)'");
    assert.equal(shellArg("it's;x"), "'it'\\''s;x'");
  });

  test('branch names', () => {
    assert.equal(
      issueBranchName({ number: 154, title: 'GitHub Pull Requests: Sunbeam actions!' }),
      'issue-154-github-pull-requests-sunbeam-actions',
    );
    assert.equal(issueBranchName({ number: 2, title: '日本語' }), 'issue-2');
    assert.equal(pullRequestBranchName({ number: 7, title: 'Café au lait' }), 'pr-7-cafe-au-lait');
    const long = titleSlug('word '.repeat(30));
    assert.ok(long.length <= 40 && !long.endsWith('-'), long);
    assert.equal(titleSlug('x'.repeat(50)), 'x'.repeat(40));
  });

  test('itemBlock quotes the description, shortened', () => {
    const issue = issueFromElement(issueModel({ body: 'Line 1\r\nLine 2' }));
    assert.ok(issue);
    assert.equal(
      itemBlock(issue),
      '#154: GitHub Pull Requests integration\nhttps://github.com/soliscode/sunbeam/issues/154\n\nLine 1\nLine 2',
    );
    assert.match(itemBlock({ ...issue, body: ' ' }), /\(No description\.\)$/);
    // A quoted findings format would make the prompt a review turn (review).
    const quoted = itemBlock({ ...issue, body: `Example:\n${FINDINGS_BLOCK}\nend` });
    assert.ok(!quoted.includes(FINDING_FORMAT_INTRO), quoted);
    assert.match(quoted, /\[the findings format\]/);
    const long = itemBlock({ ...issue, body: 'a'.repeat(MAX_BODY + 10) });
    assert.match(long, /Description shortened/);
    assert.ok(long.length < MAX_BODY + 200);
  });

  suite('remotes and checkout', () => {
    const remotes = parseRemotes(
      [
        'origin\tgit@github.com:me/sunbeam.git (fetch)',
        'origin\tgit@github.com:me/sunbeam.git (push)',
        'upstream\thttps://github.com/soliscode/sunbeam.git (fetch)',
        'upstream\tno_push (push)',
        '',
      ].join('\n'),
    );
    const pr = (head?: GitHubPullRequest['head']): GitHubPullRequest => ({
      number: 7,
      title: 'Fix it',
      body: '',
      url: 'https://github.com/soliscode/sunbeam/pull/7',
      repo: { owner: 'soliscode', name: 'sunbeam', host: 'github.com' },
      baseRef: 'main',
      head,
    });

    test('parseRemotes and remoteFor', () => {
      assert.deepEqual(remotes, [
        { name: 'origin', url: 'git@github.com:me/sunbeam.git' },
        { name: 'upstream', url: 'https://github.com/soliscode/sunbeam.git' },
      ]);
      // A partial clone shows its filter after the direction (review).
      assert.deepEqual(
        parseRemotes(
          'origin\thttps://github.com/o/n.git (fetch) [blob:none]\norigin\thttps://github.com/o/n.git (push)\n',
        ),
        [{ name: 'origin', url: 'https://github.com/o/n.git' }],
      );
      assert.equal(remoteFor(remotes, { owner: 'SolisCode', name: 'Sunbeam' }), 'upstream');
      assert.equal(remoteFor(remotes, { owner: 'other', name: 'sunbeam' }), undefined);
    });

    test('remoteFor compares hosts: another server never matches, an SSH alias does (review)', () => {
      const wanted = { owner: 'soliscode', name: 'sunbeam', host: 'github.com' };
      const gitlab = [{ name: 'origin', url: 'git@gitlab.com:soliscode/sunbeam.git' }];
      assert.equal(remoteFor(gitlab, wanted), undefined);
      assert.equal(
        remoteFor([{ name: 'origin', url: 'https://ghe.example.com/soliscode/sunbeam' }], wanted),
        undefined,
      );
      assert.equal(
        remoteFor([{ name: 'work', url: 'git@github-work:soliscode/sunbeam.git' }], wanted),
        'work',
      );
      // A host without a dot is an SSH alias only in an SSH URL: over HTTPS it is another server (review).
      assert.equal(
        remoteFor([{ name: 'origin', url: 'https://intranet/soliscode/sunbeam.git' }], wanted),
        undefined,
      );
      assert.equal(
        remoteFor([{ name: 'work', url: 'ssh://git@github-work/soliscode/sunbeam.git' }], wanted),
        'work',
      );
      // The same host wins over an alias, even when the alias is origin.
      assert.equal(
        remoteFor(
          [
            { name: 'origin', url: 'git@github-work:soliscode/sunbeam.git' },
            { name: 'gh', url: 'https://github.com/soliscode/sunbeam.git' },
          ],
          wanted,
        ),
        'gh',
      );
      // A GitHub Enterprise pull request does not match the github.com clone.
      assert.equal(
        remoteFor([{ name: 'origin', url: 'https://github.com/soliscode/sunbeam' }], {
          ...wanted,
          host: 'ghe.example.com',
        }),
        undefined,
      );
    });

    test('a head on a local remote is tracked', () => {
      const checkout = pullRequestCheckout(
        pr({ ref: 'fix/it', repo: { owner: 'me', name: 'sunbeam' } }),
        remotes,
      );
      assert.deepEqual(checkout, {
        label: 'Pull request #7 (origin/fix/it)',
        branch: 'fix/it',
        fetches: [
          { remote: 'upstream', refspec: '+refs/heads/main:refs/remotes/upstream/main' },
          { remote: 'origin', refspec: '+refs/heads/fix/it:refs/remotes/origin/fix/it' },
        ],
        startPoint: 'refs/remotes/origin/fix/it',
        upstream: 'refs/remotes/origin/fix/it',
        push: { remote: 'origin', ref: 'fix/it' },
        baseRef: 'refs/remotes/upstream/main',
      });
    });

    test('a tracked head whose name is a local branch gets pr-<N>-<slug>, still tracking it', () => {
      const checkout = pullRequestCheckout(
        pr({ ref: 'fix/it', repo: { owner: 'me', name: 'sunbeam' } }),
        remotes,
        ['main', 'fix/it'],
      );
      assert.equal(checkout?.branch, 'pr-7-fix-it');
      assert.equal(checkout.upstream, 'refs/remotes/origin/fix/it');
      assert.equal(checkout.startPoint, 'refs/remotes/origin/fix/it');
    });

    test('a fork head (or none) is fetched as pull/<N>/head into a named ref, then pr-<N>-<slug>', () => {
      for (const head of [
        { ref: 'main', repo: { owner: 'stranger', name: 'sunbeam' } },
        undefined,
      ]) {
        const checkout = pullRequestCheckout(pr(head), remotes);
        assert.equal(checkout?.branch, 'pr-7-fix-it');
        assert.equal(checkout.startPoint, 'refs/sunbeam/pr/7');
        assert.equal(checkout.upstream, undefined);
        assert.equal(checkout.push, undefined);
        assert.deepEqual(checkout.fetches.at(-1), {
          remote: 'upstream',
          refspec: '+refs/pull/7/head:refs/sunbeam/pr/7',
        });
      }
    });

    test('no remote for the base repository: undefined', () => {
      assert.equal(
        pullRequestCheckout(pr(), [{ name: 'origin', url: 'git@github.com:me/x.git' }]),
        undefined,
      );
    });
  });
});
