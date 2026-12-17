// `pi` extension (loaded with `pi -e` by the Rex pi, never from settings):
// lets the `rex-pi` provider in ./rex-pi-provider.ts hand this interactive pi
// a Buzz turn and get its final answer back, over a unix socket at
// $PI_REX_SOCKET.
//
// Protocol, one JSON object per line. Client: {"type":"prompt","id","text"}
// (and {"type":"abort"} to stop it). Server: {"type":"answer","id","text",
// "aborted"} once the run that took the prompt has settled. A prompt id seen
// before is not sent again: its client waits for (or gets) the same answer.
import { existsSync, unlinkSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type Prompt = {
  text: string;
  /** Its user message has appeared in a run. */
  started: boolean;
  answer?: { text: string; aborted: boolean };
  waiters: Set<Socket>;
};

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part: any) => part?.type === "text")
    .map((part: any) => part.text)
    .join("\n");
}

export default function (pi: ExtensionAPI) {
  const path = process.env.PI_REX_SOCKET;
  if (!path) return;
  const prompts = new Map<string, Prompt>();
  let server: Server | undefined;
  let ctx: any;
  let lastAnswer = "";

  function reply(socket: Socket, id: string, prompt: Prompt) {
    if (!prompt.answer || socket.destroyed) return;
    socket.write(`${JSON.stringify({ type: "answer", id, ...prompt.answer })}\n`);
  }

  function take(socket: Socket, line: string) {
    let message: any;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message?.type === "abort") {
      if (ctx && !ctx.isIdle()) ctx.abort();
      return;
    }
    if (message?.type !== "prompt" || typeof message.id !== "string" || typeof message.text !== "string") return;
    let prompt = prompts.get(message.id);
    if (!prompt) {
      prompt = { text: message.text, started: false, waiters: new Set() };
      prompts.set(message.id, prompt);
      if (!ctx || ctx.isIdle()) pi.sendUserMessage(message.text);
      else pi.sendUserMessage(message.text, { deliverAs: "followUp" });
    }
    if (prompt.answer) reply(socket, message.id, prompt);
    else prompt.waiters.add(socket);
    socket.on("close", () => prompt!.waiters.delete(socket));
  }

  pi.on("session_start", async (_event, context) => {
    ctx = context;
    if (server) return;
    if (existsSync(path)) unlinkSync(path);
    server = createServer((socket) => {
      let buffer = "";
      socket.setEncoding("utf8");
      socket.on("error", () => {});
      socket.on("data", (chunk) => {
        buffer += chunk;
        let index;
        while ((index = buffer.indexOf("\n")) >= 0) {
          take(socket, buffer.slice(0, index));
          buffer = buffer.slice(index + 1);
        }
      });
    });
    server.on("error", (error) => context.ui.notify(`Buzz socket: ${error.message}`, "error"));
    server.listen(path);
    context.ui.setStatus("buzz", "Buzz: connected");
  });

  pi.on("message_end", async (event: any) => {
    const message = event.message;
    if (message?.role === "user") {
      const text = textOf(message.content);
      for (const prompt of prompts.values()) if (!prompt.started && prompt.text === text) prompt.started = true;
    } else if (message?.role === "assistant") {
      const text = textOf(message.content).trim();
      if (text) lastAnswer = text;
    }
  });

  pi.on("agent_start", async () => {
    lastAnswer = "";
  });

  pi.on("agent_settled", async (event: any) => {
    for (const [id, prompt] of prompts) {
      if (!prompt.started || prompt.answer) continue;
      prompt.answer = { text: lastAnswer, aborted: Boolean(event?.aborted) };
      for (const socket of prompt.waiters) reply(socket, id, prompt);
    }
  });

  pi.on("session_shutdown", async () => {
    server?.close();
    server = undefined;
    if (existsSync(path)) unlinkSync(path);
  });
}
