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

/** `{VAR}` in registry values (the spec's template form) → Sunbeam's `${env:VAR}`. */
function envTemplate(value: string): string {
  return value.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, '${env:$1}');
}

/** An environment variable name from any text (a header name): `X-Api-Key` → `X_API_KEY`. */
function envName(text: string): string {
  const name = text.toUpperCase().replace(/[^A-Z0-9_]/g, '_');
  return /^[A-Z_]/.test(name) ? name : `_${name}`;
}

/** The variables a value's `{VAR}` templates name, described by the entry's `variables` map. */
function templateVariables(value: string, variables: unknown, secret: boolean): RegistryVariable[] {
  const out: RegistryVariable[] = [];
  for (const [, name = ''] of value.matchAll(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g)) {
    if (out.some((v) => v.name === name)) continue;
    const d = isRecord(variables) && isRecord(variables[name]) ? variables[name] : {};
    out.push({
      name,
      description: str(d['description']) ?? '',
      secret: secret || d['isSecret'] === true,
      required: d['isRequired'] !== false,
      written: `\${env:${name}}`,
    });
  }
  return out;
}

/** One environment variable of a package: secret or required without a default → `${env:NAME}`. */
function packageVariable(raw: Record<string, unknown>): RegistryVariable | undefined {
  const name = str(raw['name']);
  if (!name) return undefined;
  const secret = raw['isSecret'] === true;
  const required = raw['isRequired'] === true;
  const fallback = typeof raw['default'] === 'string' ? raw['default'] : undefined;
  const value = typeof raw['value'] === 'string' ? envTemplate(raw['value']) : undefined;
  const written = secret
    ? `\${env:${name}}`
    : (value ?? fallback ?? (required ? `\${env:${name}}` : undefined));
  return { name, description: str(raw['description']) ?? '', secret, required, written };
}

/** A package's arguments: positional values and `--name value`; arguments without a value are left out. */
function packageArgs(raw: unknown): { args: string[]; variables: RegistryVariable[] } {
  const args: string[] = [];
  const variables: RegistryVariable[] = [];
  for (const a of list(raw)) {
    if (!isRecord(a)) continue;
    const value =
      typeof a['value'] === 'string'
        ? a['value']
        : typeof a['default'] === 'string'
          ? a['default']
          : undefined;
    variables.push(...templateVariables(value ?? '', a['variables'], a['isSecret'] === true));
    if (a['type'] === 'named') {
      const name = str(a['name']);
      if (!name) continue;
      if (value === undefined) {
        if (a['isRequired'] === true)
          variables.push({
            name: envName(name.replace(/^-+/, '')),
            description: str(a['description']) ?? `The ${name} argument`,
            secret: a['isSecret'] === true,
            required: true,
            written: undefined,
          });
        continue;
      }
      args.push(name, envTemplate(value));
    } else if (value !== undefined) args.push(envTemplate(value));
  }
  return { args, variables };
}

const DEFAULT_PACKAGE_REGISTRY: Record<string, string> = {
  npm: 'https://registry.npmjs.org',
  pypi: 'https://pypi.org',
};

/** A package as an install option: npm → npx, PyPI → uvx, OCI → docker; pinned to the entry's version. */
function packageOption(raw: Record<string, unknown>, serverName: string): InstallOption {
  const kind = str(raw['registryType']) ?? 'unknown';
  const identifier = str(raw['identifier']) ?? '';
  const version = str(raw['version']);
  const label = [kind, identifier, version].filter(Boolean).join(' ');
  const env = list(raw['environmentVariables'])
    .filter(isRecord)
    .map(packageVariable)
    .filter((v): v is RegistryVariable => !!v);
  const runtime = packageArgs(raw['runtimeArguments']);
  const pkg = packageArgs(raw['packageArguments']);
  const variables = [...env, ...runtime.variables, ...pkg.variables];
  const transport = isRecord(raw['transport']) ? str(raw['transport']['type']) : 'stdio';
  const no = (reason: string): InstallOption => ({ kind, label, unsupported: reason, variables });
  if (!identifier) return no('The entry names no package.');
  if (transport !== 'stdio')
    return no(`A ${transport ?? 'unknown'} package transport needs a URL Sunbeam cannot know.`);
  const base = str(raw['registryBaseUrl']);
  const expectedBase = DEFAULT_PACKAGE_REGISTRY[kind];
  if (base && expectedBase && base.replace(/\/+$/, '') !== expectedBase)
    return no(`Packages from ${base} are not supported (only ${expectedBase}).`);
  const envPairs = env.flatMap((v) =>
    v.written === undefined ? [] : [{ name: v.name, value: v.written }],
  );
  let command: string;
  let args: string[];
  switch (kind) {
    case 'npm':
      command = 'npx';
      args = [
        ...(runtime.args.length ? runtime.args : ['-y']),
        version ? `${identifier}@${version}` : identifier,
        ...pkg.args,
      ];
      break;
    case 'pypi':
      command = 'uvx';
      args = [...runtime.args, version ? `${identifier}==${version}` : identifier, ...pkg.args];
      break;
    case 'oci': {
      command = 'docker';
      const image =
        version && !identifier.includes(':') && !identifier.includes('@')
          ? `${identifier}:${version}`
          : identifier;
      // The container sees only the variables passed with `-e NAME` (their values come from the server's env).
      args = [
        'run',
        '-i',
        '--rm',
        ...envPairs.flatMap((p) => ['-e', p.name]),
        ...runtime.args,
        image,
        ...pkg.args,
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

/** A remote as an install option: `streamable-http` → http, `sse`; headers' `{VAR}` → `${env:VAR}`. */
function remoteOption(raw: Record<string, unknown>, serverName: string): InstallOption {
  const type = str(raw['type']) ?? 'unknown';
  const url = str(raw['url']) ?? '';
  const label = `${type} ${url}`.trim();
  const variables: RegistryVariable[] = [...templateVariables(url, raw['variables'], false)];
  const headers: { name: string; value: string }[] = [];
  for (const h of list(raw['headers'])) {
    if (!isRecord(h)) continue;
    const name = str(h['name']);
    if (!name) continue;
    const secret = h['isSecret'] === true;
    const value = typeof h['value'] === 'string' ? h['value'] : undefined;
    if (value !== undefined) {
      variables.push(...templateVariables(value, h['variables'], secret));
      headers.push({ name, value: envTemplate(value) });
    } else if (secret || h['isRequired'] === true) {
      const env = envName(name);
      variables.push({
        name: env,
        description: str(h['description']) ?? `The ${name} header`,
        secret,
        required: h['isRequired'] === true,
        written: `\${env:${env}}`,
      });
      headers.push({ name, value: `\${env:${env}}` });
    }
  }
  const transport = type === 'streamable-http' ? 'http' : type === 'sse' ? 'sse' : undefined;
  if (!transport)
    return {
      kind: 'remote',
      label,
      unsupported: `The ${type} transport is not supported.`,
      variables,
    };
  if (!url) return { kind: 'remote', label, unsupported: 'The remote has no URL.', variables };
  return {
    kind: 'remote',
    label,
    variables,
    form: { ...EMPTY_SERVER_FORM, name: serverName, transport, url: envTemplate(url), headers },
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
  if (u.search || u.hash) return 'A marketplace URL cannot have a query or fragment.';
  return '';
}

/** The marketplace URL as stored and compared: no trailing slash. */
export function normalizeMarketplaceUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

/** The list URL of a marketplace (its base URL may already end in `/v0.1`). */
export function serversUrl(base: string, query: string, cursor?: string, limit = 20): string {
  const root = normalizeMarketplaceUrl(base).replace(/\/v0(\.1)?$/, '');
  const u = new URL(`${root}/v0.1/servers`);
  if (query.trim()) u.searchParams.set('search', query.trim());
  u.searchParams.set('limit', String(limit));
  // Only the newest version of each server (the GitHub registry lists only those anyway).
  u.searchParams.set('version', 'latest');
  if (cursor) u.searchParams.set('cursor', cursor);
  return u.toString();
}

export type RegistryFetch = (
  url: string,
  init: { signal: AbortSignal; headers: Record<string, string> },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

/** Limits on a registry answer: answers that are slower or larger are refused. */
const REGISTRY_TIMEOUT_MS = 15_000;
const REGISTRY_MAX_BYTES = 5 * 1024 * 1024;
const CACHE_MS = 5 * 60_000;

/** Fetches registry pages with a timeout, a size limit and a 5-minute cache. */
export class RegistryClient {
  private readonly cache = new Map<string, { at: number; page: RegistryPage }>();

  constructor(
    private readonly fetchFn: RegistryFetch = (url, init) => fetch(url, init),
    private readonly now: () => number = Date.now,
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
      text = await res.text();
    } catch (err) {
      if (controller.signal.aborted)
        throw new Error(`The registry did not answer within ${REGISTRY_TIMEOUT_MS / 1000} s.`, {
          cause: err,
        });
      throw err;
    } finally {
      clearTimeout(timer);
    }
    if (text.length > REGISTRY_MAX_BYTES) throw new Error('The registry answer is too large.');
    let doc: unknown;
    try {
      doc = JSON.parse(text);
    } catch {
      throw new Error('The registry answer is not JSON.');
    }
    const page = parseRegistryPage(doc);
    this.cache.set(url, { at: this.now(), page });
    return page;
  }

  clear(): void {
    this.cache.clear();
  }
}
