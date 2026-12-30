import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

const { spawn } = await import("node:child_process");
const { createCopilotServer } = await import("../server.js");

interface SpawnOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

const reply = JSON.stringify({
  type: "assistant.message",
  data: { content: '{"verdict":"APPROVED","issues":[],"suggestions":[]}' },
});

/** Records whether the isolated home existed while the child was running. */
let homeExistedAtSpawn = false;

function mockSpawn(exitCode = 0): void {
  vi.mocked(spawn).mockImplementation(((_cmd: string, _args: string[], options?: SpawnOptions) => {
    const home = options?.env?.["COPILOT_HOME"];
    homeExistedAtSpawn = home !== undefined && existsSync(home);
    const proc = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    });
    process.nextTick(() => {
      proc.stdout.end(reply);
      setTimeout(() => proc.emit("close", exitCode), 5);
    });
    return proc;
  }) as unknown as typeof spawn);
}

describe("Copilot review with cwd", () => {
  let base: string;
  let root: string;
  let clone: string;
  let client: Client;

  beforeEach(async () => {
    vi.clearAllMocks();
    mockSpawn();
    base = realpathSync(mkdtempSync(join(tmpdir(), "copilot-cwd-test-")));
    root = join(base, "repos");
    clone = join(root, "clone");
    mkdirSync(clone, { recursive: true });
    vi.stubEnv("COPILOT_ALLOWED_CWD_ROOTS", root);

    const server = createCopilotServer();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    client = new Client({ name: "test-client", version: "1.0.0" });
    await client.connect(clientTransport);
  });

  afterEach(async () => {
    await client.close();
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  const review = (cwd?: string) =>
    client.callTool({
      name: "review",
      arguments: { content: "review this", ...(cwd ? { cwd } : {}) },
    });

  const spawned = () => {
    const call = vi.mocked(spawn).mock.calls[0] as unknown as [string, string[], SpawnOptions];
    return { args: call[1], options: call[2] };
  };

  it("runs copilot inside the given directory", async () => {
    await review(clone);
    expect(spawned().options.cwd).toBe(clone);
  });

  it("exposes only view and glob, and grants nothing", async () => {
    await review(clone);
    const { args } = spawned();
    const start = args.indexOf("--available-tools");
    expect(args.slice(start + 1, start + 4)).toEqual(["view", "glob", "--disable-builtin-mcps"]);
    expect(args).toContain("--no-custom-instructions");
    expect(args).toContain("--disallow-temp-dir");
    expect(args.filter((a) => /^--(allow|add-dir|yolo|trust|assisted)/.test(a))).toEqual([]);
  });

  it("uses a throwaway COPILOT_HOME and drops permission env vars", async () => {
    vi.stubEnv("COPILOT_ALLOW_ALL", "true");
    vi.stubEnv("COPILOT_ASSISTED_APPROVAL", "true");
    vi.stubEnv("COPILOT_HOME", "/somewhere/real");
    vi.stubEnv("COPILOT_GITHUB_TOKEN", "test-token");

    await review(clone);
    const env = spawned().options.env!;
    expect(env["COPILOT_ALLOW_ALL"]).toBeUndefined();
    expect(env["COPILOT_ASSISTED_APPROVAL"]).toBeUndefined();
    expect(env["COPILOT_HOME"]).not.toBe("/somewhere/real");
    expect(env["COPILOT_GITHUB_TOKEN"]).toBe("test-token");
    expect(homeExistedAtSpawn).toBe(true);
    expect(existsSync(env["COPILOT_HOME"]!)).toBe(false);
  });

  it("removes the throwaway home when copilot fails", async () => {
    mockSpawn(1);
    const result = await review(clone);
    expect(result.isError).toBe(true);
    expect(existsSync(spawned().options.env!["COPILOT_HOME"]!)).toBe(false);
  });

  it.each([
    ["outside the roots", () => base],
    ["a sibling sharing the root prefix", () => {
      const sibling = `${root}-evil`;
      mkdirSync(sibling);
      return sibling;
    }],
    ["a symlink escaping the roots", () => {
      const link = join(root, "escape");
      symlinkSync(base, link);
      return link;
    }],
    ["a missing directory", () => join(root, "nope")],
  ])("rejects cwd that is %s", async (_label, makeCwd) => {
    const result = await review(makeCwd());
    expect(result.isError).toBe(true);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("falls back to CLAUDE_ALLOWED_CWD_ROOTS", async () => {
    vi.stubEnv("COPILOT_ALLOWED_CWD_ROOTS", undefined);
    vi.stubEnv("CLAUDE_ALLOWED_CWD_ROOTS", root);
    await review(clone);
    expect(spawned().options.cwd).toBe(clone);
  });

  it("drops relative and clone-local PATH entries", async () => {
    const inside = join(clone, "bin");
    const safe = join(base, "safe-bin");
    mkdirSync(inside);
    mkdirSync(safe);
    const link = join(base, "link-into-clone");
    symlinkSync(inside, link);
    vi.stubEnv("PATH", ["./bin", "node_modules/.bin", "", ".", clone, inside, link, safe].join(delimiter));

    await review(clone);
    expect(spawned().options.env!["PATH"]).toBe(safe);
  });

  it("drops GITHUB_COPILOT_* overrides", async () => {
    vi.stubEnv("GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS", "true");
    vi.stubEnv("GITHUB_COPILOT_PROMPT_MODE_WORKSPACE_MCP", "true");

    await review(clone);
    const names = Object.keys(spawned().options.env!);
    expect(names.filter((n) => n.startsWith("GITHUB_COPILOT_"))).toEqual([]);
  });

  it("rejects an empty cwd instead of running unsandboxed", async () => {
    const result = await client.callTool({
      name: "review",
      arguments: { content: "review this", cwd: "" },
    });
    expect(result.isError).toBe(true);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("never treats the filesystem root as an allowed root", async () => {
    vi.stubEnv("COPILOT_ALLOWED_CWD_ROOTS", "/");
    const result = await review("/");
    expect(result.isError).toBe(true);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("leaves calls without cwd unchanged", async () => {
    await review();
    const { args, options } = spawned();
    expect(args).not.toContain("--available-tools");
    expect(options.cwd).toBeUndefined();
    expect(options.env).toBeUndefined();
  });
});
