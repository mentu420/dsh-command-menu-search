---
description: "Ctrl/Cmd+F searches the current session and Ctrl/Cmd+Shift+F opens a Codex-style command menu for chats, actions, workspace files, and text in one screen."
kind: "package-bundle"
---

# dsh-command-menu-search

English | [中文](README.zh.md)

<a href="https://github.com/mentu420/dsh-command-menu-search/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/mentu420/dsh-command-menu-search/actions/workflows/ci.yml/badge.svg" /></a>
<a href="https://github.com/mentu420/dsh-command-menu-search/releases"><img alt="Release" src="https://img.shields.io/github/v/release/mentu420/dsh-command-menu-search" /></a>
<a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/License-MIT-yellow.svg" /></a>
<img alt="DSH: 0.4" src="https://img.shields.io/badge/DSH-0.4-4d6bfe" />

## Summary

A "current-session search + command menu" plugin. `Ctrl/Cmd+F` keeps the compact in-conversation find bar; `Cmd/Ctrl+Shift+F` opens a Codex-style command menu that does four things in one dialog: find past chats, run common DSH actions and settings entries, search workspace files by name/path, and search workspace text by content and jump to the matching line. Session bodies and tool output are indexed locally by the Host in SQLite FTS5; the browser half only handles interaction and results, and file/text search only accepts workspace directories already registered in DSH session headers.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)
- [License](#license)

-----

<a id="use-this-package"></a>
## Use this package

Enable **Session Search & Command Menu** in the Web or Desktop **Plugins** page. The plugin registers a full-frame overlay in `shell.overlay` and mounts a Host route at `/session-search`. There is no build step: `lib/*.js` are the distributed artifacts.

### Installing the Bundle

Install from npm:

```sh
dsh plugin --profile <profile> add dsh-command-menu-search
```

pnpm's fresh-release window can skip a version published within the last 24 hours; name the exact version to install it right away or to pin a reproducible install:

```sh
dsh plugin --profile <profile> add dsh-command-menu-search@0.7.1
```

The release workflow also attaches prebuilt tarballs (`dsh-command-menu-search-<version>.tgz` and the version-free `dsh-command-menu-search.tgz`) to each GitHub release as a fallback that needs no registry:

```sh
dsh plugin --profile <profile> add https://github.com/mentu420/dsh-command-menu-search/releases/latest/download/dsh-command-menu-search.tgz
```

For local development, install the directory with `dsh plugin --profile <profile> add /path/to/dsh-command-menu-search`, or use **Plugins** → **Add plugin** in Desktop. If the harness starts through npx, prefix the command with `npx @deepseek-ai/dsh`.

After installing or updating, reload the window (`Cmd/Ctrl+R`) so the new client bundle loads. Host-side changes in `lib/index.js` or `lib/store.js` need a full DSH restart to reload routes and index logic; changes limited to `lib/client.js` only need a page reload. The database path and localStorage keys keep the `dsh-find-in-sessions` prefix so upgrades preserve existing indexes and user settings.

### Compatibility

- DeepSeek Harness: `^0.4.0-rc.1` (see `engines.dsh` in `package.json`)
- Node.js: `^24.22.3 || >=26.13.1` (uses the built-in `node:sqlite` with FTS5)
- Optional sidebar: `dsh-better-sidebar` (verified with 0.35.1). Used only for session/tool-hit preview tabs; file/text hits use the native DSH right sidebar and do not depend on it

### Usage

1. In any session press `Ctrl/Cmd+F` to open the current-session find bar; type a keyword and press `Enter` to jump to the next hit, `Shift+Enter` for the previous one, `Esc` to close.
2. Press `Cmd/Ctrl+Shift+F` to open the global command menu. The placeholder follows the active tab: `Search sessions` / `Search actions` / `Search files`.
3. Switch scope with the bottom tabs `All / Chats / Actions / Files / Text`; use `↑` `↓` to move the selection, `Enter` to open, and `Esc` or the backdrop to close.
4. With the `All` tab empty, quick actions, recent chats, and recent files appear; typing aggregates matching actions, chats, files, and text hits.
5. The `Files` tab shows recent files for the current workspace when empty and filters by file name/path when typing; switch workspace at the bottom. Opening a file uses the native DSH right sidebar.
6. The `Text` tab searches current-workspace file contents, showing path, line number, and the matching line; filter by file type (for example `*.ts` or `*.vue`) and open a hit at its line number.

### Keyboard

| Keys | Action |
| --- | --- |
| `Ctrl/Cmd+F` | Open the current-session find bar |
| `Cmd/Ctrl+Shift+F` | Open or focus the global command menu |
| `Enter` (local find) | Jump to the next hit; starts at the first when nothing is selected, wrapping at the end |
| `Shift+Enter` (local find) | Jump to the previous hit |
| `↑` / `↓` | Local find: select and jump; global menu: move selection only |
| `←` / `→` (global menu input) | Move the caret |
| `Enter` (global menu) | Open the selected action, chat, file, or text hit |
| `Esc` | Close the current find bar or command menu |
| `F3` / `Shift+F3` | Move forward/back one hit in the local find bar |

`Cmd/Ctrl+K` is already used by DSH and `Cmd/Ctrl+P` is DSH's built-in file palette shortcut; this plugin binds neither.

### Current-session find bar

- At most 420px wide, anchored below the top edge of the conversation content; falls back to a centered viewport position when the content area cannot be measured.
- The first row has the magnifier, input, and `×` close button; the second row has `↑` `↓` navigation and status text.
- Searches the current session's text from the last 7 days by default; with no open session it falls back to all sessions.
- Search target and time window are switched via localStorage: `dsh-find-in-sessions:mode` (`text` / `tool`) and `dsh-find-in-sessions:range` (`1d` / `3d` / `7d` / `30d` / `all`). Tool mode lazily builds a tool index on first use and changes the placeholder to "Search tool output".
- Hits in the current session scroll and highlight in place; targets outside the loaded window, tool hits, or cross-session hits prefer the sidebar preview.

### Global command menu

- **Size and fonts**: about `720×500` by default, following DSH font variables `--dsh-content-font-size` / `--dsh-content-font-size-secondary` / `--dsh-content-font-delta`; drag the bottom-right corner to resize, persisted under `dsh-find-in-sessions:global-size:v2`.
- **Chats**: searches titles and bodies of all sessions; empty input shows recent sessions.
- **Actions**: with empty input lists quick actions (new chat / open folder), settings entries (General, Models, Account, Remote, Agent presets, Open config file, Plugin manager), and dynamic commands registered by DSH for the current page; typing filters by relevance. Clicking looks up the real DSH button or command entry in the page; if it cannot be found the menu reports it instead of faking the action.
- **Files**: searches the current workspace's file names / relative paths; empty input shows recent files (recently opened first, then by modification time); opening uses `sidebarRight.openResource` in DSH's file preview.
- **Text**: searches current-workspace file contents, defaulting to all text types (`*`), supporting filters such as `*.ts`, `*.tsx`, `*.js`, `*.vue`, `*.md`, `*.json`; empty input asks for a query, and opening a hit previews the file at its line number.
- **All**: empty input shows quick actions + recent chats + recent files; typing aggregates matching actions, chats, files, and text results.

### Index scope and updates

- The text index and tool index share one local SQLite database at `~/.dsh/cache/dsh-find-in-sessions/index.db`, currently `INDEX_VERSION = 2`. A version change discards and rebuilds the old database automatically.
- Text comes from `user/message` / `assistant/message` `text` blocks with runtime injections such as `<system-reminder>` removed; tool output comes from `tool/result` `text` blocks in a separate `kind = 'tool'` partition.
- Chinese is split into two-character bigrams, ASCII is lowercased as whole words, FTS5 filters candidates and the original text verifies matches where needed; long messages are chunked at 4000 characters.
- The text index is warmed in the background after startup; it then subscribes to `session/event`, `session/created`, and `session/disposed`, debouncing 2 seconds and syncing only changed sessions instead of reconciling everything on the search path.
- Workspace file/text endpoints only accept workspaces appearing in DSH session headers; directories such as `node_modules`, `.git`, `dist`, `build`, `out`, `coverage`, binary files, and text files larger than 512 KB are skipped; file lists are cached per workspace for 15 seconds.

### Files and endpoints

The Host half registers one route `/session-search` (`webServer.register`, `auth: 'required'`), distinguished by `op`:

| `op` | Purpose |
| --- | --- |
| `query` | Full-text hits; with `scope=all` also returns thread-level `threads`, `totalThreads`, `nextCursor` |
| `context` | Context around a hit (several messages before/after) |
| `occurrences` | Hit list for one session |
| `recent` | Recent sessions |
| `files` | File paths mentioned in a session body (legacy endpoint kept) |
| `workspaces` | Known workspace list |
| `workspace-files` | Workspace file name/path search; empty query returns recent files |
| `workspace-text` | Workspace file content search with `type` filter |

### Failure and recovery

- When no real DSH button exists, the action returns a message instead of pretending it succeeded.
- Without `dsh-better-sidebar`, session/tool hit sidebar preview is unavailable: session hits fall back to switching to the session and locating, while file/text hits still use the native DSH right sidebar.
- An invalid `cwd` (not in the session-header workspace set) returns `403`, so the plugin cannot become an arbitrary file reader.
- The first scan of a large workspace may take a few hundred milliseconds; results are cached for 15 seconds. Scans stop after 20,000 files or 12 directory levels and do not follow symlinks.
- Session events are debounced for 2 seconds, so the newest message may enter the index slightly later; search again after a moment.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation details — click to expand</summary>

### Design concept

- **Two searches, one route.** Current-session find and the global command menu share `/session-search`, split by `op` and `scope`; the only authentication boundary is the Host's `webServer.register`.
- **Different trade-offs for local and global results.** Current-session hits sit on the same screen as the view, so `↑↓` jumps as you select and `Enter` advances; global/tool hits only open a sidebar or switch sessions on `Enter`, avoiding a page rebuild for cross-session hits.
- **Files and text are read live from the workspace.** Session bodies use SQLite FTS5; workspace files are not persistently indexed, and directory scans cache the file list while text search reads candidate files in batches.
- **File opening uses native DSH capabilities.** It calls `sidebarRight.openResource` with a `dsh-resource://file/session/<sessionId>/<encoded path>` resource address; text hits pass `{ params: { line } }`. No third-party sidebar plugin is required.

### Source map

| File | Role |
| --- | --- |
| [`lib/index.js`](lib/index.js) | Host half: `/session-search` route, event subscription and incremental sync, query/context responses, workspace endpoints |
| [`lib/store.js`](lib/store.js) | SQLite FTS5 index layer: bigram tokenization, chunking, search, session threads and context queries |
| [`lib/workspace.js`](lib/workspace.js) | Workspace file scan cache, file name/path scoring, text content search, workspace summary |
| [`lib/client.js`](lib/client.js) | Browser half: `Ctrl/Cmd+F` find bar, `Cmd/Ctrl+Shift+F` command menu, jump highlight, better-sidebar preview tab |
| [`cordis.patch.yml`](cordis.patch.yml) | Loader patch that mounts the package in a DSH profile |
| [`locale/zh.json`](locale/zh.json), [`locale/en.json`](locale/en.json) | Plugin list title and description |
| [`package.json`](package.json) | Package name, version, exports, DSH compatibility range, and distribution file list |

### Search flow

1. About 2.5 seconds after Host startup, the `text` index warms in the background: it reads `sessionPersistence.list()` snapshots, skips sessions whose `sizeBytes` did not change, and syncs only what changed.
2. Incoming session events mark dirty session ids; after 2 seconds `syncDirty` calls `stat` for each id and incrementally or fully re-reads and writes the database.
3. Current-session find hits come from `op=query&scope=session`; command-menu Chat hits come from `threads` returned by `op=query&scope=all`; file/text hits come from `op=workspace-files` and `op=workspace-text`.
4. File and text results open the DSH right-sidebar preview via `sidebarRight.openResource`; session hits prefer the `dsh-better-sidebar` hit-preview tab and fall back to switching to the session and locating in place when it is absent.

### Rename compatibility

The package and module name is `dsh-command-menu-search`, while the local cache directory `~/.dsh/cache/dsh-find-in-sessions/`, browser localStorage keys `dsh-find-in-sessions:*`, and style ids keep the old name so upgrades do not lose indexes, sizes, workspace choices, or other user state.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Feature preview](docs/DETAIL.md) — the single-image document shown on the plugin details page.
- [Changelog](CHANGELOG.md) — what changed in each release.
- [DeepSeek Harness plugin market documentation](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/guide/plugin-market.md) — how bundles are discovered and mounted.
- [DSH plugin manager documentation](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/boot/plugin-manager/README.md) — install, update, and removal rules.

-----

<a id="model-experience"></a>
## Model Experience

### What the model sees

Nothing. The plugin registers no model tools, injects no instructions or context into sessions, and writes no host row read by the model. Indexing, file scanning, and the command menu only serve the browser half and Host routes.

### Token effect

Zero. The package declares no tools and its requests never enter a Session.

### KV Cache effect

None. It appends nothing to requests, so the reusable request prefix is identical before and after enabling.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Matching is literal substring matching, not semantic search.** Searching `local search` will not match `local full-text search`; space-separated words must all appear in the same chunk, not necessarily adjacent.
- **Single-character Chinese queries are slower.** One Han character cannot form a bigram, so the query scans the whole table; typing one more character is much faster.
- **The local find bar defaults to the last 7 days.** Earlier content requires changing `dsh-find-in-sessions:range` to `30d` or `all`.
- **Tool output is not indexed by default.** The first switch to tool mode reads all sessions (roughly two minutes) and then updates incrementally.
- **File/text search has boundaries.** It only scans known workspaces, skips dependency/build directories, binary files, and text larger than 512 KB; scans stop after 20,000 files or 12 directory levels and do not follow symlinks.
- **Recent file usage is local to the browser.** Recently opened file paths live in localStorage; switching browsers or clearing storage leaves recent files sorted by modification time.
- **Action entries depend on DSH's current DOM text.** If DSH settings pages or button copy change substantially, the matching action reports "not found" instead of faking execution.
- **The global entry is not Codex's `Cmd/Ctrl+K`.** DSH already owns that shortcut, so this plugin uses `Cmd/Ctrl+Shift+F` and does not bind DSH's `Cmd/Ctrl+P` either.
- **Renaming keeps old internal keys.** Cache directories, localStorage keys, and style ids still start with `dsh-find-in-sessions` so existing users upgrade without losing state; fresh installs are unaffected.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Maintainer context — click to expand</summary>

No build step and no third-party runtime dependencies; `lib/*.js` is distributed directly:

```sh
node --check lib/index.js
node --check lib/client.js
node --check lib/store.js
node --check lib/workspace.js
npm run verify      # syntax check + verify-package.mjs + npm pack --dry-run
```

Host route changes need a full DSH restart; browser-half changes only need a page refresh. The two halves communicate over `/session-search`; when changing the `op` whitelist, update the client requests and the README endpoint table together. Index and tokenization trade-offs are documented in the comments of `lib/store.js`; workspace scanning and cache policy are in `lib/workspace.js`.

</details>

## License

MIT. See [LICENSE](LICENSE). Upstream repository: [ChengGuanjin666/dsh-find-in-sessions](https://github.com/ChengGuanjin666/dsh-find-in-sessions), copyright ChengGuanjin666.
