// `pi` extension: the `/buzz-bridge setup` command. It adds this package to
// `packages` in Pi's settings.json as a local folder, the only kind Buzz
// loads, fills in a missing default model, and checks the `claude` login. It registers no provider: the `pi`
// CLI keeps using pi-claude-bridge for `claude-bridge`.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_DIR = dirname(fileURLToPath(import.meta.url));
const PROVIDER_ID = "claude-bridge";
const DEFAULT_MODEL = "claude-opus-5-6";
const expandHome = (path: string) => path.replace(/^~(?=$|[\\/])/, homedir());

/** Pi's folder, found as Buzz finds it. */
function agentDir() {
  const dir = process.env.PI_CODING_AGENT_DIR;
  return dir ? expandHome(dir) : join(homedir(), ".pi", "agent");
}

/** Adds this package to `packages`, and the default model Buzz's "From Pi
 * settings" uses if none is set. A default the user chose is kept. */
async function updateSettings(dir: string): Promise<{ added: boolean; defaulted: boolean }> {
  const file = join(dir, "settings.json");
  let settings: Record<string, unknown> = {};
  try {
    settings = JSON.parse((await readFile(file, "utf8")).replace(/^\uFEFF/, ""));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      throw new Error(`Could not read ${file}: ${(error as Error).message}`);
  }
  const packages: unknown[] = Array.isArray(settings.packages) ? settings.packages : [];
  const present = packages.some((item) => {
    const source = typeof item === "string" ? item : (item as { source?: unknown } | null)?.source;
    return typeof source === "string" && resolve(dir, expandHome(source)) === PACKAGE_DIR;
  });
  const defaulted =
    !settings.defaultModel && (!settings.defaultProvider || settings.defaultProvider === PROVIDER_ID);
  if (present && !defaulted) return { added: false, defaulted };
  // Object form with no extensions: Buzz loads `pi.durable` from it, while
  // `pi` loads nothing from it, so this command isn't registered twice.
  if (!present) settings.packages = [...packages, { source: PACKAGE_DIR, extensions: [] }];
  if (defaulted) Object.assign(settings, { defaultProvider: PROVIDER_ID, defaultModel: DEFAULT_MODEL });
  const part = `${file}.buzz-bridge-${process.pid}`;
  await writeFile(part, `${JSON.stringify(settings, null, 2)}\n`);
  await rename(part, file);
  return { added: !present, defaulted };
}

export default function (pi: ExtensionAPI) {
  pi.registerCommand("buzz-bridge", {
    description: "Set up the Claude bridge provider for Buzz Pi agents (/buzz-bridge setup)",
    getArgumentCompletions: (prefix) =>
      "setup".startsWith(prefix) ? [{ value: "setup", label: "setup" }] : null,
    handler: async (args, ctx) => {
      if (!["", "setup"].includes(args.trim())) {
        ctx.ui.notify("Usage: /buzz-bridge setup", "warning");
        return;
      }
      const dir = agentDir();
      const lines: string[] = [];
      let ok = true;
      try {
        const { added, defaulted } = await updateSettings(dir);
        lines.push(`${added ? "Added" : "Already in"} packages in ${join(dir, "settings.json")}: ${PACKAGE_DIR}`);
        if (defaulted) lines.push(`Default model set to ${PROVIDER_ID}/${DEFAULT_MODEL}.`);
      } catch (error) {
        ok = false;
        lines.push(`Could not update settings: ${(error as Error).message}`);
      }
      let status: { authMethod?: string } | undefined;
      try {
        const result = await pi.exec("claude", ["auth", "status"], { timeout: 15_000 });
        status = JSON.parse(result.stdout);
      } catch {}
      if (status?.authMethod === "claude.ai") {
        lines.push("Claude login: claude.ai subscription.");
      } else {
        ok = false;
        lines.push(
          status
            ? `Claude login: authMethod is ${JSON.stringify(status.authMethod)}, not "claude.ai". Run \`claude auth login\` with your Pro/Max account.`
            : "Claude login: `claude auth status` failed. Install Claude Code and run `claude auth login`.",
        );
      }
      lines.push("Quit Buzz and open it again, then pick Provider \"Claude bridge\" for a Pi agent.");
      ctx.ui.notify(lines.join("\n"), ok ? "info" : "warning");
    },
  });
}
