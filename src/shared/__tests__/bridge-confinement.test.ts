import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { recordingSpawn, type SpawnRecord } from "./mock-child.js";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

const { spawn } = await import("node:child_process");
const { createClaudeServer } = await import("../../claude/server.js");
const { createCodexServer } = await import("../../codex/server.js");
const { createCopilotServer } = await import("../../copilot/server.js");
const { confinedArgs } = await import("../../codex/confinement.js");

const review = { verdict: "APPROVED", issues: [], suggestions: [] };
const replies: Record<string, string> = {
  claude: JSON.stringify({ type: "result", result: "ok", session_id: "s", structured_output: review }),
  codex: JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify(review) } }),
  copilot: JSON.stringify({ type: "assistant.message", data: { content: "ok" } }),
};
const servers: Record<string, () => McpServer> = {
  claude: createClaudeServer,
  codex: createCodexServer,
  copilot: createCopilotServer,
};

let base: string;
let clone: string;
let records: SpawnRecord[];
let hang = false;

beforeEach(() => {
  vi.clearAllMocks();
  records = [];
  hang = false;
  base = realpathSync(mkdtempSync(join(tmpdir(), "bridge-confinement-")));
  clone = join(base, "repos", "clone");
  mkdirSync(clone, { recursive: true });
  for (const name of ["CLAUDE", "CODEX", "COPILOT"]) {
    vi.stubEnv(`${name}_ALLOWED_CWD_ROOTS`, join(base, "repos"));
  }
  vi.mocked(spawn).mockImplementation(((command: string, args: string[], options: object) =>
    recordingSpawn(records, () => (hang ? null : replies[command]!))(command, args, options)) as unknown as typeof spawn);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

async function call(bridge: string, tool: string, cwd?: string) {
  const server = servers[bridge]!();
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  const client = new Client({ name: "t", version: "1" });
  await client.connect(a);
  const text = tool === "ask" ? { question: "q" } : { content: "c" };
  // Longer than the runner timeout, so the runner is what gives up.
  const result = await client.callTool(
    { name: tool, arguments: { ...text, ...(cwd === undefined ? {} : { cwd }) } },
    undefined,
    { timeout: 2_000_000 },
  );
  await client.close();
  return result;
}

const markers: Record<string, string[]> = {
  claude: ["--restricted", "--safe-mode", "--strict-mcp-config", "--no-session-persistence"],
  codex: ["--ephemeral", "--ignore-user-config", "--ignore-rules", "-C", "shell_snapshot"],
  copilot: ["--available-tools", "--disable-builtin-mcps", "--no-custom-instructions"],
};

describe.each(["claude", "codex", "copilot"])("%s bridge", (bridge) => {
  describe.each(["review", "ask"])("%s", (tool) => {
    it("is confined inside the given cwd", async () => {
      const result = await call(bridge, tool, clone);
      expect(result.isError).toBeFalsy();
      expect(records[0]!.args).toEqual(expect.arrayContaining(markers[bridge]!));
      const { args, options } = records[0]!;
      if (bridge !== "codex") {
        expect(options.cwd).toBe(clone);
        return;
      }
      // Codex loads skills from its working directory, so it never starts in the clone.
      expect(options.cwd).not.toBe(clone);
      expect(args[args.indexOf("-C") + 1]).toBe(options.cwd);
      expect(args.find((a) => a.startsWith("permissions.confined.filesystem="))).toContain(`${JSON.stringify(clone)}="read"`);
      expect(options.env!["HOME"]).not.toBe(process.env["HOME"]);
      expect(records[0]!.stdin).toContain(clone);
    });

    it("is confined in an empty throwaway directory without cwd", async () => {
      await call(bridge, tool);
      const { args, options } = records[0]!;
      expect(args).toEqual(expect.arrayContaining(markers[bridge]!));
      expect(options.cwd).toContain(`${bridge}-review-`);
      expect(existsSync(options.cwd!)).toBe(false);
    });

    it("refuses a cwd outside the roots", async () => {
      const result = await call(bridge, tool, base);
      expect(result.isError).toBe(true);
      expect(spawn).not.toHaveBeenCalled();
    });

    it("does not let a relative PATH entry pick the binary", async () => {
      vi.stubEnv("PATH", ["./bin", base].join(delimiter));
      await call(bridge, tool, clone);
      expect(records[0]!.options.env!["PATH"]!.split(delimiter)).not.toContain("./bin");
    });
  });

  it("kills a hung runner at 900s, not before 600s", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    hang = true;
    const pending = call(bridge, "ask");
    await vi.waitFor(() => expect(records).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(600_000);
    expect(records[0]!.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(records[0]!.kill).toHaveBeenCalled();
    expect((await pending).isError).toBe(true);
  });
});

describe("claude confinement", () => {
  it("grants read tools only and ignores permissive env settings", async () => {
    vi.stubEnv("CLAUDE_REVIEW_ALLOWED_TOOLS", "Bash,Write");
    vi.stubEnv("CLAUDE_REVIEW_PERMISSION_MODE", "bypassPermissions");
    vi.stubEnv("CLAUDE_REVIEW_CWD", base);
    await call("claude", "ask");
    const { args, options } = records[0]!;
    expect(args[args.indexOf("--tools") + 1]).toBe("Read,Grep,Glob");
    expect(args[args.indexOf("--permission-mode") + 1]).toBe("dontAsk");
    expect(args).not.toContain("--allowedTools");
    expect(args).not.toContain("Bash,Write");
    expect(options.cwd).not.toBe(base);
  });
});

describe("copilot confinement", () => {
  it("offers view only, because glob lists names through symlinks", async () => {
    await call("copilot", "review", clone);
    const { args } = records[0]!;
    expect(args[args.indexOf("--available-tools") + 1]).toBe("view");
    expect(args).not.toContain("glob");
  });
});

describe("codex confinement", () => {
  const filesystem = (args: string[]) => args.find((a) => a.startsWith("permissions.confined.filesystem="))!;

  it("grants a Homebrew shell's directories and no writes", () => {
    const value = filesystem(confinedArgs({ workDir: base, shell: "/opt/homebrew/bin/bash", exists: () => true }));
    expect(value).toContain('"/opt/homebrew/bin"="read"');
    expect(value).not.toContain('"write"');
  });

  it("adds no grant for a system shell", () => {
    expect(filesystem(confinedArgs({ workDir: base, shell: "/bin/bash", exists: () => true }))).not.toContain("/opt/");
  });

  it("denies /var/tmp, which :minimal otherwise leaves writable", () => {
    const value = filesystem(confinedArgs({ workDir: base, shell: "/bin/bash" }));
    expect(value).toContain(`${JSON.stringify(realpathSync("/var/tmp"))}="deny"`);
  });

  it("never passes --sandbox, which would override the profile", () => {
    const args = confinedArgs({ workDir: base, shell: "/bin/bash", exists: () => true });
    expect(args).not.toContain("--sandbox");
    expect(args).toContain("permissions.confined.network.enabled=false");
  });

  it("gives each call its own CODEX_HOME holding only auth.json", async () => {
    const real = join(base, "codex-home");
    mkdirSync(real);
    writeFileSync(join(real, "auth.json"), "{}");
    writeFileSync(join(real, "config.toml"), "");
    vi.stubEnv("CODEX_HOME", real);
    const seen: string[][] = [];
    vi.mocked(spawn).mockImplementation(((command: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
      seen.push([options.env["CODEX_HOME"]!, ...readdirSync(options.env["CODEX_HOME"]!)]);
      return recordingSpawn(records, () => replies["codex"]!)(command, args, options);
    }) as unknown as typeof spawn);

    await Promise.all([call("codex", "ask"), call("codex", "ask")]);
    expect(seen.map((s) => s.slice(1))).toEqual([["auth.json"], ["auth.json"]]);
    expect(seen[0]![0]).not.toBe(seen[1]![0]);
    expect(seen.map((s) => existsSync(s[0]!))).toEqual([false, false]);
    expect(existsSync(join(real, "auth.json"))).toBe(true);
  });

  it("does not load the user's review instructions", async () => {
    const agent = join(base, "agent.toml");
    writeFileSync(agent, 'developer_instructions = """USER-MARKER"""\n');
    vi.stubEnv("CODEX_REVIEW_AGENT_PATH", agent);
    await call("codex", "review", clone);
    expect(records[0]!.stdin).toContain("Review the following");
    expect(records[0]!.stdin).not.toContain("USER-MARKER");
  });
});
