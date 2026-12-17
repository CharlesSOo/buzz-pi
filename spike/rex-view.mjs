// Spike harness for the `buzz-rex-view` extension: loads this package the way
// Buzz does (the installed Buzz host's own `loadPackages`, against Buzz's
// installed deps) and runs the same scripted two-turn conversation twice, with
// and without the view. A scripted provider makes the model deterministic: it
// calls a stand-in `echo` tool, then a stand-in `buzz_send`. Checks: the
// recorded tool calls and `buzz_send` output are identical either way, and
// with the view a Rex session `<Agent>: <title>` opens, shows the turns, is
// reused by the follow-up and reopened after it is closed. Needs Rex running;
// its Rex session and the scratch state are removed at the end.
//
//   node spike/rex-view.mjs
//
// BUZZ_PI_DEPS overrides the deps folder, as in spike/run.mjs.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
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
const hostFile = readdirSync(deps).find((f) => /^host-.*\.mjs$/.test(f));
const hostURL = pathToFileURL(join(deps, hostFile)).href;
registerHooks({
  resolve: (spec, context, next) =>
    spec.startsWith("@earendil-works/") && context.parentURL?.endsWith("/spike/rex-view.mjs")
      ? next(spec, { ...context, parentURL: hostURL })
      : next(spec, context),
});
const imp = (spec) => import(spec);
const pkgDir = resolve(import.meta.dirname, "..");

const scratch = mkdtempSync(join(tmpdir(), "buzz-pi-rex-view-spike-"));
process.env.PI_BUZZ_REX_DIR = join(scratch, "state");
writeFileSync(join(scratch, "settings.json"), JSON.stringify({ packages: [pkgDir] }));

const { loadPackages } = await import(hostURL);
const { BACKGROUND_CONTEXT: context } = await imp("@earendil-works/chord/context");
const { createModels, createProvider, createAssistantMessageEventStream } = await imp("@earendil-works/pi-ai");
const { createRegistry, defineExtension, defineTool, Harness, MemoryStorage } = await imp("@earendil-works/pi-durable");
const { obj, str, bool, opt } = await imp("@earendil-works/pi-schema");

const loaded = await loadPackages(scratch);
console.log("loadPackages:", { extensions: loaded.extensions.map((e) => e.name), errors: loaded.errors });
if (loaded.errors.length) process.exit(1);

// Scripted model: after a user message, call `echo`; after its result, post with `buzz_send`; then stop.
function scripted(model, ctx) {
  const stream = createAssistantMessageEventStream();
  const out = { role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 0 };
  const last = ctx.messages.at(-1);
  const users = ctx.messages.filter((m) => m.role === "user").length;
  if (last.role === "user") {
    out.content = [{ type: "thinking", thinking: "Checking first." }, { type: "text", text: `Looking (turn ${users}).` }, { type: "toolCall", id: `echo${users}`, name: "echo", arguments: { text: `turn ${users}` } }];
    out.stopReason = "toolUse";
  } else if (last.toolName === "echo") {
    out.content = [{ type: "toolCall", id: `send${users}`, name: "buzz_send", arguments: { text: `reply ${users}: ${last.content[0].text}`, final: true } }];
    out.stopReason = "toolUse";
  } else out.content = [{ type: "text", text: "done" }];
  queueMicrotask(() => {
    stream.push({ type: "start", partial: out });
    stream.push({ type: "done", reason: out.stopReason, message: out });
    stream.end();
  });
  return stream;
}
const fake = createProvider({
  id: "scripted",
  name: "scripted",
  baseUrl: "process://scripted",
  auth: { apiKey: { name: "none", check: async () => ({ type: "api_key", source: "none" }), resolve: async () => ({ auth: { apiKey: "x" }, source: "none" }) } },
  models: [{ id: "m", name: "m", api: "scripted", provider: "scripted", baseUrl: "process://scripted", input: ["text"], reasoning: false, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
  api: { stream: scripted, streamSimple: scripted },
});

const turns = [
  '<context>\nChannel: DM (#test)\n</context>\n\n<buzz-event>\n{"id":"1","pubkey":"ab","display_name":"Tester","content":"View spike: say hi","kind":9}\nRequest: "View spike: say hi"\n</buzz-event>',
  '<context>\nChannel: DM (#test)\n</context>\n\n<buzz-event>\n{"id":"2","pubkey":"ab","display_name":"Tester","content":"and again","kind":9}\n</buzz-event>',
  '<context>\nChannel: DM (#test)\n</context>\n\n<buzz-event>\n{"id":"3","pubkey":"ab","display_name":"Tester","content":"after close","kind":9}\n</buzz-event>',
];
const rexIds = () => execFileSync("rex", ["ls", "-q", "--short=false"], { encoding: "utf8" }).split(/\s+/);
const views = () => { try { return JSON.parse(readFileSync(join(process.env.PI_BUZZ_REX_DIR, "views.json"), "utf8")); } catch { return {}; } };
const settle = () => new Promise((r) => setTimeout(r, 1500));

async function run(withView) {
  const models = createModels();
  models.setProvider(fake);
  const record = [];
  const registry = createRegistry();
  registry.install(defineExtension({
    name: "fake-buzz",
    tools: [
      defineTool({ name: "buzz_send", description: "Post", parameters: obj({ text: str(), final: opt(bool()) }), async execute(args) { record.push(["buzz_send", args]); return { output: [{ type: "text", text: "sent" }] }; } }),
      defineTool({ name: "echo", description: "Echo", parameters: obj({ text: str() }), async execute(args) { record.push(["echo", args]); return { output: [{ type: "text", text: `echo ${args.text}\nline 2` }] }; } }),
    ],
  }));
  for (const extension of loaded.extensions) if (withView || extension.name !== "buzz-rex-view") registry.install(extension);
  const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
  const conversation = await harness.createConversation({ ownership: { kind: "ownerless" } }, context);
  await conversation.configure({ model: { provider: "scripted", modelId: "m" }, instructions: "<identity>\nYou are View Spike Agent (pubkey 0123).\n</identity>", cwd: "/tmp" }, context);
  const turn = async (text) => (await (await conversation.submit({ type: "input", content: text }, context)).wait(context)).status;
  const statuses = [await turn(turns[0])];
  if (withView) {
    await settle();
    const view = Object.values(views())[0];
    console.log("Rex session:", view?.rexSession, JSON.stringify(view?.label), "exists:", rexIds().includes(view?.rexSession));
    statuses.push(await turn(turns[1]));
    await settle();
    console.log("reused:", Object.values(views())[0].rexSession === view.rexSession);
    console.log("--- Rex view screen ---\n" + execFileSync("rex", ["capture", "-s", view.rexSession, "--trim"], { encoding: "utf8" }));
    execFileSync("rex", ["kill", view.rexSession]);
    statuses.push(await turn(turns[2]));
    await settle();
    const again = Object.values(views())[0];
    console.log("reopened:", again.rexSession !== view.rexSession, "exists:", rexIds().includes(again.rexSession));
  } else {
    statuses.push(await turn(turns[1]), await turn(turns[2]));
  }
  return { statuses, record };
}

try {
  const without = await run(false);
  const withView = await run(true);
  console.log("without view:", JSON.stringify(without));
  console.log("with view:   ", JSON.stringify(withView));
  console.log("identical:", JSON.stringify(without) === JSON.stringify(withView));
} finally {
  for (const view of Object.values(views())) if (view.rexSession && rexIds().includes(view.rexSession)) execFileSync("rex", ["kill", view.rexSession]);
  try {
    console.log("errors.log:\n" + readFileSync(join(process.env.PI_BUZZ_REX_DIR, "errors.log"), "utf8"));
  } catch {
    console.log("errors.log: none");
  }
  rmSync(scratch, { recursive: true, force: true });
  process.exit(0);
}
