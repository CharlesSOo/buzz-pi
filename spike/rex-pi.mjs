// Spike harness for `rex-pi`: loads this package the way Buzz does (the
// installed Buzz host's own `loadPackages`, against Buzz's installed deps),
// then drives a Pi durable conversation on the `rex-pi` provider with a
// stand-in `buzz_send` tool. Checks: a Rex session with an interactive pi
// appears, the pi's answer comes back as a final `buzz_send`, a follow-up
// reuses the same Rex pi with its context, and closing the Rex session makes
// the next turn open a new one resuming the same pi session. Needs Rex
// running. The Rex pi runs a cheap model (a PI_BUZZ_REX_PI wrapper); its Rex
// session and the scratch state are removed at the end.
//
//   node spike/rex-pi.mjs
//
// BUZZ_PI_DEPS overrides the deps folder, as in spike/run.mjs.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

const buzzPi =
  process.platform === "darwin"
    ? join(homedir(), "Library", "Application Support", "Buzz", "pi")
    : process.platform === "win32"
      ? join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "Buzz", "pi")
      : join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "buzz", "pi");
const newest = (root) =>
  readdirSync(root)
    .filter((name) => !name.startsWith("."))
    .map((name) => join(root, name))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
const deps = process.env.BUZZ_PI_DEPS ?? newest(join(buzzPi, "deps"));
const hostFile = readdirSync(deps).find((f) => /^host-.*\.mjs$/.test(f));
const hostURL = pathToFileURL(join(deps, hostFile)).href;
// Resolve Pi's packages from Buzz's deps folder, as the host itself does.
registerHooks({
  resolve: (spec, context, next) =>
    spec.startsWith("@earendil-works/") && context.parentURL?.endsWith("/spike/rex-pi.mjs")
      ? next(spec, { ...context, parentURL: hostURL })
      : next(spec, context),
});
const imp = (spec) => import(spec);
const pkgDir = resolve(import.meta.dirname, "..");

// A throwaway Pi dir whose settings list only this package, and throwaway rex-pi state.
const scratch = mkdtempSync(join(tmpdir(), "buzz-pi-rex-spike-"));
process.env.PI_BUZZ_REX_DIR = join(scratch, "state");
const wrapper = join(scratch, "pi-haiku");
writeFileSync(wrapper, `#!/bin/sh\nexec pi --model claude-bridge/claude-haiku-5-5 "$@"\n`);
chmodSync(wrapper, 0o755);
process.env.PI_BUZZ_REX_PI = wrapper;
writeFileSync(join(scratch, "settings.json"), JSON.stringify({ packages: [pkgDir] }));

const { loadPackages } = await import(hostURL);
const { BACKGROUND_CONTEXT: context } = await imp("@earendil-works/chord/context");
const { createModels } = await imp("@earendil-works/pi-ai");
const { createRegistry, defineExtension, defineTool, Harness, MemoryStorage } = await imp("@earendil-works/pi-durable");
const { obj, str, bool, opt } = await imp("@earendil-works/pi-schema");

console.log(`deps: ${deps}\nhost: ${hostFile}`);
const loaded = await loadPackages(scratch);
console.log("loadPackages:", { extensions: loaded.extensions.map((e) => e.name), providers: loaded.providers.map((p) => p.id), errors: loaded.errors });
if (loaded.errors.length || !loaded.providers.length) process.exit(1);

const models = createModels();
for (const provider of loaded.providers) models.setProvider(provider);
const sent = [];
const registry = createRegistry();
registry.install(
  defineExtension({
    name: "fake-buzz",
    tools: [
      defineTool({
        name: "buzz_send",
        description: "Post to the Buzz thread",
        // Buzz's own buzz_send arguments; it requires audience.
        parameters: obj({ text: str(), audience: str(), reply: opt(str()), request: opt(str()), final: opt(bool()) }),
        async execute(args) {
          // Buzz refuses long everyone posts; this stand-in refuses them sooner (40 words) to force a resend.
          const n = args.text.trim().split(/\s+/).length;
          if (args.audience === "everyone" && n > 40)
            throw new Error(`This is ${n} words, too long for everyone: say it in a few sentences, or send it as details with a short brief.`);
          sent.push(args);
          return { output: [{ type: "text", text: "sent" }] };
        },
      }),
    ],
  }),
);
for (const extension of loaded.extensions) registry.install(extension);
const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
const conversation = await harness.createConversation({ ownership: { kind: "ownerless" } }, context);
await conversation.configure(
  {
    model: { provider: "rex-pi", modelId: "pi" },
    instructions: "<identity>\nYou are Rex Test Agent (pubkey 0123456789abcdef0123).\n</identity>",
    cwd: "/tmp",
  },
  context,
);

const state = join(process.env.PI_BUZZ_REX_DIR, "sessions.json");
const rexPi = () => Object.values(JSON.parse(readFileSync(state, "utf8")))[0];
const rexIds = () => execFileSync("rex", ["ls", "-q", "--short=false"], { encoding: "utf8" }).split(/\s+/);
async function turn(text) {
  const started = Date.now();
  const submission = await conversation.submit({ type: "input", content: text }, context);
  const record = await submission.wait(context);
  console.log(`turn "${text.slice(0, 60)}": ${record.status} in ${Date.now() - started} ms; buzz_send:`, JSON.stringify(sent.at(-1)));
}

try {
  const thread = "a".repeat(64);
  const event = "b".repeat(64);
  await turn(
    `<context>\nChannel: #rex-test\nIMPORTANT: For ordinary replies in this turn, pass \`reply: "${thread}"\` to \`send\` so the conversation stays threaded.\n</context>\n` +
      `<buzz-event>\n{"id":"${event}","content":"pong please"}\n</buzz-event>\nReply with exactly the word: pong`,
  );
  console.log("threaded:", sent.at(-1)?.reply === thread && sent.at(-1)?.request === event, "audience:", sent.at(-1)?.audience);
  const first = rexPi();
  console.log("Rex session:", first.rexSession, first.label, "exists:", rexIds().includes(first.rexSession));
  await turn("What single word did you reply last time? Reply with that word, then 'again'.");
  console.log("same Rex session:", rexPi().rexSession === first.rexSession);
  const before = sent.length;
  await turn("Write exactly 60 words about the sea in one paragraph, as a reply to this message.");
  console.log("long reply resent as details:", sent.length === before + 1 && sent.at(-1)?.audience === "details");
  console.log("--- Rex pi screen ---\n" + execFileSync("rex", ["capture", "-s", first.rexSession, "--trim"], { encoding: "utf8" }).split("\n").slice(-25).join("\n"));
  // Charles closes the tab: the next turn opens a new Rex session resuming the same pi session.
  execFileSync("rex", ["kill", first.rexSession]);
  await turn("Quote your previous reply exactly, nothing else.");
  console.log("recreated:", rexPi().rexSession !== first.rexSession, "exists:", rexIds().includes(rexPi().rexSession));
} finally {
  try {
    const id = rexPi().rexSession;
    if (id && rexIds().includes(id)) execFileSync("rex", ["kill", id]);
    console.log("cleaned up:", !rexIds().includes(id));
  } catch (error) {
    console.log("cleanup:", error.message);
  }
  try {
    console.log("errors.log:\n" + readFileSync(join(process.env.PI_BUZZ_REX_DIR, "errors.log"), "utf8"));
  } catch {
    console.log("errors.log: none");
  }
  rmSync(scratch, { recursive: true, force: true });
  process.exit(0);
}
