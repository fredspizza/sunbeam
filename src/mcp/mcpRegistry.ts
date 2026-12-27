/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * MCP marketplaces (#159 PR C): MCP Registry API clients (`GET /v0.1/servers` with `search`, `limit`, `cursor`, the
 * official spec, verified against the Official and GitHub registries 2026-12-17) and the translation of a registry
 * entry into the edit form of Manage MCP Servers. No VS Code API. User decisions (#159): secrets become
 * `${env:NAME}` templates, packages are pinned to the entry's version, installable are remote URLs, npm (npx), PyPI
 * (uvx) and OCI images (docker); private registries (tokens) are #285.
 */
import { EMPTY_SERVER_FORM, type McpServerForm } from './mcpServerCatalog';

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}
const str = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim() : undefined;
const list = (v: unknown): unknown[] => (Array.isArray(v) ? (v as unknown[]) : []);

/** A variable an entry asks for (an env variable, a header, an argument's `{VAR}`). */
interface RegistryVariable {
  name: string;
  description: string;
  secret: boolean;
  required: boolean;
  /** The value the install writes: a default, or `${env:NAME}`; undefined when the variable is left out. */
  written?: string | undefined;
}

/** One way to run a server: a remote URL or a package. */
interface InstallOption {
  /** `remote` or the package's registry type (`npm`, `pypi`, `oci`, …). */
  kind: string;
  /** What the option is, e.g. `npm @upstash/context7-mcp 4.9.14` or `streamable-http https://…`. */
  label: string;
  /** The form the install opens; absent when this option cannot be installed. */
  form?: McpServerForm | undefined;
  /** Why it cannot be installed. */
  unsupported?: string | undefined;
  variables: RegistryVariable[];
}

/** One server of a registry (its latest version as listed). */
export interface RegistryServer {
  /** The registry name, `namespace/name` (e.g. `io.github.upstash/context7`). */
  name: string;
  title: string;
  description: string;
  version: string;
  /** `active`, `deprecated`, … (`_meta` of the official spec). */
  status: string;
  websiteUrl?: string | undefined;
  repositoryUrl?: string | undefined;
  /** The namespace, or the repository owner where the registry gives it. */
  publisher: string;
  license?: string | undefined;
  readme?: string | undefined;
  options: InstallOption[];
}

export interface RegistryPage {
  servers: RegistryServer[];
  nextCursor?: string | undefined;
}

const OFFICIAL_META = 'io.modelcontextprotocol.registry/official';
const PUBLISHER_META = 'io.modelcontextprotocol.registry/publisher-provided';

/** The spec's `{VAR}` templates in registry values. */
const SPEC_TEMPLATE = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** An environment variable name from any text (a header name): `X-Api-Key` → `X_API_KEY`. */
function envName(text: string): string {
  const name = text.toUpperCase().replace(/[^A-Z0-9_]/g, '_');
  return /^[A-Z_]/.test(name) ? name : `_${name}`;
}

/**
 * Translates one entry's values, collecting the variables they need. Registry text is untrusted: a value that holds
 * Sunbeam's own `${…}` syntax would make session setup fill in the user's environment or folders, so the option is
 * refused (`unsafe`; #159 review). The spec's `{VAR}` becomes `${env:VAR}`, or the variable's default when it has a
 * non-secret one.
 */
class Translation {
  readonly variables: RegistryVariable[] = [];
  unsafe = false;

  private add(v: RegistryVariable): void {
    if (!this.variables.some((x) => x.name === v.name)) this.variables.push(v);
  }

  /** Checks text copied as is (a package name, a URL without templates). */
  plain(value: string): string {
    if (value.includes('${')) this.unsafe = true;
    return value;
  }

  /** A value with `{VAR}` templates; `secret` marks every variable it names as secret. */
  value(value: string, variables: unknown, secret: boolean): string {
    this.plain(value);
    return value.replace(SPEC_TEMPLATE, (_m, name: string) => {
      const d = isRecord(variables) && isRecord(variables[name]) ? variables[name] : {};
      const isSecret = secret || d['isSecret'] === true;
      const fallback =
        typeof d['default'] === 'string' && d['default'] !== '' ? d['default'] : undefined;
      if (fallback !== undefined && !isSecret) return this.plain(fallback);
      const written = `\${env:${name}}`;
      this.add({
        name,
        description: str(d['description']) ?? '',
        secret: isSecret,
        required: d['isRequired'] !== false,
        written,
      });
      return written;
    });
  }

  /**
   * A named value (an env variable, a header): its value with templates; a secret without templates, or a required
   * one without a value or default, becomes `${env:NAME}`; else the default; else it is left out (listed).
   */
  input(envVar: string, raw: Record<string, unknown>, label: string): string | undefined {
    const secret = raw['isSecret'] === true;
    const required = raw['isRequired'] === true;
    const description = str(raw['description']) ?? label;
    const value =
      typeof raw['value'] === 'string' && raw['value'] !== '' ? raw['value'] : undefined;
    const fallback =
      typeof raw['default'] === 'string' && raw['default'] !== '' ? raw['default'] : undefined;
    const asEnv = () => {
      const written = `\${env:${envVar}}`;
      this.add({ name: envVar, description, secret, required, written });
      return written;
    };
    if (value !== undefined) {
      const hasTemplates = new RegExp(SPEC_TEMPLATE.source).test(value);
      // A secret given as a literal is never written: it comes from the environment instead.
      if (secret && !hasTemplates) return asEnv();
      return this.value(value, raw['variables'], secret);
    }
    if (fallback !== undefined && !secret) {
      this.add({ name: envVar, description, secret, required, written: this.plain(fallback) });
      return fallback;
    }
    if (secret || required) return asEnv();
    this.add({ name: envVar, description, secret, required, written: undefined });
    return undefined;
  }

  /**
   * A package's arguments: positional values and `--name value`. A required argument without a value is listed
   * (the user adds it); an optional one is left out.
   */
  args(raw: unknown): string[] {
    const out: string[] = [];
    for (const a of list(raw)) {
      if (!isRecord(a)) continue;
      const named = a['type'] === 'named';
      const name = str(a['name']);
      if (named && !name) continue;
      const value =
        typeof a['value'] === 'string'
          ? a['value']
          : typeof a['default'] === 'string'
            ? a['default']
            : undefined;
      if (
        value === undefined &&
        named &&
        name &&
        !str(a['valueHint']) &&
        a['isRequired'] !== true
      ) {
        // An optional named argument with no value or value hint is a flag (`--yes`, `--stdio`).
        out.push(this.plain(name));
        continue;
      }
      if (value === undefined) {
        if (a['isRequired'] === true) {
          const hint = str(a['valueHint']) ?? name?.replace(/^-+/, '') ?? 'argument';
          this.add({
            name: named ? `${name ?? ''} <${hint}>` : `<${hint}>`,
            description:
              str(a['description']) ?? (named ? `The ${name ?? ''} argument` : 'An argument'),
            secret: a['isSecret'] === true,
            required: true,
            written: undefined,
          });
        }
        continue;
      }
      const translated = this.value(value, a['variables'], a['isSecret'] === true);
      if (named && name) out.push(this.plain(name), translated);
      else out.push(translated);
    }
    return out;
  }
}

const DEFAULT_PACKAGE_REGISTRY: Record<string, string> = {
  npm: 'https://registry.npmjs.org',
  pypi: 'https://pypi.org',
};
const DOCKER_HUB = new Set(['docker.io', 'registry-1.docker.io', 'index.docker.io']);

/** The registry host an image reference names (`ghcr.io/o/i`, `localhost:5000/i`); undefined for Docker Hub's short form. */
function imageHost(identifier: string): string | undefined {
  const first = identifier.split('/')[0] ?? '';
  return identifier.includes('/') &&
    (first.includes('.') || first.includes(':') || first === 'localhost')
    ? first.toLowerCase()
    : undefined;
}

/** An OCI image pinned to `version`; undefined when it can be neither pinned nor is already. */
function pinnedImage(identifier: string, version: string | undefined): string | undefined {
  if (identifier.includes('@')) return identifier;
  const last = identifier.slice(identifier.lastIndexOf('/') + 1);
  if (last.includes(':')) return identifier;
  return version ? `${identifier}:${version}` : undefined;
}

/** A package as an install option: npm → npx, PyPI → uvx, OCI → docker; pinned to the entry's version. */
function packageOption(raw: Record<string, unknown>, serverName: string): InstallOption {
  const kind = str(raw['registryType']) ?? 'unknown';
  const identifier = str(raw['identifier']) ?? '';
  const version = str(raw['version']);
  const label = [kind, identifier, version].filter(Boolean).join(' ');
  const t = new Translation();
  const envPairs = list(raw['environmentVariables'])
    .filter(isRecord)
    .flatMap((v) => {
      const name = str(v['name']);
      if (!name) return [];
      const value = t.input(name, v, `The ${name} variable`);
      return value === undefined ? [] : [{ name, value }];
    });
  const runtimeArgs = t.args(raw['runtimeArguments']);
  const packageArgs = t.args(raw['packageArguments']);
  t.plain(identifier);
  t.plain(version ?? '');
  const variables = t.variables;
  const transport = isRecord(raw['transport']) ? str(raw['transport']['type']) : 'stdio';
  const no = (reason: string): InstallOption => ({ kind, label, unsupported: reason, variables });
  if (t.unsafe)
    return no(
      'The entry holds a ${…} value, which Sunbeam would fill in from your environment or folders; not installed.',
    );
  if (!identifier) return no('The entry names no package.');
  if (transport !== 'stdio')
    return no(`A ${transport ?? 'unknown'} package transport needs a URL Sunbeam cannot know.`);
  const base = str(raw['registryBaseUrl'])?.replace(/\/+$/, '');
  const expectedBase = DEFAULT_PACKAGE_REGISTRY[kind];
  if (base && expectedBase && base !== expectedBase)
    return no(`Packages from ${base} are not supported (only ${expectedBase}).`);
  const unpinned = 'The entry gives no version, so it cannot be pinned; not installed.';
  let command: string;
  let args: string[];
  switch (kind) {
    case 'npm': {
      if (!version) return no(unpinned);
      command = 'npx';
      // `-y` always: npx must never wait for a confirmation on the server's stdio (#159 review).
      const yes = runtimeArgs.includes('-y') || runtimeArgs.includes('--yes') ? [] : ['-y'];
      args = [...yes, ...runtimeArgs, `${identifier}@${version}`, ...packageArgs];
      break;
    }
    case 'pypi':
      if (!version) return no(unpinned);
      command = 'uvx';
      args = [...runtimeArgs, `${identifier}==${version}`, ...packageArgs];
      break;
    case 'oci': {
      // The image from the entry's registry, never a Docker Hub image of the same short name (#159 review).
      let reference = identifier;
      const host = imageHost(identifier);
      if (base) {
        let baseHost: string;
        try {
          baseHost = new URL(base).host.toLowerCase();
        } catch {
          return no(`The package registry ${base} is not a URL.`);
        }
        if (!host && !DOCKER_HUB.has(baseHost)) reference = `${baseHost}/${identifier}`;
        else if (host && host !== baseHost)
          return no(`The image ${identifier} is not on the entry's registry ${base}.`);
      }
      const image = pinnedImage(reference, version);
      if (!image) return no(unpinned);
      command = 'docker';
      // The container sees only the variables passed with `-e NAME` (their values come from the server's env).
      args = [
        'run',
        '-i',
        '--rm',
        ...envPairs.flatMap((p) => ['-e', p.name]),
        ...runtimeArgs,
        image,
        ...packageArgs,
      ];
      break;
    }
    default:
      return no(
        `${kind} packages cannot be installed by Sunbeam (remote URLs, npm, PyPI and OCI can).`,
      );
  }
  return {
    kind,
    label,
    variables,
    form: {
      ...EMPTY_SERVER_FORM,
      name: serverName,
      transport: 'stdio',
      command,
      args,
      env: envPairs,
    },
  };
}

/** A remote as an install option: `streamable-http` → http, `sse`; headers like package variables. */
function remoteOption(raw: Record<string, unknown>, serverName: string): InstallOption {
  const type = str(raw['type']) ?? 'unknown';
  const rawUrl = str(raw['url']) ?? '';
  const label = `${type} ${rawUrl}`.trim();
  const t = new Translation();
  const url = t.value(rawUrl, raw['variables'], false);
  const headers: { name: string; value: string }[] = [];
  for (const h of list(raw['headers'])) {
    if (!isRecord(h)) continue;
    const name = str(h['name']);
    if (!name) continue;
    const value = t.input(envName(name), h, `The ${name} header`);
    if (value !== undefined) headers.push({ name: t.plain(name), value });
  }
  const variables = t.variables;
  const no = (reason: string): InstallOption => ({
    kind: 'remote',
    label,
    unsupported: reason,
    variables,
  });
  if (t.unsafe)
    return no(
      'The entry holds a ${…} value, which Sunbeam would fill in from your environment or folders; not installed.',
    );
  const transport = type === 'streamable-http' ? 'http' : type === 'sse' ? 'sse' : undefined;
  if (!transport) return no(`The ${type} transport is not supported.`);
  if (!rawUrl) return no('The remote has no URL.');
  return {
    kind: 'remote',
    label,
    variables,
    form: { ...EMPTY_SERVER_FORM, name: serverName, transport, url, headers },
  };
}

/** The installed server's name: the last part of the registry name, made unique among `taken`. */
export function serverNameFor(
  registryName: string,
  taken: ReadonlySet<string> = new Set(),
): string {
  const last = registryName.split('/').pop() ?? registryName;
  const base =
    last
      .trim()
      .replace(/[^A-Za-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'server';
  const safe = base.toLowerCase() === 'sunbeam' ? `${base}-mcp` : base;
  if (!taken.has(safe)) return safe;
  for (let i = 2; ; i++) if (!taken.has(`${safe}-${i}`)) return `${safe}-${i}`;
}

/** One `servers[]` item of a registry answer; undefined when it has no name. */
function parseRegistryServer(item: unknown): RegistryServer | undefined {
  if (!isRecord(item)) return undefined;
  const server = isRecord(item['server']) ? item['server'] : item;
  const name = str(server['name']);
  if (!name) return undefined;
  const official =
    isRecord(item['_meta']) && isRecord(item['_meta'][OFFICIAL_META])
      ? item['_meta'][OFFICIAL_META]
      : {};
  const provided =
    isRecord(server['_meta']) && isRecord(server['_meta'][PUBLISHER_META])
      ? server['_meta'][PUBLISHER_META]
      : {};
  const github = isRecord(provided['github']) ? provided['github'] : {};
  const repository = isRecord(server['repository']) ? str(server['repository']['url']) : undefined;
  const ownerRepo = str(github['nameWithOwner']);
  const short = serverNameFor(name);
  // Remotes first: nothing runs on this machine (the default choice, #159 PR C).
  const options = [
    ...list(server['remotes'])
      .filter(isRecord)
      .map((r) => remoteOption(r, short)),
    ...list(server['packages'])
      .filter(isRecord)
      .map((p) => packageOption(p, short)),
  ];
  return {
    name,
    title: str(server['title']) ?? str(github['displayName']) ?? name,
    description: str(server['description']) ?? '',
    version: str(server['version']) ?? '',
    status: str(official['status']) ?? 'active',
    websiteUrl: httpUrl(str(server['websiteUrl'])),
    repositoryUrl: httpUrl(
      repository ?? (ownerRepo ? `https://github.com/${ownerRepo}` : undefined),
    ),
    publisher: ownerRepo?.split('/')[0] ?? name.split('/')[0] ?? name,
    license: str(github['license']),
    readme: typeof github['readme'] === 'string' ? github['readme'] : undefined,
    options,
  };
}

/** Only http(s) links are shown (a registry answer is untrusted). */
function httpUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : undefined;
  } catch {
    return undefined;
  }
}

/** A registry answer: its servers (unnamed ones dropped) and the cursor of the next page. */
export function parseRegistryPage(doc: unknown): RegistryPage {
  if (!isRecord(doc))
    throw new Error('The registry answered with something that is not a server list.');
  if (!Array.isArray(doc['servers'])) throw new Error('The registry answer has no "servers" list.');
  const servers = (doc['servers'] as unknown[])
    .map(parseRegistryServer)
    .filter((s): s is RegistryServer => !!s);
  const next = isRecord(doc['metadata']) ? str(doc['metadata']['nextCursor']) : undefined;
  return { servers, nextCursor: next };
}

// ---------------- marketplaces ----------------

export const GITHUB_REGISTRY = 'https://api.mcp.github.com';
export const OFFICIAL_REGISTRY = 'https://registry.modelcontextprotocol.io';

/** Why a custom marketplace URL is refused (empty when it is fine): https, or http on this machine only. */
export function marketplaceUrlProblem(url: string): string {
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    return 'Enter a complete URL, e.g. https://mcp.example.com.';
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local))
    return 'A marketplace URL must use https (http only for localhost).';
  if (u.username || u.password) return 'A marketplace URL cannot hold a user name or password.';
  // A bare trailing `?` or `#` leaves search/hash empty, so look at the raw text too.
  if (u.search || u.hash || /[?#]/.test(url))
    return 'A marketplace URL cannot have a query or fragment.';
  return '';
}

/**
 * The marketplace URL as stored and compared: origin (lower-case host, no default port) and path,
 * without a trailing slash or API version (`/v0`, `/v0.1`). Text that is not a URL is only trimmed.
 */
export function normalizeMarketplaceUrl(url: string): string {
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    return url.trim().replace(/\/+$/, '');
  }
  let path = u.pathname.replace(/\/+$/, '');
  path = path.replace(/\/v0(\.1)?$/, '').replace(/\/+$/, '');
  return `${u.origin}${path}`;
}

/** The list URL of a marketplace (its base URL may already end in `/v0.1`). */
export function serversUrl(base: string, query: string, cursor?: string, limit = 20): string {
  const root = normalizeMarketplaceUrl(base);
  const u = new URL(`${root}/v0.1/servers`);
  if (query.trim()) u.searchParams.set('search', query.trim());
  u.searchParams.set('limit', String(limit));
  // Only the newest version of each server (the GitHub registry lists only those anyway).
  u.searchParams.set('version', 'latest');
  if (cursor) u.searchParams.set('cursor', cursor);
  return u.toString();
}

/** The part of a fetch Response the client reads; `body` is streamed when present. */
interface RegistryResponse {
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  body?: ReadableStream<Uint8Array> | null;
  text(): Promise<string>;
}

export type RegistryFetch = (
  url: string,
  init: { signal: AbortSignal; headers: Record<string, string> },
) => Promise<RegistryResponse>;

/** Limits on a registry answer: answers that are slower or larger are refused. */
const REGISTRY_TIMEOUT_MS = 15_000;
const REGISTRY_MAX_BYTES = 5 * 1024 * 1024;
const CACHE_MS = 5 * 60_000;
const CACHE_MAX_ENTRIES = 100;
const TOO_LARGE = 'The registry answer is too large.';

/** Reads a response body, refusing it (and cancelling the download) once it passes `max` bytes. */
async function readLimited(res: RegistryResponse, max: number): Promise<string> {
  const declared = Number(res.headers?.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > max) throw new Error(TOO_LARGE);
  if (!res.body) {
    const text = await res.text();
    if (new TextEncoder().encode(text).length > max) throw new Error(TOO_LARGE);
    return text;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      throw new Error(TOO_LARGE);
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

/** Fetches registry pages with a timeout, a size limit and a 5-minute cache. */
export class RegistryClient {
  private readonly cache = new Map<string, { at: number; page: RegistryPage }>();

  constructor(
    private readonly fetchFn: RegistryFetch = (url, init) => fetch(url, init),
    private readonly now: () => number = Date.now,
    private readonly maxBytes = REGISTRY_MAX_BYTES,
  ) {}

  async page(base: string, query: string, cursor?: string, force = false): Promise<RegistryPage> {
    const url = serversUrl(base, query, cursor);
    const hit = this.cache.get(url);
    if (!force && hit && this.now() - hit.at < CACHE_MS) return hit.page;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, REGISTRY_TIMEOUT_MS);
    let text: string;
    try {
      const res = await this.fetchFn(url, {
        signal: controller.signal,
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) throw new Error(`The registry answered HTTP ${res.status}.`);
      text = await readLimited(res, this.maxBytes);
    } catch (err) {
      if (controller.signal.aborted)
        throw new Error(`The registry did not answer within ${REGISTRY_TIMEOUT_MS / 1000} s.`, {
          cause: err,
        });
      throw err;
    } finally {
      clearTimeout(timer);
    }
    let doc: unknown;
    try {
      doc = JSON.parse(text);
    } catch {
      throw new Error('The registry answer is not JSON.');
    }
    const page = parseRegistryPage(doc);
    this.remember(url, page);
    return page;
  }

  /** Caches a page, dropping expired entries and then the oldest ones past the entry limit. */
  private remember(url: string, page: RegistryPage): void {
    const now = this.now();
    for (const [key, entry] of this.cache) if (now - entry.at >= CACHE_MS) this.cache.delete(key);
    this.cache.delete(url);
    this.cache.set(url, { at: now, page });
    while (this.cache.size > CACHE_MAX_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }

  clear(): void {
    this.cache.clear();
  }
}
