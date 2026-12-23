# Buzz Claude Bridge for Pi

Run Claude in [Buzz](https://github.com/block/buzz-app) Pi agents on your
Claude Pro/Max subscription, through your logged-in `claude` CLI. No API key.

## Why

[pi-claude-bridge](https://github.com/elidickinson/pi-claude-bridge) lets the
`pi` CLI run Claude on a Claude subscription (provider `claude-bridge`). Buzz
runs Pi agents on Pi durable instead of the `pi` coding agent, and loads only
Pi packages that sit in a local folder and have a `pi.durable` entry. So
pi-claude-bridge never loads in Buzz, and a Buzz Pi agent fails with:

> claude-bridge isn't one of Pi's built-in providers, and no Pi package Buzz loaded adds it.

Buzz Claude Bridge adds a `claude-bridge` provider that Buzz can load. Same
provider id, so a Pi setup with `"defaultProvider": "claude-bridge"` works
in Buzz unchanged. The `pi` CLI keeps using pi-claude-bridge; this package
registers no provider there.

Details, source citations and test results: [NOTES.md](NOTES.md).

## Prerequisites

- The Buzz desktop app.
- Node 22.19 or later (Buzz's Pi host needs it).
- The `pi` CLI.
- The `claude` CLI, logged in with a Claude Pro or Max plan:
  `claude auth status` shows `"authMethod": "claude.ai"`.

## Install

```sh
pi install git:github.com/CharlesSOo/buzz-pi
```

Then, in `pi`:

```
/buzz-bridge setup
```

This adds the installed checkout to `packages` in `~/.pi/agent/settings.json`
as a local folder, which is what Buzz loads, and checks your `claude` login.
If your Pi settings name no default model, it sets Claude Opus 5.6 on
`claude-bridge`; a default you chose is kept.
It's safe to run again. Then quit Buzz and open it again.

If you used the older `pi-bridge-buzz` package, remove its entry from
`packages`: both add `claude-bridge`.

## Use it in Buzz

**New agent** → **Create a new agent** → Harness **Pi** → Provider
**Claude bridge**, then choose a model (Opus, Sonnet or Haiku). Or pick
**From Pi settings** if your Pi `defaultProvider` is `claude-bridge`.

## Pi in Rex

The package also adds a second provider, **pi in Rex** (`rex-pi`), model
**pi**. A Buzz Pi agent on it does its work in a real, interactive `pi`
running in a Rex session, one per Buzz thread. You can
watch it and type into it like any `pi`.

How a turn goes:

1. A Buzz message reaches the agent. The provider finds the thread's Rex pi,
   or starts one: `rex new '<Agent>: <thread title>' -c <agent cwd> -- pi -e <package>/rex-pi.ts --session-id <id>`.
2. The Buzz turn goes to that pi as a user message, over a unix socket that
   `rex-pi.ts` opens.
3. When that pi's run settles, its last answer is posted in the thread as the
   agent's reply (a final `buzz_send`). If the pi answers `NO_REPLY` (or
   nothing), nothing is posted.

Follow-ups in the same thread go to the same Rex pi. If you close its Rex
session, the next message opens a new one that resumes the same pi session,
so the context is kept.

Requirements: Rex installed and running, and `pi` and `rex` on Buzz's
`PATH`. The Rex pi uses your normal `pi` defaults (provider, model,
extensions). If Rex isn't running, the turn fails with the error.

To use it: edit the agent → Harness **Pi** → Provider **pi in Rex**, model
**pi**. Setup is the same `/buzz-bridge setup` as above; the `claude` login
isn't needed for it.

Limits:

- The Rex pi has its own tools (bash, read, edit, …), not Buzz's: it can't
  post progress, read other channels or attach files. Only its final answer
  is posted.
- What you type into the Rex pi yourself is posted only if it shapes the
  final answer of a run a Buzz message started.
- Buzz shows the turn as one long model call while the Rex pi works.
- State is kept in `~/.local/state/pi-buzz-rex/` (`sessions.json`,
  `errors.log`).

## Update

```sh
pi update git:github.com/CharlesSOo/buzz-pi
```

Then restart Buzz. Buzz loads packages only when it starts. The update stays
in the same checkout, so the local entry keeps working.

To uninstall, remove the `{ "source": ".../buzz-pi", "extensions": [] }`
entry from `packages` in `~/.pi/agent/settings.json`, then
`pi remove git:github.com/CharlesSOo/buzz-pi`.

## Known limits

- Experimental. Claude bridge text turns and tool round trips are verified against Buzz's
  Pi host; interrupts, many concurrent agents and long threads are untested.
- Turns count against your Claude subscription's usage limits.
- The model list is fixed (Opus 5.6, Opus 5.5, Sonnet 5.5, Haiku 5.5).
- Buzz logs "Buzz loads only Pi packages in a local folder" for the
  `git:` entry `pi install` adds. That's expected: Buzz uses the
  local entry `/buzz-bridge setup` adds.
- Protected Pi agents refuse to start while any user package is loaded.

## License

MIT. `vendor/pi-claude-code/` is
[earendil-works/pi-claude-code](https://github.com/earendil-works/pi-claude-code)
at `d5b5e04`, MIT, with its own [LICENSE](vendor/pi-claude-code/LICENSE).
