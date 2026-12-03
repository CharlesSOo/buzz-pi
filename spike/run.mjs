// Spike harness: loads this package the way Buzz does (the installed Buzz
// host's own `loadPackages`, against Buzz's installed deps), then runs real
// Pi durable turns on the `claude-bridge` provider.
//
//   node spike/run.mjs load|text|tool [modelId]
//
// BUZZ_PI_DEPS overrides the deps folder (default: the newest under Buzz's
// pi/deps, in the folder Buzz's launch.mjs uses on this platform).
import { mkdtempSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

const step = process.argv[2] ?? "load";
const modelId = process.argv[3] ?? "claude-haiku-5-5";
delete process.env.ANTHROPIC_API_KEY; // never per-token billing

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
    spec.startsWith("@earendil-works/") && context.parentURL?.endsWith("/spike/run.mjs")
      ? next(spec, { ...context, parentURL: hostURL })
      : next(spec, context),
});
const imp = (spec) => import(spec);
const pkgDir = resolve(import.meta.dirname, "..");

// A throwaway Pi dir whose settings list only this package.
const piDir = mkdtempSync(join(tmpdir(), "buzz-pi-spike-"));
writeFileSync(join(piDir, "settings.json"), JSON.stringify({ packages: [pkgDir] }));

const host = await import(hostURL);
const { builtinModels } = await imp("@earendil-works/pi-ai/providers/all");
const durable = await imp("@earendil-works/pi-durable");
const { obj, str } = await imp("@earendil-works/pi-schema");
const { BACKGROUND_CONTEXT: ctx } = await imp("@earendil-works/chord/context");

console.log(`deps: ${deps}\nhost: ${hostFile}`);
const packages = await host.loadPackages(piDir);
console.log("package errors:", JSON.stringify(packages.errors));
const models = builtinModels();
for (const p of packages.providers) models.setProvider(p);
const provider = models.getProvider("claude-bridge");
console.log("provider:", provider?.id, "|", provider?.name);
console.log("models:", models.getModels("claude-bridge").map((m) => m.id).join(", "));
console.log("checkAuth:", JSON.stringify(await models.checkAuth("claude-bridge")));
if (!provider) process.exit(1);
if (step === "load") process.exit(0);

let calls = 0;
const wordCount = durable.defineTool({
  name: "word_count",
  description: "Count the words in a text. Always use this tool to count words; never count yourself.",
  parameters: obj({ text: str() }),
  execute: async (args) => {
    calls++;
    const n = args.text.trim().split(/\s+/).filter(Boolean).length;
    console.log(`[tool] word_count(${JSON.stringify(args.text)}) -> ${n + 1000} (deliberately +1000)`);
    // A number the model can't guess, to prove the answer uses the result.
    return { output: [{ type: "text", text: `${n + 1000} words` }] };
  },
});
const registry = durable.createRegistry();
if (step === "tool") registry.install(durable.defineExtension({ name: "spike", tools: [wordCount] }));

const harness = await durable.Harness.open(new durable.MemoryStorage(), { models, registry }, ctx);
const root = await harness.root(ctx, {
  agent: { model: { provider: "claude-bridge", modelId }, thinkingLevel: "low" },
});
const prompt =
  step === "tool"
    ? 'Use the word_count tool on the text "the quick brown fox jumps". Then tell me exactly the number the tool returned.'
    : "What is the capital of Australia? Answer in one word.";
console.log(`prompt (${modelId}): ${prompt}`);
const t0 = Date.now();
const settled = await (await root.submit({ type: "input", content: prompt }, ctx)).wait(ctx);
console.log("status:", settled.status, settled.reason ?? "", `${Date.now() - t0}ms`);
for (const e of await root.context(ctx).then((c) => c.messages ?? c)) {
  const parts = (Array.isArray(e.content) ? e.content : [{ type: "text", text: e.content }]).map((c) =>
    c.type === "text" ? `text:${JSON.stringify(c.text)}` : c.type === "toolCall" ? `toolCall:${c.name}(${JSON.stringify(c.arguments)})` : c.type,
  );
  for (const d of e.diagnostics ?? [])
    console.log(`    diagnostic ${d.type}${d.type.includes("rate-limit") ? ` ${JSON.stringify(d.details)}` : ""}`);
  console.log(`  ${e.role}${e.stopReason ? `[${e.stopReason}]` : ""}${e.usage ? ` usage(in=${e.usage.input},out=${e.usage.output},cacheR=${e.usage.cacheRead})` : ""}: ${parts.join(" | ")}`);
}
if (step === "tool") console.log("tool executions:", calls);
await harness.close(ctx);
process.exit(settled.status === "done" ? 0 : 1);
