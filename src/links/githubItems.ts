/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * GitHub Pull Requests extension integration (#154): issues and pull requests from the rows of its Issues and
 * Pull Requests views, the branch names and prompt text Sunbeam derives from them, and which local remote is
 * which GitHub repository. Pure.
 *
 * VS Code hands a `view/item/context` command the clicked row's element from `GitHub.vscode-pull-request-github`:
 * an `IssueModel` in `issues:github`, a `PRNode` (its `pullRequestModel`) in `pr:github`. Both are internal types
 * of that extension (verified against 0.188.0, docs/STATUS.md → #154), so every field is read defensively and a
 * shape that no longer fits gives undefined, never an exception.
 */

import { shortRef } from '../git/mergeBase';
import { withoutFindingsFormat } from '../prompts/variables';

/** A GitHub repository: `owner/name` on `host`. */
export interface GitHubRepo {
  owner: string;
  name: string;
  /** Lowercase, without port (`ssh.github.com` is `github.com`); undefined when unknown. */
  host?: string | undefined;
}

export interface GitHubIssue {
  number: number;
  title: string;
  /** Markdown; empty when the issue has no description. */
  body: string;
  url: string;
  repo: GitHubRepo;
}

export interface GitHubPullRequest extends GitHubIssue {
  /** The branch the pull request merges into, in `repo`. */
  baseRef: string;
  /**
   * The pull request's branch and the repository it lives in; undefined when GitHub no longer knows them or the
   * branch was deleted (`isRemoteHeadDeleted`): then only `pull/<N>/head` of the base repository has it.
   */
  head?: { ref: string; repo: GitHubRepo } | undefined;
}

/** The longest issue or pull request description a prompt quotes; the rest is left to the URL. */
export const MAX_BODY = 20_000;

const MAX_SLUG = 40;

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Reads `key` of an object; a getter that throws counts as missing. */
function prop(value: unknown, key: string): unknown {
  const r = record(value);
  if (!r) return undefined;
  try {
    return r[key];
  } catch {
    return undefined;
  }
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

function firstStr(...values: unknown[]): string | undefined {
  for (const v of values) {
    const s = str(v);
    if (s !== undefined) return s;
  }
  return undefined;
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

/** A host as `GitHubRepo.host` keeps it: lowercase, no port, no `www.`; `ssh.github.com` (SSH over 443) is `github.com`. */
function normalizeHost(host: string | undefined): string | undefined {
  const h = host
    ?.trim()
    .toLowerCase()
    .replace(/:\d+$/, '')
    .replace(/^www\./, '');
  if (!h) return undefined;
  return h === 'ssh.github.com' ? 'github.com' : h;
}

function repo(owner: string, name: string, host: string | undefined): GitHubRepo {
  const h = normalizeHost(host);
  return h ? { owner, name, host: h } : { owner, name };
}

/** `owner/name` and host of a GitHub web URL (`https://github.com/owner/name/issues/1`); undefined for others. */
export function repoOfWebUrl(url: string): GitHubRepo | undefined {
  const m = /^https?:\/\/(?:[^@/]+@)?([^/]+)\/([^/]+)\/([^/]+)\/(?:issues|pull)\/\d+/i.exec(url);
  return m?.[1] && m[2] && m[3] ? repo(m[2], m[3], m[1]) : undefined;
}

const SCHEME_URL = /^([a-z][a-z0-9+.-]*):\/\/(?:[^@/]+@)?([^/]+)\/([^/]+)\/([^/]+?)(?:\.git)?$/i;
/** `[user@]host:[/]owner/name[.git]`; a one-letter host is a Windows drive (`C:/x/y`), not SCP syntax. */
const SCP_URL = /^(?:[^@/]+@)?([^:/]{2,}):\/?([^/]+)\/([^/]+?)(?:\.git)?$/i;

/**
 * `owner/name` and host of a git remote URL: `https://github.com/o/n(.git)`, `[git@]github.com:o/n.git` (also
 * `:/o/n`), `ssh://git@github.com:22/o/n.git`. Undefined when the URL has no `owner/name` path.
 */
export function repoOfRemoteUrl(url: string): GitHubRepo | undefined {
  const trimmed = url.trim().replace(/\/+$/, '');
  const full = SCHEME_URL.exec(trimmed);
  if (full) return full[2] && full[3] && full[4] ? repo(full[3], full[4], full[2]) : undefined;
  if (trimmed.includes('://')) return undefined;
  const scp = SCP_URL.exec(trimmed);
  return scp?.[1] && scp[2] && scp[3] ? repo(scp[2], scp[3], scp[1]) : undefined;
}

/** Whether a remote URL goes over SSH (`ssh://`, `git+ssh://`, or SCP syntax), where a host may be an alias. */
function isSshUrl(url: string): boolean {
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(url.trim())?.[1]?.toLowerCase();
  return scheme === undefined ? SCP_URL.test(url.trim()) : scheme.includes('ssh');
}

/**
 * How well a remote's host fits the wanted one: 2 the same, 1 unknown on either side or an SSH alias (a host
 * without a dot from `~/.ssh/config`, e.g. `github-work`; SSH remotes only, #154 review), 0 another server
 * (GitLab, GitHub Enterprise, an intranet HTTPS host…).
 */
function hostFit(remote: string | undefined, wanted: string | undefined, ssh: boolean): number {
  if (!remote || !wanted) return 1;
  if (remote === wanted) return 2;
  return ssh && !remote.includes('.') ? 1 : 0;
}

function sameName(a: GitHubRepo, b: GitHubRepo): boolean {
  return (
    a.owner.toLowerCase() === b.owner.toLowerCase() && a.name.toLowerCase() === b.name.toLowerCase()
  );
}

/** The repository an `IssueModel` or `PullRequestModel` says it belongs to (its `remote`). */
function modelRepo(model: unknown): GitHubRepo | undefined {
  for (const remote of [prop(model, 'remote'), prop(prop(model, 'githubRepository'), 'remote')]) {
    const owner = str(prop(remote, 'owner'));
    const name = str(prop(remote, 'repositoryName'));
    if (owner && name) return repo(owner, name, str(prop(remote, 'host')));
  }
  return undefined;
}

/** Number, title, body, URL and repository of an `IssueModel`-like object (its own fields, else its `item`). */
function issueFields(model: unknown): GitHubIssue | undefined {
  const item = prop(model, 'item');
  const number = positiveInt(prop(model, 'number')) ?? positiveInt(prop(item, 'number'));
  const title = firstStr(prop(model, 'title'), prop(item, 'title'));
  const url = firstStr(prop(model, 'html_url'), prop(item, 'url'), prop(item, 'html_url'));
  if (number === undefined || title === undefined || url === undefined) return undefined;
  const repo = repoOfWebUrl(url) ?? modelRepo(model);
  if (!repo) return undefined;
  const body = firstStr(prop(model, 'body'), prop(item, 'body')) ?? '';
  return { number, title, body, url, repo };
}

/** The issue of a row in the Issues view (`issues:github`); undefined for anything else. */
export function issueFromElement(element: unknown): GitHubIssue | undefined {
  return issueFields(element);
}

/**
 * `ref` and repository of a `GitHubRef` (`head` / `base` of a `PullRequestModel`), or of the raw `item.head`.
 *
 * The clone URL comes first: for GraphQL results the extension (0.188.0) fills `GitHubRef.name` and
 * `item.head.repo.name` with the branch name, not the repository's (#154 review), so those are the last resort.
 */
function refOf(ref: unknown): { ref: string; repo: GitHubRepo | undefined } | undefined {
  const name = str(prop(ref, 'ref'));
  if (!name) return undefined;
  const cloneUrl = prop(ref, 'repositoryCloneUrl');
  const repoInfo = prop(ref, 'repo');
  const fromUrl = repoOfRemoteUrl(
    firstStr(prop(repoInfo, 'cloneUrl'), prop(repoInfo, 'clone_url')) ?? '',
  );
  const owner = firstStr(
    prop(cloneUrl, 'owner'),
    fromUrl?.owner,
    prop(ref, 'owner'),
    prop(repoInfo, 'owner'),
    prop(prop(repoInfo, 'owner'), 'login'),
  );
  const repoName = firstStr(
    prop(cloneUrl, 'repositoryName'),
    fromUrl?.name,
    prop(repoInfo, 'name'),
    prop(ref, 'name'),
  );
  const host = firstStr(prop(cloneUrl, 'host')) ?? fromUrl?.host;
  return { ref: name, repo: owner && repoName ? repo(owner, repoName, host) : undefined };
}

/**
 * The pull request of a row in the Pull Requests view (`pr:github`): a `PRNode` (its `pullRequestModel`) or a
 * `PullRequestModel` itself. Undefined for anything else, or when the base branch is unknown.
 */
export function pullRequestFromElement(element: unknown): GitHubPullRequest | undefined {
  const model = prop(element, 'pullRequestModel') ?? element;
  const fields = issueFields(model);
  if (!fields) return undefined;
  const item = prop(model, 'item');
  const base = refOf(prop(model, 'base')) ?? refOf(prop(item, 'base'));
  if (!base) return undefined;
  const head = refOf(prop(model, 'head')) ?? refOf(prop(item, 'head'));
  const headDeleted =
    prop(model, 'isRemoteHeadDeleted') === true || prop(item, 'isRemoteHeadDeleted') === true;
  return {
    ...fields,
    baseRef: base.ref,
    head:
      head?.repo && !headDeleted
        ? // A pull request's head is on the same server as the pull request.
          { ref: head.ref, repo: { ...head.repo, host: head.repo.host ?? fields.repo.host } }
        : undefined,
  };
}

/** A branch-name-safe slug of a title: lowercase letters, digits and `-`, at most 40 characters. */
export function titleSlug(title: string): string {
  const slug = title
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (slug.length <= MAX_SLUG) return slug;
  const cut = slug.slice(0, MAX_SLUG + 1);
  const dash = cut.lastIndexOf('-');
  return (dash > 0 ? cut.slice(0, dash) : cut.slice(0, MAX_SLUG)).replace(/-+$/, '');
}

function numbered(prefix: string, number: number, title: string): string {
  const slug = titleSlug(title);
  return slug ? `${prefix}-${number}-${slug}` : `${prefix}-${number}`;
}

/** The branch Start Session for Issue suggests: `issue-<N>-<slug>`. */
export function issueBranchName(issue: Pick<GitHubIssue, 'number' | 'title'>): string {
  return numbered('issue', issue.number, issue.title);
}

/** The local branch for a pull request whose head is not on a local remote: `pr-<N>-<slug>`. */
export function pullRequestBranchName(pr: Pick<GitHubIssue, 'number' | 'title'>): string {
  return numbered('pr', pr.number, pr.title);
}

/**
 * The description as a prompt quotes it. Without Sunbeam's findings format (#154 review): a quoted
 * `FINDING_FORMAT_INTRO` would make the first prompt look like a review (`isReviewPrompt`).
 */
function quotedBody(body: string): string {
  const text = withoutFindingsFormat(body.replace(/\r\n/g, '\n')).trim();
  if (!text) return '(No description.)';
  return text.length > MAX_BODY
    ? `${text.slice(0, MAX_BODY).trimEnd()}\n\n(Description shortened; read the rest at the URL.)`
    : text;
}

/** `{{issue}}` / `{{pullRequest}}`: number and title, URL, then the description. */
export function itemBlock(item: GitHubIssue): string {
  return `#${item.number}: ${item.title}\n${item.url}\n\n${quotedBody(item.body)}`;
}

/**
 * The remote that is `repo` (same `owner/name`, on its host or an SSH alias); a remote on the same host wins, then
 * `origin`, then the first.
 */
export function remoteFor(
  remotes: readonly { name: string; url: string }[],
  wanted: GitHubRepo,
): string | undefined {
  let best: { name: string; score: number } | undefined;
  for (const r of remotes) {
    const of = repoOfRemoteUrl(r.url);
    if (!of || !sameName(of, wanted)) continue;
    const fit = hostFit(of.host, wanted.host, isSshUrl(r.url));
    if (!fit) continue;
    const score = fit * 2 + (r.name === 'origin' ? 1 : 0);
    if (!best || score > best.score) best = { name: r.name, score };
  }
  return best?.name;
}

/** How a pull request is checked out into a new worktree (New Session form, #154). */
export interface PullRequestCheckout {
  /** Shown as the form's Source choice. */
  label: string;
  /** The local branch to create. */
  branch: string;
  /** Fetched first, in order (the base branch, then the pull request's head into `startPoint`). */
  fetches: { remote: string; refspec: string }[];
  /** The new branch's start: the fetched head, as a full ref (`refs/remotes/…` or `refs/sunbeam/pr/<N>`). */
  startPoint: string;
  /**
   * Set as the new branch's upstream (`refs/remotes/<remote>/<branch>`), so commits can be pushed to the pull
   * request. Undefined: the branch gets no upstream at all (a fork's or deleted head has no branch to track).
   */
  upstream?: string | undefined;
  /**
   * Where commits go to reach the pull request (with `upstream`): `git push <remote> HEAD:<ref>`. A plain
   * `git push` refuses (`push.default=simple`) when the local branch is named differently.
   */
  push?: { remote: string; ref: string } | undefined;
  /** The session's base (the pull request's base branch on its remote), e.g. `refs/remotes/upstream/main`. */
  baseRef: string;
}

/**
 * Full refs for git (#154 review): `upstream/main` would mean a local branch or tag of that name first, should one
 * exist. Shown shortened (`shortRef`).
 */
function remoteRef(remote: string, branch: string): string {
  return `refs/remotes/${remote}/${branch}`;
}

/**
 * `value` as one shell word for a command Sunbeam writes into a prompt or hint (#154 review): as is when it only has
 * characters no shell treats specially, else single-quoted. Branch names may contain `$`, `` ` ``, `;`, `|`, `&`…
 */
export function shellArg(value: string): string {
  return /^[A-Za-z0-9._/@:+=,%-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * How to check `pr` out in a repository with `remotes` and `localBranches`. The head branch is tracked when a remote
 * is its repository (a same-repository pull request, or one from a fork the user added as a remote): a new local
 * branch of the same name, or `pr-<N>-<slug>` when that name is taken (the author's own branch). Otherwise
 * `pull/<N>/head` of the base repository is fetched into `refs/sunbeam/pr/<N>` and goes into a new `pr-<N>-<slug>`
 * branch with no upstream: a named ref, not `FETCH_HEAD` (an autofetch can move it), and outside `refs/remotes/`
 * (#154 review), where git would make it the branch's upstream (`branch.autoSetupMerge`) and it would overwrite the
 * tracking ref of a real `pr/<N>` branch. Undefined when no remote is the base repository.
 */
export function pullRequestCheckout(
  pr: GitHubPullRequest,
  remotes: readonly { name: string; url: string }[],
  localBranches: readonly string[] = [],
): PullRequestCheckout | undefined {
  const baseRemote = remoteFor(remotes, pr.repo);
  if (!baseRemote) return undefined;
  const baseRef = remoteRef(baseRemote, pr.baseRef);
  const baseFetch = { remote: baseRemote, refspec: `+refs/heads/${pr.baseRef}:${baseRef}` };
  const headRemote = pr.head ? remoteFor(remotes, pr.head.repo) : undefined;
  if (pr.head && headRemote) {
    const upstream = remoteRef(headRemote, pr.head.ref);
    return {
      label: `Pull request #${pr.number} (${shortRef(upstream)})`,
      branch: localBranches.includes(pr.head.ref) ? pullRequestBranchName(pr) : pr.head.ref,
      fetches: [
        baseFetch,
        { remote: headRemote, refspec: `+refs/heads/${pr.head.ref}:${upstream}` },
      ],
      startPoint: upstream,
      upstream,
      push: { remote: headRemote, ref: pr.head.ref },
      baseRef,
    };
  }
  const pulled = `refs/sunbeam/pr/${pr.number}`;
  return {
    label: `Pull request #${pr.number} (${baseRemote} pull/${pr.number}/head)`,
    branch: pullRequestBranchName(pr),
    fetches: [baseFetch, { remote: baseRemote, refspec: `+refs/pull/${pr.number}/head:${pulled}` }],
    startPoint: pulled,
    baseRef,
  };
}
