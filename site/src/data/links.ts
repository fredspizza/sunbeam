/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/** Links shared by every page. Internal paths go through `url()` so they work under the /sunbeam base. */

/** Prefix a site path with the base path: url('docs/') → '/sunbeam/docs/'. */
export function url(path = ''): string {
  const base = import.meta.env.BASE_URL.replace(/\/$/, '');
  return `${base}/${path.replace(/^\//, '')}`;
}

export const HOMEPAGE = 'https://soliscode.com/';
export const GITHUB = 'https://github.com/soliscode/sunbeam';
export const LICENSE = `${GITHUB}/blob/main/LICENSE`;
export const MARKETPLACE = 'https://marketplace.visualstudio.com/items?itemName=soliscode.sunbeam';
export const ACP = 'https://agentclientprotocol.com';

/** One-line pitch, from package.json "description". */
export const PITCH =
  'Supervise multiple AI coding sessions in VS Code through the Agent Client Protocol.';

/** The documentation pages, in order. Used by DocsNav, the header and the footer. */
export const docsPages = [
  { slug: 'docs/', label: 'Getting started' },
  { slug: 'docs/features/', label: 'Features' },
  { slug: 'docs/harnesses/', label: 'Harnesses' },
  { slug: 'docs/presets/', label: 'Presets and start options' },
  { slug: 'docs/settings/', label: 'Settings' },
  { slug: 'docs/privacy/', label: 'Privacy' },
] as const;
