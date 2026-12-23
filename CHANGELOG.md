# Changelog

## [Unreleased]

- `claude-bridge`: add Opus 5.6. Agents set to it, or using Pi settings with
  `"defaultModel": "claude-opus-5-6"`, failed with "Pi has no model
  claude-opus-5-6 from claude-bridge".
- `/buzz-bridge setup` makes Opus 5.6 on `claude-bridge` the default when Pi's
  settings name no default model. A default you chose is kept.
- `rex-pi`: replies reach the thread again. `buzz_send` is called with the
  `audience` Buzz now requires (`everyone` up to 80 words, else `details`
  with a brief of at most 45 words), with `reply` set to the thread Buzz
  names in the turn and `request` to the message that started it. A reply
  Buzz refuses for its length is resent once as `details`; any other refusal
  fails the turn. Checks: `spike/rex-pi-send.mjs`, `spike/rex-pi.mjs`.

## [0.2.0] - 2026-12-17

- `rex-pi` provider ("pi in Rex", model `pi`): each Buzz thread is handed
  to its own interactive `pi` in a Rex session (`rex-pi.ts`, loaded with
  `pi -e` from the installed package); the pi's final answer is posted as
  the agent's reply. Check: `spike/rex-pi.mjs`.
- Wait out network outages: when Anthropic can't be reached (DNS or
  connection failure), the bridge keeps retrying with backoff (up to 30 s
  apart, no attempt limit) until it gets through or the turn is stopped,
  instead of failing the turn after Pi's 3 retries.

## [0.1.0] - 2026-12-03

First release, as Buzz Claude Bridge for Pi. Installed from git:
`pi install git:github.com/CharlesSOo/buzz-pi`.

- `claude-bridge` provider for Buzz Pi agents (Pi durable), running Claude
  through the logged-in `claude` CLI on a Claude Pro/Max subscription.
  Models: Opus 5.5, Sonnet 5.5, Haiku 5.5.
- `/buzz-bridge setup` in `pi`: adds the installed package to `packages` in
  `~/.pi/agent/settings.json` as a local folder, which is what Buzz loads, and
  checks the `claude` login.
