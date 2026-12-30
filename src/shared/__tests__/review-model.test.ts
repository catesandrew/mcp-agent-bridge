import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordingSpawn, type SpawnRecord } from "./mock-child.js";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

const { spawn } = await import("node:child_process");
const { createClaudeServer } = await import("../../claude/server.js");
const { createCodexServer } = await import("../../codex/server.js");
const { createCopilotServer } = await import("../../copilot/server.js");

const servers: Record<string, () => McpServer> = {
  claude: createClaudeServer,
  codex: createCodexServer,
  copilot: createCopilotServer,
};
const review = { verdict: "APPROVED", issues: [], suggestions: [] };
const replies: Record<string, string> = {
  claude: JSON.stringify({ type: "result", result: "ok", session_id: "s", structured_output: review }),
  codex: JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify(review) } }),
  copilot: JSON.stringify({ type: "assistant.message", data: { content: "ok" } }),
};

let base: string;
let clone: string;
let records: SpawnRecord[];
let logged: string[];
let fail: boolean;

beforeEach(() => {
  vi.clearAllMocks();
  records = [];
  logged = [];
  fail = false;
  base = realpathSync(mkdtempSync(join(tmpdir(), "review-model-")));
  clone = join(base, "repos", "clone");
  mkdirSync(clone, { recursive: true });
  for (const name of ["CLAUDE", "CODEX", "COPILOT"]) {
    vi.stubEnv(`${name}_ALLOWED_CWD_ROOTS`, join(base, "repos"));
    vi.stubEnv(`${name}_REVIEW_MODEL`, "env-model");
  }
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    logged.push(String(chunk));
    return true;
  });
  vi.mocked(spawn).mockImplementation(((command: string, args: string[], options: object) => {
    const proc = recordingSpawn(records, () => (fail ? null : replies[command]!))(command, args, options);
    if (fail) setTimeout(() => proc.emit("close", 1), 5);
    return proc;
  }) as unknown as typeof spawn);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

async function call(bridge: string, args: Record<string, unknown>) {
  const server = servers[bridge]!();
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  const client = new Client({ name: "t", version: "1" });
  await client.connect(a);
  const result = await client.callTool({ name: "review", arguments: { content: "c", cwd: clone, ...args } });
  await client.close();
  return result;
}

const modelsPassed = (args: string[]) =>
  args.flatMap((arg, i) => (arg === "--model" || arg === "-m" ? [args[i + 1]] : []));
/** Arguments with the model and per-call temp paths removed. */
const rest = (args: string[]) =>
  args
    .filter((arg, i) => arg !== "--model" && args[i - 1] !== "--model")
    .map((arg) => arg.replace(/codex-review-\w+/g, "codex-review-X"));
const requested = () =>
  logged.filter((l) => l.startsWith("review-log ")).map((l) => JSON.parse(l.slice(11)).requestedModel);

describe.each(["claude", "codex", "copilot"])("%s review model", (bridge) => {
  it("overrides the environment model, passing --model once", async () => {
    await call(bridge, { model: "vendor/x".replace("/", ".") + "-5:high_1" });
    expect(modelsPassed(records[0]!.args)).toEqual(["vendor.x-5:high_1"]);
    expect(requested()).toEqual(["vendor.x-5:high_1"]);
  });

  it("keeps the environment model when none is given", async () => {
    await call(bridge, {});
    expect(modelsPassed(records[0]!.args)).toEqual(["env-model"]);
    expect(requested()).toEqual(["env-model"]);
  });

  it("changes no other argument", async () => {
    await call(bridge, {});
    await call(bridge, { model: "other-model" });
    expect(rest(records[1]!.args)).toEqual(rest(records[0]!.args));
  });

  it.each(["", "-x", "--yolo", "a b", "a\nb", "model\n", "a=b", "a/b", "x".repeat(65)])(
    "rejects %j",
    async (model) => {
      const result = await call(bridge, { model });
      expect(result.isError).toBe(true);
      expect(spawn).not.toHaveBeenCalled();
    },
  );

  it("names the model when the call fails", async () => {
    fail = true;
    const result = await call(bridge, { model: "no-such-model" });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("no-such-model");
  });
});
