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

| Command           | What it does                                                         |
| ----------------- | -------------------------------------------------------------------- |
| `npm install`     | Install dependencies                                                 |
| `npm run dev`     | Local dev server at <http://localhost:4321/sunbeam/>                 |
| `npm run build`   | Build the site into `dist/sunbeam/`                                  |
| `npm run preview` | Serve the built site at <http://localhost:4321/sunbeam/>             |
| `npm run deploy`  | Build, then upload to Cloudflare and serve on soliscode.com/sunbeam  |

After `npm run build`, `npx wrangler dev` serves `dist/` with Cloudflare's own asset handling (trailing-slash
redirects, the 404 page), so it is the closest local check of the deployed site.

## Layout

- `src/pages/index.astro`: the landing page
- `src/pages/docs/`: the documentation pages; the list and order is `docsPages` in `src/data/links.ts`
- `src/pages/404.astro`: the not-found page
- `src/layouts/DocsLayout.astro`: header, docs sidebar (`DocsNav`) and footer around each docs page
- `src/components/`: site header, footer, the screenshot placeholder and `ThemedScreenshot`
- `src/data/links.ts`: shared URLs, the one-line pitch and `url()`, which adds the `/sunbeam` base to internal links
- `astro.config.mjs`: `site`, `base: '/sunbeam'` and `outDir: './dist/sunbeam'`
- `wrangler.jsonc`: the Cloudflare Worker `soliscode-sunbeam` and its routes

The hero uses the extension's own icon, `../media/icon.svg`, so the two never drift apart.

All text comes from the repository's `README.md`, `package.json` and `CHANGELOG.md`. When a feature changes there,
update the matching page here.

## Screenshots

Each spot that needs a screenshot shows a dashed **Screenshot placeholder** box (`ScreenshotPlaceholder.astro`) that
says what it should show. To fill one, put the image in `src/assets/`, import it in the page and replace the
placeholder with an `<img>` (or Astro's `<Image>`).

For a screenshot with a light and a dark version, use `ThemedScreenshot` (`light`, `dark`, `alt`): it shows the one
matching the page's theme and switches with the theme toggle. Both versions should have the same size. The landing
page's overview uses it with `src/assets/sunbeam-screenshot-light.png` and `sunbeam-screenshot-dark.png` (2× window
captures; Astro builds WebP sizes from them).

For a 2× crop of one panel or form, add `natural` (shown at most at its real size, half its pixel width, instead of
filling the column) and `framed` (a thin border, for crops with an opaque background). Getting started uses
`new-session-*.png`; Features uses `sessions-panel-*.png` and `session-info-*.png`.

## How deploying works

`npm run deploy` builds the site and runs `wrangler deploy`, which uploads `dist/` as the static assets of the Worker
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
