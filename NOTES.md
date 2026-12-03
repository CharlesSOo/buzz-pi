# Notes: Buzz Claude Bridge for Pi

npm package `pi-buzz-claude-bridge`, repo `CharlesSOo/buzz-pi`.

Citations are to [block/buzz-app](https://github.com/block/buzz-app) at
`6e1a64dfb0896ff482a9942e1dc2456c2b6defd7`, where Buzz's Pi host lives
(`src/bundled/pi/`). The block/buzz monorepo has no Pi host.

## How Buzz discovers Pi durable packages

- Buzz's Pi host reads one settings file: `settings.json` in Pi's folder,
  `$PI_CODING_AGENT_DIR` or `~/.pi/agent`
  (`src/bundled/pi/host.mjs:751-757`, used at `host.mjs:3051-3055`).
  Project `.pi/settings.json` files are not read.
- `loadPackages` reads `packages` from it (`host.mjs:884-898`). Each entry is
  a string or an object with `source` (`host.mjs:907`), the same forms the
  `pi` CLI accepts.
- Any source starting with `npm:`, `git:`, `http(s):` or `ssh:` is refused
  with "Buzz loads only Pi packages in a local folder" (`host.mjs:910-911`).
  Buzz never looks under `~/.pi/agent/git/...` or Pi's npm folder.
- A local source is resolved against Pi's folder after `~` expansion
  (`host.mjs:912`). Buzz reads its `package.json` and imports each file in
  `pi.durable`, calling its default export for `{ extensions, providers }`
  (`host.mjs:1036-1054`). Everything else in the package is ignored.
- Packages load once, when the host starts (`host.mjs:3055-3058`), so a
  change needs a Buzz restart. Failures go to the host's log and into the
  "isn't one of Pi's built-in providers" error (`host.mjs:846-854`).
- Packages import `@earendil-works/*` from Buzz's own installed copies
  (`host.mjs:1056-1071`, pinned at 1.6.1 in `src/bundled/pi/deps/package.json`).
  Buzz's `README.md:148-149` states the same limit.

## Why pi-claude-bridge doesn't load in Buzz

It is installed as a `git:` package (refused, above) and has only a `pi`
extension entry, no `pi.durable`. Even as a local folder it would add nothing
to Buzz.

## Install path chosen

Since Buzz loads only local folders, `pi install npm:pi-buzz-claude-bridge`
alone is not enough. The package also ships a `pi` extension
(`extension.ts`, in `pi.extensions`) with one command, `/buzz-bridge setup`,
which:

1. Adds the installed package's absolute path (its own folder, from
   `import.meta.url`) to `packages` in `settings.json` (same folder rule as
   Buzz), as `{ "source": "<path>", "extensions": [] }`. For an npm install
   that is `<agent dir>/npm/node_modules/pi-buzz-claude-bridge`; for a git
   install, the checkout. Idempotent: an existing entry resolving to the same
   folder is left alone. The rest of the file is kept; it's written to a
   temporary file and renamed into place. An unreadable or invalid file is
   reported and not overwritten.
2. Runs `claude auth status` and warns unless `authMethod` is `claude.ai`.
3. Tells the user to restart Buzz.

The object form with `"extensions": []` makes `pi` load nothing from the
local entry (Pi's package filters), so `/buzz-bridge` is registered once, by
the `npm:` (or `git:`) entry, while Buzz reads `source` and loads
`pi.durable`. The extension registers no provider, so it never collides with
pi-claude-bridge's `claude-bridge` in the `pi` CLI.

`pi update` reinstalls into the same folder (Pi's managed npm path is
`<agent dir>/npm/node_modules/<name>`; git updates the checkout in place), so
the local entry keeps working.

The `@earendil-works/*` imports are `peerDependencies` with `"*"`, as Pi's
package docs require. Pi installs packages with `--legacy-peer-deps`, so
`pi install` adds no dependencies (verified: "added 1 package"). Marking them
optional in `peerDependenciesMeta` would change nothing for `pi install`, so
they are not.

## Vendoring

`vendor/pi-claude-code/` is
[earendil-works/pi-claude-code](https://github.com/earendil-works/pi-claude-code)
at `d5b5e04`, MIT (`vendor/pi-claude-code/LICENSE`). Two changes:

- `index.ts` is removed. It registers the provider as a `pi` extension;
  `durable.ts` registers it for Pi durable instead, as `claude-bridge` with a
  fixed model list.
- TypeScript parameter properties (`constructor(private x: T)`) in
  `claude-cli.ts`, `stream.ts` and `turn-relay.ts` are written out by hand,
  marked `// buzz-pi: parameter properties expanded`. Buzz runs packages on
  Node's type stripping, which removes types but does not transform syntax,
  and parameter properties need a transform.

`durable.ts` reuses pi-claude-code's `streamClaudeCode` as is (stream-json
protocol, inert MCP tool inventory, turn relay returning tool calls to Pi).

## Why `pi.extensions` must be present

Without a `pi.extensions` list, `pi` falls back to loading the package folder
itself as an extension and fails to start. The original pi-bridge-buzz used
an empty list for this; this package lists `./extension.ts`.

## Spike checks

`spike/run.mjs` loads this package with Buzz's own host `loadPackages`
against Buzz's installed deps, then runs real Pi durable turns. It finds the
deps folder the way Buzz's `launch.mjs:82-95` does, or takes `BUZZ_PI_DEPS`.

Run on Linux (no Buzz app) on 2026-12-03, with a deps folder built from
buzz-app `6e1a64d` (`npm ci` of `src/bundled/pi/deps`, plus `host.mjs`
copied in as `host-*.mjs`), Node 24.22.3, Claude Code 2.1.334 logged in
with a Max plan:

- `load`: no package errors; provider `claude-bridge | Claude bridge`;
  models `claude-opus-5-5, claude-sonnet-5-5, claude-haiku-5-5`; `checkAuth`
  `{"type":"oauth","source":"Claude Code max"}`.
- `text` (Haiku): status `done` in 1.6 s; answer "Canberra".
- `tool` (Haiku): one `word_count` call, result `1005 words` (deliberately
  +1000); the final answer reports 1005. Status `done`, exit 0.
- `loadPackages` with
  `["git:github.com/CharlesSOo/buzz-pi", { "source": "<checkout>", "extensions": [] }]`:
  provider `claude-bridge` loads from the object entry; the `git:` entry
  reports "Buzz loads only Pi packages in a local folder", as expected.

## Install flow check

With pi 1.7.0 and a clean `PI_CODING_AGENT_DIR`, on 2026-12-03, from the
`npm pack` tarball of 0.1.0
(`pi install npm:pi-buzz-claude-bridge@file:<tarball>`):

- `pi install` put the package at
  `<agent dir>/npm/node_modules/pi-buzz-claude-bridge` and added the `npm:`
  entry; npm added 1 package (no peers).
- `/buzz-bridge setup` (run through `pi --mode rpc`) added
  `{ "source": "<agent dir>/npm/node_modules/pi-buzz-claude-bridge", "extensions": [] }`
  and reported the claude.ai login; later runs reported "Already in" and left
  `settings.json` byte-identical.
- With pi-claude-bridge also installed (`git:...@main`), `pi` starts with no
  stderr output, registers a single `/buzz-bridge` command (`get_commands`,
  before and after setup and in a fresh process), `pi list` shows the local
  entry as "(filtered)", and `pi --list-models claude-bridge` lists
  pi-claude-bridge's models, not this package's three.
- Buzz's `loadPackages` (buzz-app `6e1a64d`) on that `settings.json` loads
  `claude-bridge` from the local entry; the `npm:` and `git:` entries report
  the local-folder error. `spike/run.mjs load|text|tool` run from the
  installed folder gave the same results as the spike checks above.

## Open / untested

- The end-to-end test in the Buzz desktop app on macOS (new Pi agent,
  Provider "Claude bridge" and "From Pi settings").
- Interrupts, many concurrent agents, long threads and compaction.
- Protected Pi agents: Buzz refuses to start them while any user package
  loads (`host.mjs:1303-1307`). Not specific to this package.
- The model list is static; new Claude models need a release.
- Windows: the spike's deps path follows Buzz's, but nothing was run there.
