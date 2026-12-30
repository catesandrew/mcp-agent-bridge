import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
const lines = (...events: object[]) => events.map((e) => JSON.stringify(e)).join("\n");
const review = { verdict: "APPROVED", issues: [], suggestions: ["RESPONSE-MARKER"] };

let base: string;
let clone: string;
let records: SpawnRecord[];
let logged: string[];

/** What each CLI prints: one good read, one refused read, then the answer. */
function output(bridge: string): string {
  const good = join(clone, "src", "a.ts");
  const bad = "/etc/refused";
  if (bridge === "claude") {
    const use = (id: string, path: string) => ({ type: "tool_use", id, name: "Read", input: { file_path: path } });
    return JSON.stringify([
      { type: "assistant", message: { model: "claude-x", content: [use("1", good), use("2", bad)] } },
      // Claude Code reports its own error replies under this placeholder name.
      { type: "assistant", message: { model: "<synthetic>", content: [] } },
      { type: "user", message: { content: [
        { type: "tool_result", tool_use_id: "1", content: "FILE-CONTENT-MARKER" },
        { type: "tool_result", tool_use_id: "2", is_error: true, content: "denied" },
      ] } },
      { type: "result", result: "RESPONSE-MARKER", session_id: "s", structured_output: review,
        usage: { input_tokens: 10, cache_creation_input_tokens: 2, cache_read_input_tokens: 3, output_tokens: 4 } },
    ]);
  }
  if (bridge === "codex") {
    return lines(
      { type: "item.completed", item: { type: "command_execution", command: `bash -c 'cat src/a.ts ${bad} nope.ts; echo COMMAND-MARKER'`, aggregated_output: "FILE-CONTENT-MARKER", exit_code: 0 } },
      { type: "item.completed", item: { type: "agent_message", text: "thinking" } },
      { type: "item.completed", item: { type: "agent_message", text: JSON.stringify(review) } },
      { type: "turn.completed", usage: { input_tokens: 15, cached_input_tokens: 3, output_tokens: 4 } },
    );
  }
  const start = (id: string, path: string) => ({ type: "tool.execution_start", data: { toolCallId: id, toolName: "view", arguments: { path } } });
  return lines(
    start("0", clone),
    start("1", good),
    start("2", bad),
    { type: "tool.execution_complete", data: { toolCallId: "0", success: true } },
    { type: "tool.execution_complete", data: { toolCallId: "1", success: true, result: { content: "FILE-CONTENT-MARKER" } } },
    { type: "tool.execution_complete", data: { toolCallId: "2", success: false } },
    { type: "assistant.message", data: { model: "gpt-x", content: "RESPONSE-MARKER", outputTokens: 4 } },
    { type: "result", usage: { premiumRequests: 0.33 } },
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  records = [];
  logged = [];
  base = realpathSync(mkdtempSync(join(tmpdir(), "review-log-")));
  clone = join(base, "repos", "clone");
  mkdirSync(join(clone, "src"), { recursive: true });
  writeFileSync(join(clone, "src", "a.ts"), "x");
  for (const name of ["CLAUDE", "CODEX", "COPILOT"]) {
    vi.stubEnv(`${name}_ALLOWED_CWD_ROOTS`, join(base, "repos"));
    vi.stubEnv(`${name}_REVIEW_MODEL`, "asked-model");
  }
  vi.stubEnv("GITHUB_TOKEN", "TOKEN-MARKER");
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    logged.push(String(chunk));
    return true;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

function mockCli(bridge: string, reply: () => string | null) {
  vi.mocked(spawn).mockImplementation(((command: string, args: string[], options: object) =>
    recordingSpawn(records, reply)(command, args, options)) as unknown as typeof spawn);
}

async function call(bridge: string, tool: string, cwd: string) {
  const server = servers[bridge]!();
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  const client = new Client({ name: "t", version: "1" });
  await client.connect(a);
  const text = tool === "ask" ? { question: "PROMPT-MARKER" } : { content: "PROMPT-MARKER" };
  const result = await client.callTool({ name: tool, arguments: { ...text, cwd } }, undefined, { timeout: 2_000_000 });
  await client.close();
  return result;
}

const logRecords = () =>
  logged.filter((l) => l.startsWith("review-log ")).map((l) => JSON.parse(l.slice("review-log ".length)));

const expected: Record<string, object> = {
  claude: {
    models: ["claude-x"],
    files: ["src/a.ts"],
    tokens: { input: 15, cachedInput: 3, output: 4 },
    premiumRequests: null,
    notExposed: ["premiumRequests"],
  },
  codex: {
    models: null,
    files: null,
    filesNamedInCommands: ["src/a.ts"],
    tokens: { input: 15, cachedInput: 3, output: 4 },
    premiumRequests: null,
    notExposed: ["models", "files", "premiumRequests"],
  },
  copilot: {
    models: ["gpt-x"],
    files: ["src/a.ts"],
    tokens: { output: 4 },
    premiumRequests: 0.33,
    notExposed: ["tokens.input"],
  },
};

describe.each(["claude", "codex", "copilot"])("%s review log", (bridge) => {
  it.each(["review", "ask"])("writes one record for %s", async (tool) => {
    mockCli(bridge, () => output(bridge));
    const result = await call(bridge, tool, clone);
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result)).toContain("RESPONSE-MARKER");
    expect(logRecords()).toEqual([
      expect.objectContaining({
        provider: bridge,
        tool,
        requestedModel: "asked-model",
        outcome: "ok",
        durationMs: expect.any(Number),
        ...expected[bridge],
      }),
    ]);
  });

  it("logs no contents, prompts, responses, commands or tokens", async () => {
    mockCli(bridge, () => output(bridge));
    await call(bridge, "review", clone);
    expect(logged.join("")).not.toMatch(/(FILE-CONTENT|PROMPT|RESPONSE|COMMAND|TOKEN)-MARKER/);
    expect(logged.join("").trim().split("\n")).toHaveLength(1);
  });

  it("records a refused call as an error without its message", async () => {
    mockCli(bridge, () => output(bridge));
    await call(bridge, "ask", base);
    expect(logRecords()).toEqual([expect.objectContaining({ outcome: "error" })]);
    expect(logged.join("")).not.toContain(base);
  });

  it("records a timeout", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    mockCli(bridge, () => null);
    const pending = call(bridge, "ask", clone);
    await vi.waitFor(() => expect(records).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(900_000);
    await pending;
    expect(logRecords()).toEqual([expect.objectContaining({ outcome: "timeout" })]);
  });
});
