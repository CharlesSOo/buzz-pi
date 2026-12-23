// Pi durable entry: a "Claude bridge" provider that runs Claude
// through the locally logged-in Claude Code CLI, so turns bill to the Claude
// subscription. No API key: Claude Code owns its own login.
//
// The heavy lifting (stream-json protocol, inert MCP tool inventory, local
// turn relay that returns tool calls to Pi) is pi-claude-code's
// `streamClaudeCode`, reused as is. This file only re-registers it under a
// provider id of its own with a static model list, as Buzz requires.
//
// It also registers `rex-pi` ("pi in Rex", ./rex-pi-provider.ts) and the
// hook that provider needs.
import { createProvider, type Model } from "@earendil-works/pi-ai";
import { getClaudeStatus } from "./vendor/pi-claude-code/claude-cli.ts";
import { API_ID, modelFromDiscovery } from "./vendor/pi-claude-code/model-catalog.ts";
import { streamClaudeCode } from "./vendor/pi-claude-code/stream.ts";
import { rexPiExtension, rexPiProvider } from "./rex-pi-provider.ts";

const PROVIDER_ID = "claude-bridge";
const BASE_URL = "process://claude-code";

// Claude Code CLI model routes, checked with `claude -p --model <id>`.
const EFFORT = ["low", "medium", "high", "xhigh", "max"] as const;
const ROUTES = [
  // Not in Buzz's pi-ai 1.10.0 catalog: the context window comes from "1M context" here.
  { value: "claude-opus-5-6", displayName: "Claude Opus 5.6", description: "Opus 5.6 · 1M context" },
  { value: "claude-opus-5-5", displayName: "Claude Opus 5.5", description: "Opus 5.5 · 1M context" },
  { value: "claude-sonnet-5-5", displayName: "Claude Sonnet 5.5", description: "Sonnet 5.5" },
  { value: "claude-haiku-5-5", displayName: "Claude Haiku 5.5", description: "Haiku 5.5" },
];

const models: Model<typeof API_ID>[] = ROUTES.map((route) => ({
  ...modelFromDiscovery({
    ...route,
    resolvedModel: route.value,
    supportsEffort: true,
    supportedEffortLevels: [...EFFORT],
    supportsAdaptiveThinking: true,
  }),
  name: `${route.displayName} (subscription)`,
  provider: PROVIDER_ID,
  baseUrl: BASE_URL,
  maxTokens: 128_000,
  // Billed to the subscription, not per token.
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
}));

export default () => ({
  extensions: [rexPiExtension],
  providers: [
    createProvider({
      id: PROVIDER_ID,
      name: "Claude bridge",
      baseUrl: BASE_URL,
      auth: {
        // Ambient auth with no `login`: nothing to enter. `check` reports it
        // configured only when `claude` is installed and logged in.
        apiKey: {
          name: "Claude Code login (run `claude auth login`)",
          async check({ signal }) {
            const status = await getClaudeStatus(process.env, signal);
            if (!status.available || !status.loggedIn) return undefined;
            return {
              type: status.subscription ? "oauth" : "api_key",
              source: status.subscription ? `Claude Code ${status.plan ?? "subscription"}` : "Claude Code CLI",
            };
          },
          async resolve({ signal }) {
            signal.throwIfAborted();
            // Placeholder: the request goes to the `claude` process, which
            // authenticates itself. pi-claude-code strips ANTHROPIC_API_KEY
            // from the child's environment.
            return { auth: { apiKey: "external-process" }, source: "Claude Code CLI" };
          },
        },
      },
      models,
      api: { stream: streamClaudeCode, streamSimple: streamClaudeCode },
    }),
    rexPiProvider,
  ],
});
