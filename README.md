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
pi install npm:pi-buzz-claude-bridge
```

Then, in `pi`:

```
/buzz-bridge setup
```

This adds the installed package to `packages` in `~/.pi/agent/settings.json`
as a local folder, which is what Buzz loads, and checks your `claude` login.
It's safe to run again. Then quit Buzz and open it again.

To install from git instead: `pi install git:github.com/CharlesSOo/buzz-pi`,
then `/buzz-bridge setup` as above. Use one or the other, not both.

If you used the older `pi-bridge-buzz` package or a `/buzz-pi setup` entry
from a git install, remove its entry from `packages`: each adds
`claude-bridge`.

## Use it in Buzz

**New agent** → **Create a new agent** → Harness **Pi** → Provider
**Claude bridge**, then choose a model (Opus, Sonnet or Haiku). Or pick
**From Pi settings** if your Pi `defaultProvider` is `claude-bridge`.

## Update

```sh
pi update npm:pi-buzz-claude-bridge
```

Then restart Buzz. Buzz loads packages only when it starts. The update stays
in the same folder, so the local entry keeps working.

To uninstall, remove the
`{ "source": ".../pi-buzz-claude-bridge", "extensions": [] }` entry from
`packages` in `~/.pi/agent/settings.json`, then
`pi remove npm:pi-buzz-claude-bridge`.

## Known limits

- Experimental. Text turns and tool round trips are verified against Buzz's
  Pi host; interrupts, many concurrent agents and long threads are untested.
- Turns count against your Claude subscription's usage limits.
- The model list is fixed (Opus 5.5, Sonnet 5.5, Haiku 5.5).
- Buzz logs "Buzz loads only Pi packages in a local folder" for the
  `npm:` (or `git:`) entry `pi install` adds. That's expected: Buzz uses the
  local entry `/buzz-bridge setup` adds.
- Protected Pi agents refuse to start while any user package is loaded.

## License

MIT. `vendor/pi-claude-code/` is
[earendil-works/pi-claude-code](https://github.com/earendil-works/pi-claude-code)
at `d5b5e04`, MIT, with its own [LICENSE](vendor/pi-claude-code/LICENSE).
