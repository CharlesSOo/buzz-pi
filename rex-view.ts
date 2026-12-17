// `buzz-rex-view`: a read-only live view of each Buzz agent conversation in
// Rex. It never changes what the agent does or sends: its hooks return
// nothing, don't wait on anything, and swallow their errors.
//
// Each conversation is written, with pi-like colours, to a log file that a tab
// (`<Agent>: <thread title>`) in the Rex session "Buzz agent sessions" shows
// with `tail -F`. The tab opens on an incoming message and closes a minute
// after the agent's turn ends; the next message reopens it on the same log.
// If Rex is down, only the log file is written.
import { execFile } from "node:child_process";
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { AgentDoc } from "@earendil-works/pi-durable";
import { clip, hash, textOf, titleOf } from "./rex-pi-provider.ts";

const STATE_DIR = process.env.PI_BUZZ_REX_DIR || join(homedir(), ".local", "state", "pi-buzz-rex");
const VIEW_DIR = join(STATE_DIR, "view");
const VIEW_MAP = join(STATE_DIR, "views.json");
const ERROR_LOG = join(STATE_DIR, "errors.log");
const REX = process.env.PI_BUZZ_REX_BIN || "rex";
const REX_TIMEOUT_MS = 5_000;
const AGENT_NAME_MS = 3_000;
const VIEW_SESSION_LABEL = "Buzz agent sessions";
/** Grace period between the end of a turn and closing its tab. */
const CLOSE_AFTER_MS = Number(process.env.PI_BUZZ_REX_CLOSE_MS) || 60_000;

/** One conversation's view: its log file and the tab (window) showing it in the shared Rex session. */
type View = { label: string; log: string; rexSession?: string; rexWindow?: string };

const RESET = "\x1b[0m";
const DIM = "\x1b[2m";
const BOLD = "\x1b[1m";
const ITALIC = "\x1b[3m";
/** Background to the end of the line, like pi's message and tool boxes. */
const box = (bg: number, line: string) => {
  const on = `\x1b[48;5;${bg}m`;
  return `${on} ${line.replaceAll(RESET, RESET + on)} \x1b[K${RESET}`;
};
const fg = (color: number, text: string) => `\x1b[38;5;${color}m${text}${RESET}`;
const USER_BG = 237;
const TOOL_OK_BG = 22;
const TOOL_ERROR_BG = 52;

let views: Record<string, View> | undefined;
let saving: Promise<void> = Promise.resolve();
/** Per conversation, in this process: user messages already shown, and the writes in order. */
const shown = new Map<string, Set<string>>();
const writing = new Map<string, Promise<void>>();
const agentNames = new Map<string, Promise<string>>();
const closing = new Map<string, ReturnType<typeof setTimeout>>();
let rexQueue: Promise<void> = Promise.resolve();

function logError(where: string, error: unknown): void {
  const text = error instanceof Error ? error.message : String(error);
  mkdir(STATE_DIR, { recursive: true })
    .then(() => appendFile(ERROR_LOG, `${new Date().toISOString()} view ${where}: ${text}\n`))
    .catch(() => {});
}

/** Runs `fn` off the hook's path; errors are logged, never thrown. */
function detach(where: string, fn: () => unknown): undefined {
  try {
    Promise.resolve()
      .then(fn)
      .catch((error) => logError(where, error));
  } catch (error) {
    logError(where, error);
  }
  return undefined;
}

function rex(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(REX, ["--autostart=false", ...args], { timeout: REX_TIMEOUT_MS, encoding: "utf8" }, (error, stdout, stderr) =>
      error ? reject(new Error(`rex ${args[0]}: ${stderr || error.message}`)) : resolve(stdout),
    );
  });
}

async function loadViews(): Promise<Record<string, View>> {
  if (!views) {
    try {
      views = JSON.parse(await readFile(VIEW_MAP, "utf8"));
    } catch {
      views = {};
    }
  }
  return views!;
}

function saveViews(): Promise<void> {
  saving = saving
    .then(async () => {
      await mkdir(STATE_DIR, { recursive: true });
      const tmp = `${VIEW_MAP}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify(views, null, 2));
      await rename(tmp, VIEW_MAP);
    })
    .catch((error) => logError("save", error));
  return saving;
}

/** The agent's name from the conversation's instructions, read once per conversation. */
function agentNameOf(conversationId: string, api: any, context: unknown): Promise<string> {
  let name = agentNames.get(conversationId);
  if (!name) {
    const read = Promise.resolve()
      .then(() => api.snapshot(AgentDoc, api.conversationId, context))
      .then((doc: any) => /You are (.+?) \(pubkey/.exec(String(doc?.instructions ?? ""))?.[1] ?? "Buzz agent")
      .catch((error: unknown) => {
        logError("agent name", error);
        return "Buzz agent";
      });
    const timeout = new Promise<string>((resolve) => setTimeout(() => resolve("Buzz agent"), AGENT_NAME_MS).unref());
    name = Promise.race([read, timeout]);
    agentNames.set(conversationId, name);
  }
  return name;
}

/** Appends lines to the conversation's log, in order. */
function write(conversationId: string, lines: string[]): void {
  const previous = writing.get(conversationId) ?? Promise.resolve();
  const next = previous.then(async () => {
    await mkdir(VIEW_DIR, { recursive: true });
    await appendFile(join(VIEW_DIR, `${hash(conversationId).slice(0, 16)}.log`), `${lines.join("\n")}\n`);
  });
  writing.set(
    conversationId,
    next.catch((error) => logError("write", error)),
  );
}

/** Runs Rex view work one job at a time, so two conversations never both create the shared session. */
function queued(where: string, fn: () => Promise<void>): Promise<void> {
  const job = rexQueue.then(fn).catch((error) => logError(where, error));
  rexQueue = job;
  return job;
}

/** The shared "Buzz agent sessions" Rex session's ID, if it exists. */
async function findViewSession(): Promise<string | undefined> {
  const listed = JSON.parse(await rex(["ls", "--json"]));
  return listed.sessions?.find((session: any) => session.label === VIEW_SESSION_LABEL)?.session_id;
}

async function windowExists(session: string, windowId: string): Promise<boolean> {
  try {
    const listed = JSON.parse(await rex(["window", "ls", "-s", session, "--json"]));
    return (listed.windows ?? []).some((window: any) => window.window_id === windowId);
  } catch {
    return false;
  }
}

/** Opens the conversation's tab in "Buzz agent sessions" (creating the session if missing) unless it is open. */
function ensureTab(conversationId: string, title: string, agentName: Promise<string>): Promise<void> {
  cancelClose(conversationId);
  return queued("tab", async () => {
    const map = await loadViews();
    let view = map[conversationId];
    if (view?.rexSession && view.rexWindow && (await windowExists(view.rexSession, view.rexWindow))) return;
    if (!view) {
      view = map[conversationId] = {
        label: `${await agentName}: ${title}`,
        log: join(VIEW_DIR, `${hash(conversationId).slice(0, 16)}.log`),
      };
    }
    await mkdir(VIEW_DIR, { recursive: true });
    await appendFile(view.log, "");
    const command = ["--keep-open", "--json", "--", "tail", "-n", "+1", "-F", view.log];
    const session = await findViewSession();
    if (session) {
      const out = JSON.parse(await rex(["window", "new", "-s", session, view.label, "-c", homedir(), "--focus=false", ...command]));
      view.rexSession = session;
      view.rexWindow = out.window_id;
    } else {
      const out = JSON.parse(await rex(["new", VIEW_SESSION_LABEL, "--window", view.label, "-c", homedir(), ...command]));
      view.rexSession = out.session_id;
      view.rexWindow = out.initial_windows?.[0]?.window_id;
    }
    if (!view.rexSession || !view.rexWindow) throw new Error("rex printed no session or window id");
    await saveViews();
  });
}

function cancelClose(conversationId: string): void {
  clearTimeout(closing.get(conversationId));
  closing.delete(conversationId);
}

/** After the turn ends, closes the conversation's tab once the grace period passes. The log stays. */
function scheduleClose(conversationId: string): void {
  cancelClose(conversationId);
  const timer = setTimeout(() => {
    closing.delete(conversationId);
    queued("close", async () => {
      const view = (await loadViews())[conversationId];
      if (!view?.rexSession || !view.rexWindow) return;
      if (await windowExists(view.rexSession, view.rexWindow)) await rex(["window", "close", "-s", view.rexSession, view.rexWindow]);
      delete view.rexWindow;
      await saveViews();
    });
  }, CLOSE_AFTER_MS);
  timer.unref();
  closing.set(conversationId, timer);
}

function time(): string {
  return new Date().toLocaleTimeString("en-GB", { hour12: false });
}

/** An incoming Buzz turn as a few readable lines: who said what, without the long prompt wrapper. */
function incomingLines(text: string): string[] {
  const channel = /^Channel: (.+)$/m.exec(text)?.[1];
  const lines: string[] = [];
  for (const match of text.matchAll(/<buzz-event>\s*(\{.*\})/g)) {
    try {
      const event = JSON.parse(match[1]);
      lines.push(`${BOLD}${event.display_name ?? String(event.pubkey ?? "?").slice(0, 8)}${RESET}: ${clip(String(event.content ?? ""), 1500)}`);
    } catch {}
  }
  if (!lines.length) {
    const body = text.replace(/<([a-z-]+)[^>]*>[\s\S]*?<\/\1>/g, "").trim();
    const interest = /<interest id="([^"]+)"/.exec(text)?.[1];
    lines.push(clip(body || (interest ? `watch ${interest}` : text), 1500));
  }
  const header = `${DIM}── ${channel ?? "Buzz"} · ${time()}${RESET}`;
  return ["", header, ...lines.flatMap((line) => line.split("\n")).map((line) => box(USER_BG, line))];
}

function argsSummary(name: string, args: any): string {
  if (!args || typeof args !== "object") return "";
  for (const key of ["command", "text", "content", "query", "path", "url", "pattern"]) {
    if (typeof args[key] === "string") {
      const rest = Object.keys(args).filter((other) => other !== key && args[other] !== undefined);
      const extra = rest.length ? ` ${DIM}{${rest.map((other) => `${other}: ${clip(JSON.stringify(args[other]), 40)}`).join(", ")}}${RESET}` : "";
      return `${clip(args[key].replace(/\s+/g, " "), name.endsWith("send") ? 400 : 160)}${extra}`;
    }
  }
  return clip(JSON.stringify(args), 200);
}

/** generation `beforeRequest`: the turn's new incoming messages. */
function beforeRequest(request: { messages: readonly any[] }, api: any, context: unknown) {
  return detach("incoming", () => {
    const conversationId = String(api.conversationId);
    const messages = request.messages ?? [];
    // Only the trailing user messages are new: after a host restart, history isn't shown again.
    let start = messages.length;
    while (start > 0 && messages[start - 1]?.role === "user") start--;
    let seen = shown.get(conversationId);
    if (!seen) shown.set(conversationId, (seen = new Set()));
    const fresh = messages.slice(start).map((message) => textOf(message.content)).filter((text) => text && !seen!.has(hash(text)));
    if (!fresh.length) return;
    for (const text of fresh) seen.add(hash(text));
    const agentName = agentNameOf(conversationId, api, context);
    for (const text of fresh) write(conversationId, incomingLines(text));
    return ensureTab(conversationId, titleOf(fresh[0]), agentName);
  });
}

/** generation `afterResponse`: the assistant's thinking, text and tool calls. */
function afterResponse(message: any, api: any) {
  return detach("response", () => {
    const lines: string[] = [""];
    for (const part of message?.content ?? []) {
      if (part?.type === "thinking" && part.thinking?.trim()) lines.push(`${DIM}${ITALIC}${clip(part.thinking, 600)}${RESET}`);
      else if (part?.type === "text" && part.text?.trim()) lines.push(part.text.trim());
      else if (part?.type === "toolCall") lines.push(fg(178, `⏵ ${BOLD}${part.name}`) + ` ${argsSummary(part.name, part.arguments)}`);
    }
    if (message?.stopReason === "error" || message?.stopReason === "aborted")
      lines.push(fg(196, `✗ ${message.stopReason}: ${clip(String(message.errorMessage ?? ""), 400)}`));
    const conversationId = String(api.conversationId);
    if (lines.length > 1) write(conversationId, lines);
    // A response without tool calls ends the turn.
    if (message?.stopReason === "toolUse") cancelClose(conversationId);
    else scheduleClose(conversationId);
  });
}

/** tool `afterTool`: each call's result, in a green or red box. */
function afterTool(call: any, result: any, api: any) {
  return detach("tool", () => {
    const output = textOf(result?.output).trim().split("\n");
    const shownLines = output.slice(0, 8).map((line) => clip(line, 200));
    if (output.length > 8) shownLines.push(`${DIM}… ${output.length - 8} more lines${RESET}`);
    const bg = result?.isError ? TOOL_ERROR_BG : TOOL_OK_BG;
    const indent = call?.parent ? "  " : "";
    const header = `${BOLD}${call?.name}${RESET} ${argsSummary(call?.name ?? "", call?.arguments)}`;
    const conversationId = String(api.conversationId);
    write(conversationId, [indent + box(bg, header), ...shownLines.filter(Boolean).map((line) => indent + box(bg, `${DIM}${line}`))]);
    // Buzz ends the turn on a successful final `buzz_send`, without another model response.
    if (call?.name === "buzz_send" && call.arguments?.final === true && !result?.isError) scheduleClose(conversationId);
  });
}

/** Durable extension: the read-only Rex view of each Buzz conversation. */
export const rexViewExtension = {
  name: "buzz-rex-view",
  hooks: [
    { task: "pi.generation", handlers: { beforeRequest, afterResponse } },
    { task: "pi.tool", handlers: { afterTool } },
  ],
};
