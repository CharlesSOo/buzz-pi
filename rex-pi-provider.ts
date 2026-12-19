// The `rex-pi` provider ("pi in Rex") for Buzz Pi agents; ./durable.ts
// registers it next to `claude-bridge`.
//
// Each Buzz conversation (thread) gets its own interactive `pi` in a Rex
// session, started with ./rex-pi.ts, which takes prompts on a unix socket.
// A Buzz turn is handed to that pi as a user message; when its run settles,
// its final answer comes back as this model's output: a `buzz_send` call with
// `final: true` (Buzz publishes only what `send` posts), then a short stop.
// A reply of NO_REPLY (or nothing) posts nothing.
//
// The `buzz-rex` extension's `beforeProviderRequest` hook gives the provider
// what Pi's provider API doesn't: the conversation's cwd and agent name.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createAssistantMessageEventStream,
  createProvider,
  getCurrentTools,
  type AssistantMessage,
  type Model,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { AgentDoc } from "@earendil-works/pi-durable";

const PROVIDER_ID = "rex-pi";
const API_ID = "rex-pi";
const BASE_URL = "process://rex-pi";
const SEND_TOOL = "buzz_send";
const NO_REPLY = "NO_REPLY";
/** Buzz refuses `everyone` posts over a few sentences; longer replies go as `details`. */
const EVERYONE_MAX_WORDS = 80;
/** Buzz caps a `details` brief (its first paragraph) at 50 words; keep a margin for how it counts. */
const BRIEF_MAX_WORDS = 45;
/** Sends per turn: the first one plus one resend after Buzz refuses it. */
const MAX_SENDS = 2;
const STATE_DIR = process.env.PI_BUZZ_REX_DIR || join(homedir(), ".local", "state", "pi-buzz-rex");
const MAP_FILE = join(STATE_DIR, "sessions.json");
const ERROR_LOG = join(STATE_DIR, "errors.log");
const REX = process.env.PI_BUZZ_REX_BIN || "rex";
const PI = process.env.PI_BUZZ_REX_PI || "pi";
const EXTENSION = join(dirname(fileURLToPath(import.meta.url)), "rex-pi.ts");
const REX_TIMEOUT_MS = 10_000;
const PI_START_MS = 60_000;

/** One Buzz conversation's Rex pi. */
type RexPi = { label: string; cwd: string; socket: string; piSession: string; rexSession?: string };
/** What the hook adds to the provider's payload. */
type Conversation = { conversationId: string; agent: string; cwd: string };

let mapping: Record<string, RexPi> | undefined;
let saving: Promise<void> = Promise.resolve();
/** Rex pi startups in flight, by provider session id. */
const starting = new Map<string, Promise<RexPi>>();

function logError(where: string, error: unknown): void {
  const text = error instanceof Error ? error.message : String(error);
  mkdir(STATE_DIR, { recursive: true })
    .then(() => appendFile(ERROR_LOG, `${new Date().toISOString()} ${where}: ${text}\n`))
    .catch(() => {});
}

async function loadMapping(): Promise<Record<string, RexPi>> {
  if (!mapping) {
    try {
      mapping = JSON.parse(await readFile(MAP_FILE, "utf8"));
    } catch {
      mapping = {};
    }
  }
  return mapping!;
}

function saveMapping(): Promise<void> {
  saving = saving
    .then(async () => {
      await mkdir(STATE_DIR, { recursive: true });
      const tmp = `${MAP_FILE}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify(mapping, null, 2));
      await rename(tmp, MAP_FILE);
    })
    .catch((error) => logError("save", error));
  return saving;
}

async function rex(args: string[]): Promise<string> {
  const { execFile } = await import("node:child_process");
  return new Promise((resolve, reject) => {
    execFile(
      REX,
      ["--autostart=false", ...args],
      { timeout: REX_TIMEOUT_MS, encoding: "utf8" },
      (error, stdout, stderr) => (error ? reject(new Error(`rex ${args[0]}: ${stderr || error.message}`)) : resolve(stdout)),
    );
  });
}

function hash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** A UUID-shaped pi session id that stays the same for one Buzz conversation. */
function piSessionOf(sessionId: string): string {
  const h = hash(`pi-buzz-rex:${sessionId}`);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part: any) => (part?.type === "text" ? part.text : part?.type === "image" ? "[image]" : ""))
    .filter(Boolean)
    .join("\n");
}

function clip(text: string, max: number): string {
  const flat = text.trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

const words = (text: string) => text.trim().split(/\s+/).filter(Boolean).length;

/** The opening of `paragraph` in whole sentences of at most `max` words, or its first `max` words. */
function briefOf(paragraph: string, max: number): string {
  const flat = paragraph.replace(/\s+/g, " ").trim();
  let brief = "";
  for (const sentence of flat.split(/(?<=[.!?])\s+/)) {
    const next = brief ? `${brief} ${sentence}` : sentence;
    if (words(next) > max) break;
    brief = next;
  }
  return brief || `${flat.split(" ").slice(0, max).join(" ")}…`;
}

/** `text` as a `details` post: a first paragraph of at most `max` words, then the rest. */
export function asDetails(text: string, max = BRIEF_MAX_WORDS): string {
  const body = text.trim();
  const first = body.split(/\n\s*\n/)[0];
  return words(first) <= max ? body : `${briefOf(first, max)}\n\n${body}`;
}

/** The `buzz_send` arguments for a Rex pi reply to the Buzz turn `turn`. */
export function sendArgs(reply: string, turn: string): Record<string, unknown> {
  const args: Record<string, unknown> = words(reply) > EVERYONE_MAX_WORDS
    ? { text: asDetails(reply), audience: "details" }
    : { text: reply, audience: "everyone" };
  // Buzz names the thread to answer in ("pass `reply: "<id>"` to `send`"); a
  // channel that wants top-level posts names none, and then `reply` is left out.
  const thread = [...turn.matchAll(/pass `reply: "([0-9a-f]{64})"`/g)].at(-1)?.[1];
  if (thread) args.reply = thread;
  // The message that started the turn: the last Buzz event in it.
  const request = [...turn.matchAll(/<buzz-event>\s*\{"id":"([0-9a-f]{64})"/g)].at(-1)?.[1];
  if (request) args.request = request;
  args.final = true;
  return args;
}

/** The arguments to resend a reply Buzz refused with `error`, or undefined when a resend can't fix it. */
export function resendArgs(args: Record<string, any>, error: string): Record<string, unknown> | undefined {
  const text = String(args.text ?? "");
  if (/too long for everyone/.test(error) && args.audience === "everyone")
    return { ...args, text: asDetails(text), audience: "details" };
  if (/The brief, the first paragraph, is \d+ words/.test(error) && args.audience === "details")
    return { ...args, text: asDetails(text, 30) };
  return undefined;
}

/** A short title for a Buzz turn: its watch/interest, its channel, or its first line. */
function titleOf(text: string): string {
  const interest = /<interest id="([^"]+)"/.exec(text)?.[1];
  const event = /"content":"((?:[^"\\]|\\.)*)"/.exec(text)?.[1];
  const channel = /^Channel: (.+)$/m.exec(text)?.[1];
  const first = text
    .replace(/<([a-z-]+)[^>]*>[\s\S]*?<\/\1>/g, "")
    .split("\n")
    .map((line) => line.trim())
    .find(Boolean);
  return clip(interest ? `watch ${interest}` : event ? event.replace(/\\n/g, " ") : first || channel || "Buzz thread", 48);
}

function canConnect(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    if (!existsSync(path)) return resolve(false);
    const socket = connect(path);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

/** The conversation's Rex pi, started if its socket doesn't answer. */
function ensurePi(sessionId: string, conversation: Conversation, firstText: string): Promise<RexPi> {
  const pending = starting.get(sessionId);
  if (pending) return pending;
  const job = (async () => {
    const map = await loadMapping();
    let rexPi = map[sessionId];
    if (rexPi && (await canConnect(rexPi.socket))) return rexPi;
    if (!rexPi) {
      await mkdir(join(STATE_DIR, "sock"), { recursive: true });
      rexPi = map[sessionId] = {
        label: `${conversation.agent}: ${titleOf(firstText)}`,
        cwd: conversation.cwd,
        socket: join(STATE_DIR, "sock", `${hash(sessionId).slice(0, 16)}.sock`),
        piSession: piSessionOf(sessionId),
      };
    }
    // A session whose pi is gone (Charles quit it) is replaced, not reused.
    if (rexPi.rexSession) await rex(["kill", rexPi.rexSession]).catch(() => undefined);
    const cwd = existsSync(rexPi.cwd) ? rexPi.cwd : homedir();
    const out = await rex([
      "new",
      rexPi.label,
      "-c",
      cwd,
      "--env",
      `PI_REX_SOCKET=${rexPi.socket}`,
      "--keep-open",
      "--",
      PI,
      "-e",
      EXTENSION,
      "--session-id",
      rexPi.piSession,
    ]);
    const id = out.trim().split(/\s+/).pop();
    if (!id) throw new Error(`rex new printed no session id: ${out}`);
    rexPi.rexSession = id;
    await saveMapping();
    const deadline = Date.now() + PI_START_MS;
    while (!(await canConnect(rexPi.socket))) {
      if (Date.now() > deadline) throw new Error(`pi in Rex session ${id} did not open ${rexPi.socket}`);
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    return rexPi;
  })().finally(() => starting.delete(sessionId));
  starting.set(sessionId, job);
  return job;
}

/** Sends a prompt to the Rex pi and waits for the answer of the run that took it. */
function ask(path: string, id: string, text: string, signal?: AbortSignal): Promise<{ text: string; aborted: boolean }> {
  return new Promise((resolve, reject) => {
    const socket: Socket = connect(path);
    let buffer = "";
    let done = false;
    const finish = (error?: Error, answer?: { text: string; aborted: boolean }) => {
      if (done) return;
      done = true;
      signal?.removeEventListener("abort", onAbort);
      socket.end();
      if (error) reject(error);
      else resolve(answer!);
    };
    const onAbort = () => {
      socket.write(`${JSON.stringify({ type: "abort" })}\n`);
      finish(new Error("aborted"));
    };
    if (signal?.aborted) return onAbort();
    signal?.addEventListener("abort", onAbort);
    socket.setEncoding("utf8");
    socket.once("connect", () => socket.write(`${JSON.stringify({ type: "prompt", id, text })}\n`));
    socket.on("data", (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        try {
          const message = JSON.parse(line);
          if (message?.type === "answer" && message.id === id)
            finish(undefined, { text: String(message.text ?? ""), aborted: Boolean(message.aborted) });
        } catch {}
      }
    });
    socket.on("error", (error) => finish(error));
    socket.on("close", () => finish(new Error("The Rex pi closed before it answered (was it quit?)")));
  });
}

function emptyUsage(): AssistantMessage["usage"] {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function streamRexPi(model: Model<any>, context: TranscriptContext, options?: SimpleStreamOptions) {
  const stream = createAssistantMessageEventStream();
  const output: AssistantMessage = {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: emptyUsage(),
    stopReason: "stop",
    timestamp: Date.now(),
  };
  const text = (value: string) => {
    output.content.push({ type: "text", text: value });
    const contentIndex = output.content.length - 1;
    stream.push({ type: "text_start", contentIndex, partial: output });
    stream.push({ type: "text_delta", contentIndex, delta: value, partial: output });
    stream.push({ type: "text_end", contentIndex, content: value, partial: output });
  };

  const pushSend = (args: Record<string, unknown>, key: string) => {
    const toolCall = {
      type: "toolCall" as const,
      id: `rexpi_${hash(`${key}:${Date.now()}`).slice(0, 20)}`,
      name: SEND_TOOL,
      arguments: args,
    };
    output.content.push(toolCall);
    const contentIndex = output.content.length - 1;
    stream.push({ type: "toolcall_start", contentIndex, partial: output });
    stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: output });
    output.stopReason = "toolUse";
  };

  void (async () => {
    try {
      stream.push({ type: "start", partial: output });
      const messages: any[] = [...(context.messages ?? [])];
      const last = messages.findLast((message) => message?.role !== "system");
      if (last?.role === "toolResult") {
        // The reply this provider asked Buzz to post has been posted. If Buzz refused it
        // for its length, it is resent once in a form Buzz takes; otherwise the turn
        // fails so the drop is visible.
        if (!last.isError) text("Posted the Rex pi's reply.");
        else {
          const error = textOf(last.content);
          let turnStart = messages.length;
          while (turnStart > 0 && messages[turnStart - 1]?.role !== "user") turnStart--;
          const sends = messages
            .slice(turnStart)
            .filter((message) => message?.role === "assistant")
            .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
            .filter((part: any) => part?.type === "toolCall" && part.name === SEND_TOOL && String(part.id).startsWith("rexpi_"));
          const previous = sends.at(-1)?.arguments;
          const next = previous && sends.length < MAX_SENDS ? resendArgs(previous, error) : undefined;
          if (!next) throw new Error(`${SEND_TOOL} rejected the Rex pi's reply: ${clip(error, 500)}`);
          text(`${SEND_TOOL} refused the reply (${clip(error, 200)}); resending it as ${next.audience}.`);
          pushSend(next, `${options?.sessionId}:resend:${sends.length}`);
        }
      } else {
        // The Buzz turn: every user message since the last answer.
        let start = messages.length;
        while (start > 0 && (messages[start - 1]?.role === "user" || messages[start - 1]?.role === "system")) start--;
        const turn = messages
          .slice(start)
          .filter((message) => message.role === "user")
          .map((message) => textOf(message.content))
          .join("\n\n");
        const sessionId = options?.sessionId;
        if (!sessionId) throw new Error("rex-pi needs Pi's provider session id");
        const conversation = ((await options?.onPayload?.({}, model)) ?? {}) as Partial<Conversation>;
        const rexPi = await ensurePi(
          sessionId,
          {
            conversationId: conversation.conversationId ?? "?",
            agent: conversation.agent ?? "Buzz agent",
            cwd: conversation.cwd ?? homedir(),
          },
          turn,
        );
        const prompt =
          `[Buzz message. Your final reply is posted to the Buzz thread as the agent's message; ` +
          `reply exactly ${NO_REPLY} to post nothing. Keep it to a few sentences; if it must be longer, ` +
          `make the first paragraph a standalone summary of at most ${BRIEF_MAX_WORDS} words. ` +
          `Don't @mention people.]\n\n${turn}`;
        // The same turn asked again (a retry, a host restart) waits for the same answer.
        const answer = await ask(rexPi.socket, hash(`${sessionId}:${start}:${turn}`).slice(0, 24), prompt, options?.signal);
        const reply = answer.text.trim();
        const tools = [...getCurrentTools(messages), ...((context as any).tools ?? [])];
        const canSend = tools.some((tool: any) => tool?.name === SEND_TOOL);
        if (answer.aborted && !reply) text("The Rex pi's run was stopped before it answered.");
        else if (!reply || reply === NO_REPLY) text("The Rex pi chose not to reply.");
        else if (!canSend) text(reply);
        else {
          if (answer.aborted) text("The Rex pi's run was stopped; posting what it had.");
          pushSend(sendArgs(reply, turn), `${sessionId}:${start}`);
        }
      }
      stream.push({ type: "done", reason: output.stopReason as "stop" | "toolUse", message: output });
      stream.end();
    } catch (error) {
      logError("stream", error);
      output.stopReason = options?.signal?.aborted ? "aborted" : "error";
      output.errorMessage = error instanceof Error ? error.message : String(error);
      stream.push({ type: "error", reason: output.stopReason, error: output });
      stream.end();
    }
  })();
  return stream;
}

const models: Model<typeof API_ID>[] = [
  {
    id: "pi",
    name: "pi in Rex (interactive)",
    api: API_ID,
    provider: PROVIDER_ID,
    baseUrl: BASE_URL,
    input: ["text"],
    reasoning: false,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1_000_000,
    maxTokens: 64_000,
  },
];

/** Adds the conversation's cwd and agent name to `rex-pi` payloads; leaves every other provider's alone. */
async function beforeProviderRequest(request: { model: Model<any>; payload: unknown }, api: any, context: unknown) {
  if (request.model?.provider !== PROVIDER_ID) return undefined;
  try {
    const doc = (await api.snapshot(AgentDoc, api.conversationId, context)) ?? {};
    const agent = /You are (.+?) \(pubkey/.exec(String(doc.instructions ?? ""))?.[1];
    const conversation: Conversation = {
      conversationId: String(api.conversationId),
      agent: agent ?? "Buzz agent",
      cwd: typeof doc.cwd === "string" && doc.cwd ? doc.cwd : homedir(),
    };
    return { payload: conversation };
  } catch (error) {
    logError("hook", error);
    return undefined;
  }
}

/** Durable extension that feeds `rex-pi` its conversation's cwd and agent name. */
export const rexPiExtension = {
  name: "buzz-rex",
  hooks: [{ task: "pi.generation", handlers: { beforeProviderRequest } }],
};

export const rexPiProvider = createProvider({
  id: PROVIDER_ID,
  name: "pi in Rex",
  baseUrl: BASE_URL,
  auth: {
    apiKey: {
      name: "None: runs your local pi in Rex",
      async check() {
        return { type: "api_key", source: "local pi" };
      },
      async resolve() {
        return { auth: { apiKey: "local" }, source: "local pi" };
      },
    },
  },
  models,
  api: { stream: streamRexPi, streamSimple: streamRexPi },
});
