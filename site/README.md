# Sunbeam website

The Sunbeam project site, served at <https://soliscode.com/sunbeam>.

Built with [Astro](https://astro.build) and the shared
[SolisCode web kit](https://github.com/soliscode/soliscode-webkit), deployed to Cloudflare Workers as static assets.
It is a standalone project: it has its own `package.json` and `node_modules`, and the extension's build, checks and
VSIX never include it.

## Requirements

- Node 22.23.4 or later (Astro 7.5.2's minimum; see `.nvmrc`)
- A Cloudflare login for deploying (`npx wrangler login`, once per machine)

## Commands

Run these in `site/`.

| Command               | What it does                                                                    |
| --------------------- | ------------------------------------------------------------------------------- |
| `npm install`         | Install dependencies (and the Chrome that pa11y-ci uses)                        |
| `npm run dev`         | Local dev server at <http://localhost:4321/sunbeam/>                            |
| `npm run build`       | Build the site into `dist/sunbeam/`                                             |
| `npm run preview`     | Serve the built site at <http://localhost:4321/sunbeam/>                        |
| `npm run format`      | Format the site with Prettier (and prettier-plugin-astro)                       |
| `npm run check`       | The quality gate: see [Checks](#checks)                                         |
| `npm run check:links` | Build, then check every link, external ones included                            |
| `npm run deploy`      | `check` and the external link check, then upload to Cloudflare                  |

After `npm run build`, `npx wrangler dev` serves `dist/` with Cloudflare's own asset handling (trailing-slash
redirects, the 404 page), so it is the closest local check of the deployed site.

## Checks

`npm run check` stops at the first failing step:

1. `format:check`: Prettier, with prettier-plugin-astro for the Astro files.
2. `typecheck`: `astro check`.
3. `lint`: ESLint with the extension's rules, plus eslint-plugin-astro and its strict accessibility rules, and the
   copyright header on every TS, JS and Astro file (in an Astro file, as the first thing in the frontmatter).
4. `build`.
5. `validate:html`: html-validate on `dist/` (`.htmlvalidate.mjs`).
6. `validate:links`: lychee on `dist/`, offline: internal links and `#anchors` (`lychee.toml`); then
   `scripts/link-case.mjs` checks internal links case-sensitively against `dist/`, as Cloudflare looks them up (macOS
   does not tell `Docs/` from `docs/`).
7. `a11y`: pa11y-ci, WCAG 2 AA (HTML_CodeSniffer and axe), on every built page in the light and the dark theme
   (`scripts/a11y.mjs`).

lychee is a standalone binary: `brew install lychee`. External links are checked by `check:links` and `deploy`, not by
`check`, so a network problem does not fail the everyday check.

## Layout

- `src/pages/index.astro`: the landing page
- `src/pages/docs/`: the documentation pages; the list and order is `docsPages` in `src/data/links.ts`
- `src/pages/404.astro`: the not-found page
- `src/layouts/DocsLayout.astro`: header, docs sidebar (`DocsNav`) and footer around each docs page
- `src/components/`: site header, footer and `ThemedScreenshot`
- `src/data/links.ts`: shared URLs, the one-line pitch and `url()`, which adds the `/sunbeam` base to internal links
- `astro.config.mjs`: `site`, `base: '/sunbeam'` and `outDir: './dist/sunbeam'`
- `wrangler.jsonc`: the Cloudflare Worker `soliscode-sunbeam` and its routes

The hero uses the extension's own icon, `../media/icon.svg`, so the two never drift apart.

All text comes from the repository's `README.md`, `package.json` and `CHANGELOG.md`. When a feature changes there,
update the matching page here.

## Screenshots

Screenshots live in `src/assets/` and are shown with `ThemedScreenshot` (`light`, `dark`, `alt`): it shows the version
matching the page's theme and switches with the theme toggle. Astro builds WebP sizes from the PNGs. Both versions
should have the same size; a few pixels' difference moves the content below when the theme changes.

- A 2× window capture fills the column: the landing page's overview (`sunbeam-screenshot-*.png`).
- A 2× crop of one panel or form takes `natural` (shown at most at its real size, half its pixel width, instead of
  filling the column) and `framed` (a thin border, for crops with an opaque background): Getting started
  (`new-session-*.png`) and Features (`sessions-panel-*.png`, `session-info-*.png`, `chat-*.png`).

Write the alt text from what the capture shows, not from what the page says.

## How deploying works

`npm run deploy` runs the checks (`check`, which builds the site, and the external link check) and then
`wrangler deploy`, which uploads `dist/` as the static assets of the Worker
`soliscode-sunbeam`. The Worker has no code.

- **Routes, not a custom domain.** The homepage Worker owns `soliscode.com` as a custom domain. This Worker claims
  `soliscode.com/sunbeam` and `soliscode.com/sunbeam/*` with routes, which take precedence, so the homepage repository
  needs no changes.
- **Paths.** Cloudflare looks up an asset by the full request path. Astro builds into `dist/sunbeam/` and wrangler
  serves `dist/`, so `/sunbeam/docs/` finds `dist/sunbeam/docs/index.html`. `wrangler deploy` prints a warning that the
  routes "will attempt to serve Assets on a configured path"; that is this mapping, and expected.
- **Trailing slashes.** `/sunbeam` and `/sunbeam/docs` redirect (307) to `/sunbeam/` and `/sunbeam/docs/`
  (`html_handling` default, `auto-trailing-slash`).
- **Not found.** `not_found_handling: "404-page"` serves the nearest `404.html` with status 404, which for any path
  under `/sunbeam/` is `dist/sunbeam/404.html`.

After a deploy, check <https://soliscode.com/sunbeam>, <https://soliscode.com/sunbeam/>, a docs page, a missing page
(the Sunbeam 404) and <https://soliscode.com/> (still the homepage).

## Updating the web kit

The kit is pinned to a tag. To move to a new version:

```sh
npm install github:soliscode/soliscode-webkit#vX.Y.Z
```
