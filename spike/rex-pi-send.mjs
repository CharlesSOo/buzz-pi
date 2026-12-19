// Checks how `rex-pi` builds its `buzz_send` call, without Rex or a pi:
// audience by length, the brief Buzz requires on `details`, `reply` and
// `request` read from the Buzz turn text, and the one resend after a refusal.
//
//   node spike/rex-pi-send.mjs
//
// BUZZ_PI_DEPS overrides the deps folder, as in spike/run.mjs.
import assert from "node:assert/strict";
import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

const buzzPi =
  process.platform === "darwin"
    ? join(homedir(), "Library", "Application Support", "Buzz", "pi")
    : join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "buzz", "pi");
const newest = (root) =>
  readdirSync(root)
    .filter((name) => !name.startsWith("."))
    .map((name) => join(root, name))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
const deps = process.env.BUZZ_PI_DEPS ?? newest(join(buzzPi, "deps"));
const hostURL = pathToFileURL(join(deps, readdirSync(deps).find((f) => /^host-.*\.mjs$/.test(f)))).href;
registerHooks({
  resolve: (spec, context, next) =>
    spec.startsWith("@earendil-works/") ? next(spec, { ...context, parentURL: hostURL }) : next(spec, context),
});
const { sendArgs, resendArgs, asDetails } = await import("../rex-pi-provider.ts");

const words = (text) => text.trim().split(/\s+/).length;
const firstParagraph = (text) => text.split(/\n\s*\n/)[0];
const thread = "a".repeat(64);
const event = "b".repeat(64);
const turn =
  `<context>\nIMPORTANT: For ordinary replies in this turn, pass \`reply: "${thread}"\` to \`send\` so the conversation stays threaded.\n</context>\n` +
  `<buzz-event>\n{"id":"${event}","pubkey":"c","content":"hi"}\n</buzz-event>`;
const long = Array.from({ length: 30 }, (_, i) => `Sentence number ${i} says a little more.`).join(" ");

// A short reply: everyone, threaded, with the triggering message.
assert.deepEqual(sendArgs("pong", turn), { text: "pong", audience: "everyone", reply: thread, request: event, final: true });
// A channel that wants top-level posts names no reply id: none is passed.
assert.equal(sendArgs("pong", "Post at the channel top level: omit `reply`.").reply, undefined);
// A long reply: details, with a brief of at most 45 words leading.
const details = sendArgs(long, turn);
assert.equal(details.audience, "details");
assert.ok(words(firstParagraph(details.text)) <= 45, "brief too long");
assert.ok(details.text.endsWith(long), "full reply kept");
// A reply whose first paragraph is already short keeps its shape.
assert.equal(asDetails(`Short summary.\n\n${long}`), `Short summary.\n\n${long}`);
// One run-on sentence still gets a capped brief.
assert.ok(words(firstParagraph(asDetails("word ".repeat(200)))) <= 45);
// Resends: too long for everyone -> details; brief too long -> shorter brief; anything else -> none.
const resent = resendArgs({ text: long, audience: "everyone", reply: thread, final: true }, "This is 129 words, too long for everyone: ...");
assert.equal(resent.audience, "details");
assert.equal(resent.reply, thread);
assert.ok(words(firstParagraph(resent.text)) <= 45);
const shorter = resendArgs({ text: `${"w ".repeat(48)}\n\nrest`, audience: "details" }, "The brief, the first paragraph, is 52 words: keep it to 50");
assert.ok(words(firstParagraph(shorter.text)) <= 30);
assert.equal(resendArgs({ text: "x", audience: "everyone" }, "No message abc."), undefined);
console.log("rex-pi send: all checks passed");
