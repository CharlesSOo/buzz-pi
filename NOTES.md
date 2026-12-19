# Notes: Buzz Claude Bridge for Pi

Repo `CharlesSOo/buzz-pi`, installed from git only. `package.json` keeps
`"private": true` so it can't be published to npm by accident.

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

Since Buzz loads only local folders, `pi install git:...` alone is not
enough. The package also ships a `pi` extension (`extension.ts`, in
`pi.extensions`) with one command, `/buzz-bridge setup`, which:

1. Adds the installed checkout's absolute path (its own folder, from
   `import.meta.url`) to `packages` in `settings.json` (same folder rule as
   Buzz), as `{ "source": "<path>", "extensions": [] }`. Idempotent: an
   existing entry resolving to the same folder is left alone. The rest of the
   file is kept; it's written to a temporary file and renamed into place. An
   unreadable or invalid file is reported and not overwritten.
2. Runs `claude auth status` and warns unless `authMethod` is `claude.ai`.
3. Tells the user to restart Buzz.

The object form with `"extensions": []` makes `pi` load nothing from the
local entry (Pi's package filters), so `/buzz-bridge` is registered once, by
the `git:` entry, while Buzz reads `source` and loads `pi.durable`. The
extension registers no provider, so it never collides with
pi-claude-bridge's `claude-bridge` in the `pi` CLI.

`pi update git:github.com/CharlesSOo/buzz-pi` updates the same checkout in
place, so the local entry keeps working.

The `@earendil-works/*` imports are `peerDependencies` with `"*"`, as Pi's
package docs require. Pi installs package dependencies with
`--legacy-peer-deps`, so the peers are never installed.

## Vendoring

`vendor/pi-claude-code/` is
[earendil-works/pi-claude-code](https://github.com/earendil-works/pi-claude-code)
at `d5b5e04`, MIT (`vendor/pi-claude-code/LICENSE`). Three changes:

- `index.ts` is removed. It registers the provider as a `pi` extension;
  `durable.ts` registers it for Pi durable instead, as `claude-bridge` with a
  fixed model list.
- TypeScript parameter properties (`constructor(private x: T)`) in
  `claude-cli.ts`, `stream.ts` and `turn-relay.ts` are written out by hand,
  marked `// buzz-pi: parameter properties expanded`. Buzz runs packages on
  Node's type stripping, which removes types but does not transform syntax,
  and parameter properties need a transform.
- Network outages are waited out (`claude-cli.ts`, marked `// buzz-pi:`).
  When the relay can't reach Anthropic at all (DNS or connection failure,
  error codes in `NETWORK_DOWN_CODES`), `runClaudeRequest` runs the request
  again on a fresh process, backing off 1 s, 2 s, 4 s … up to 30 s, with no
  attempt limit, until it gets through or the turn is aborted. Nothing reached
  Pi or Anthropic, so the retry is safe. Buzz's Pi host gives Pi durable's
  default retry policy (3 retries, 2/4/8 s) and ignores `retry` in
  `settings.json` (`host.mjs`: `SETTINGS = { steeringMode: "all" }`), so
  without this a ~15 s outage failed the turn with "Couldn't finish". Errors
  Anthropic returns still go to Pi's own retry policy unchanged.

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

With pi 1.7.0 and a clean `PI_CODING_AGENT_DIR`, on 2026-12-03, at
`b6dde1d` (the commit `v0.1.0` adds only these notes to):

- `pi install git:github.com/CharlesSOo/buzz-pi` cloned to
  `<agent dir>/git/github.com/CharlesSOo/buzz-pi` and added the `git:`
  entry; its `npm install` added nothing and the checkout stayed clean.
- `/buzz-bridge setup` (run through `pi --mode rpc`) added
  `{ "source": "<agent dir>/git/github.com/CharlesSOo/buzz-pi", "extensions": [] }`
  and reported the claude.ai login; later runs, including in a fresh
  process, reported "Already in" and left `settings.json` byte-identical.
- With pi-claude-bridge also installed (`git:...@main`), `pi` starts with no
  stderr output, registers a single `/buzz-bridge` command (`get_commands`,
  before and after setup), `pi list` shows the local entry as "(filtered)",
  and `pi --list-models claude-bridge` lists pi-claude-bridge's models, not
  this package's three.
- Buzz's `loadPackages` (buzz-app `6e1a64d`) on that `settings.json` loads
  `claude-bridge` from the local entry; both `git:` entries report the
  local-folder error.
- `spike/run.mjs` run from the installed checkout: `load` no package errors,
  three models, `checkAuth` oauth Max; `text` "Canberra", `done` in 1.5 s;
  `tool` one `word_count` call returning `1005 words`, final answer reports
  1005, `done` in 5.5 s. All exit 0.

## Pi in Rex (`rex-pi`)

- Files: `rex-pi-provider.ts` (the provider and the `buzz-rex`
  `beforeProviderRequest` hook, both returned by `durable.ts`) and
  `rex-pi.ts` (a `pi` extension, loaded only by the Rex pi with `pi -e`;
  it isn't in `pi.extensions`, so the `pi` CLI never loads it).
- The provider API doesn't carry the conversation's cwd or agent name; the
  hook reads them from the conversation's `AgentDoc` (cwd, and the name in
  "You are <name> (pubkey" of the instructions) and passes them as the
  payload. It returns nothing for other providers, so `claude-bridge` is
  untouched.
- The Rex pi is started with `rex new <label> -c <cwd> --env
  PI_REX_SOCKET=<sock> --keep-open -- pi -e <dir of rex-pi-provider.ts>/rex-pi.ts
  --session-id <id>`. The extension path comes from `import.meta.url`, so it
  follows wherever the package is installed. The pi session id is derived
  from Pi's provider session id, so a replaced Rex session resumes it.
- Buzz publishes only what `buzz_send` posts, so the answer is returned as a
  `buzz_send` tool call with `final: true`; the next request (with its tool
  result) ends the turn with a short text.
- `buzz_send` requires `audience`. A reply of up to 80 words goes as
  `everyone`; a longer one as `details`, whose first paragraph (the brief)
  Buzz caps at 50 words, so a brief of at most 45 words is put on top when
  the reply's own first paragraph is longer. The thread to answer comes from
  the turn text (`pass \`reply: "<id>"\` to \`send\``) and is passed as
  `reply`; the last `<buzz-event>` id is passed as `request`. A channel that
  wants top-level posts names no reply id, so none is passed.
- When Buzz refuses the reply as "too long for everyone" or for a brief over
  50 words, it is resent once as `details` (shorter brief); any other refusal,
  or a second one, fails the turn so the dropped reply is visible.
- Check, 2026-12-19, same host and deps: `node spike/rex-pi-send.mjs` passes;
  `node spike/rex-pi.mjs` with a stand-in `buzz_send` on Buzz's arguments
  (refusing `everyone` over 40 words) posted "pong" with `reply` and
  `request` from the turn, and a 60-word reply was refused as `everyone` and
  resent as `details`. Rex session cleaned up, `errors.log` empty.
- A repeated turn (a retry or a host restart) reuses the same prompt id, and
  `rex-pi.ts` answers it once.
- Overrides for tests: `PI_BUZZ_REX_DIR` (state), `PI_BUZZ_REX_BIN` (rex),
  `PI_BUZZ_REX_PI` (pi).
- Check, 2026-12-17, `node spike/rex-pi.mjs` against Buzz's host
  (`host-7b737d6782faa7c4.mjs`, deps `bce30b4b82417ace`), Rex pi on
  `claude-bridge/claude-haiku-5-5`: `loadPackages` gives providers
  `claude-bridge` and `rex-pi`, extension `buzz-rex`, no errors; the first
  turn posted `{"text":"pong","final":true}` (4.5 s); the follow-up reused
  the Rex session and posted "pong again" (1.4 s); after the Rex session was
  killed, the next turn opened a new one that resumed the context ("pong
  again", 4.2 s). Rex session cleaned up, `errors.log` empty.
  `spike/run.mjs load` and `text` still pass for `claude-bridge`, and `pi`
  with this package in `packages` lists no `rex-pi` models and still has
  `/buzz-bridge`.

## Open / untested

- The end-to-end test in the Buzz desktop app on macOS (new Pi agent,
  Provider "Claude bridge" and "From Pi settings").
- Interrupts, many concurrent agents, long threads and compaction.
- Protected Pi agents: Buzz refuses to start them while any user package
  loads (`host.mjs:1303-1307`). Not specific to this package.
- The model list is static; new Claude models need a release.
- Windows: the spike's deps path follows Buzz's, but nothing was run there.
- `rex-pi` in the Buzz desktop app, with several threads at once, and
  interrupts while the Rex pi is working.
