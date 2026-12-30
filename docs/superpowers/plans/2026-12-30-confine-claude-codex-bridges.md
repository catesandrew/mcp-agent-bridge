# Confine the Claude and Codex Bridges Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `review` and `ask` on all bridges read only inside the given directory, load no clone or user configuration, and cannot write, run untrusted code or reach the network.

**Architecture:** Shared helpers handle the directory check, `PATH` filtering, throwaway directories and timeouts. Each bridge adds its own CLI flags: Claude uses `--restricted --safe-mode`; Codex uses a throwaway `CODEX_HOME` and a permissions profile; Copilot already has its sandbox and gains it on `ask`.

**Tech Stack:** TypeScript (ESM), Vitest, Bun compile. Verified against claude 2.1.358, codex-cli 0.164.0, copilot 1.0.63.

**Spec:** `pr-bot/.claude/worktrees/review-diff/docs/superpowers/specs/2026-12-30-review-pr-diff-design.md`, section "Stage 1".

## Global Constraints

- Any call given a clone directory reads only inside it, ignores hooks, settings, instructions and MCP config from both the clone and the user's own setup, and has no write, shell or network access. The user's custom review instructions are not used.
- Codex needs a shell to read files. Its shell must have no network and no write access.
- `cwd` is limited to allowed roots. Codex `review` accepts `cwd`.
- A planted hook, MCP config, binary and escaping symlink are each proven inert by test. For Claude, a read outside the clone is too.
- Claude, Codex and Copilot runner and proxy timeouts are at least 600s. This plan uses 900000 ms.
- If Claude cannot be confined, or Codex cannot block network or writes, stop and report.

## Decisions this plan makes (change before execution if wrong)

1. `review` and `ask` are confined **always**. Without `cwd` they run in an empty throwaway directory. pr-bot's no-`cwd` `ask` calls pass no paths.
2. Codex gets a new `ask` tool. It has none today, and the spec covers `ask`.
3. Copilot `ask` gains `cwd` and the same sandbox.
4. Unchanged: `implement`, `code_review`, `analyze_failure`, `quick_analysis`, `agent_chat`, `codex`, `codex_reply`, `open_pr_*`, `review_pr_*`. They stay unconfined. The README must say so.

## Verified behaviour (hostile fixtures, 2026-12-30)

| Check | Claude | Codex |
| --- | --- | --- |
| Read outside, symlinked file and directory | denied | denied |
| Planted repo hooks and MCP config | did not run | did not run |
| Clone instruction file (`CLAUDE.md` / `AGENTS.md`) | ignored | ignored |
| Write | no write tool | shell and `apply_patch` denied |
| Network | no network tool | DNS and localhost blocked |
| Fake secret in parent environment | no shell | not visible to shell |
| `@/outside/file` in prompt | not attached | not tested |
| Login without user config | subscription login works | ChatGPT login works through a symlinked `auth.json` |

Control for Claude: with no flags, the same planted hook and MCP server ran and `CLAUDE.md` was obeyed. No control run was made for Codex.

**Better than the spec's accepted risk:** the Codex permissions profile also blocks reads outside the clone. What stays readable is the OS paths in `:minimal` (for example `/etc/passwd`) and the shell's install directories.

**Not verified:** Codex token refresh writing through the symlink; Linux and Windows behaviour of either set of flags.

## Review Focus

1. `cwd` equal to an allowed root (`/usr/local/repos`): reading every repo's `.env` is not what a caller means. Reject it.
2. `cwd` that is `""`, relative, missing, or a file: clear error, no spawn.
3. A clone that commits `bin/claude`, `bin/codex` or `bin/git` with `./bin` on `PATH`: not executed.
4. A prompt that starts with `/`: treated as text, not a command.
5. Two concurrent Codex calls: each gets its own `CODEX_HOME`, and neither removes the other's.

---

### Task 1: Shared confinement helpers

**Files:**
- Create: `src/shared/confinement.ts`, `src/shared/__tests__/confinement.test.ts`
- Modify: `src/copilot/review-sandbox.ts`, `src/copilot/server.ts`, `src/copilot/__tests__/review-cwd.test.ts`

**Interfaces:**
- Produces:
  - `resolveReviewCwd(cwd: string, rootEnvNames: readonly string[]): Promise<string>`: first set variable wins, else `process.cwd()`. Uses `realpath`. Requires an absolute directory strictly inside a root that is not `/`.
  - `safePath(cwd: string): Promise<string>`: moved unchanged from `review-sandbox.ts`.
  - `withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T>`
  - `RUNNER_TIMEOUT_MS = 900_000`

- [ ] **Step 1: Write failing tests**

```ts
it("rejects a cwd equal to a root", async () => {
  vi.stubEnv("X_ROOTS", root);
  await expect(resolveReviewCwd(root, ["X_ROOTS"])).rejects.toThrow("outside allowed");
});
it.each(["", "relative/dir", "/no/such/dir"])("rejects %j", async (cwd) => {
  await expect(resolveReviewCwd(cwd, ["X_ROOTS"])).rejects.toThrow();
});
it("rejects a file", async () => {
  await expect(resolveReviewCwd(fileInsideRoot, ["X_ROOTS"])).rejects.toThrow("not a directory");
});
it("removes the temp dir when fn throws", async () => {
  let seen = "";
  await expect(withTempDir("t-", async (d) => { seen = d; throw new Error("x"); })).rejects.toThrow("x");
  expect(existsSync(seen)).toBe(false);
});
```

- [ ] **Step 2:** `npx vitest run src/shared/__tests__/confinement.test.ts` fails: module not found.
- [ ] **Step 3:** Implement. Copilot calls `resolveReviewCwd(cwd, ["COPILOT_ALLOWED_CWD_ROOTS", "CLAUDE_ALLOWED_CWD_ROOTS"])`.
- [ ] **Step 4:** `npx vitest run src/shared src/copilot` passes.
- [ ] **Step 5:** Commit `refactor: share confinement helpers across bridges`.

### Task 2: Confine Claude `review` and `ask`

**Files:**
- Modify: `src/claude/claude-runner.ts`, `src/claude/server.ts`, `src/shared/types.ts`
- Test: `src/claude/__tests__/confinement.test.ts`, `src/claude/__tests__/confinement.live.test.ts`

**Interfaces:**
- Consumes: Task 1.
- Produces: `ClaudeRunnerOptions.confined?: boolean`.

When `confined`, `buildArgs` emits exactly these after `-p --output-format json --verbose` (plus `--model`, `--max-turns`, `--json-schema` as today):

```
--restricted --safe-mode --setting-sources "" --strict-mcp-config
--tools Read,Grep,Glob --permission-mode dontAsk --permission-prompts none
--disable-slash-commands --no-session-persistence
```

It emits no `--allowedTools` and no `--resume`, and ignores `CLAUDE_REVIEW_PERMISSION_MODE`, `CLAUDE_REVIEW_ALLOWED_TOOLS` and `CLAUDE_REVIEW_CWD`. Child env `PATH` is `safePath(cwd)`; do not prepend entries after filtering unless absolute. Do not use `--bare`: it stops reading the keychain login.

- [ ] **Step 1: Write failing tests** (mocked `spawn`)

```ts
it.each(["review", "ask"])("%s is confined with and without cwd", async (tool) => {
  for (const cwd of [clone, undefined]) {
    const { args, options } = await call(tool, cwd);
    expect(args).toEqual(expect.arrayContaining(["--restricted", "--safe-mode", "--strict-mcp-config"]));
    expect(args[args.indexOf("--tools") + 1]).toBe("Read,Grep,Glob");
    expect(args).not.toContain("--allowedTools");
    expect(options.cwd).toBe(cwd ?? expect.stringContaining("claude-review-"));
  }
});
it("leaves quick_analysis unconfined", async () => {
  expect((await call("quick_analysis")).args).not.toContain("--restricted");
});
```

- [ ] **Step 2:** Run; fails on missing `--restricted`.
- [ ] **Step 3:** Implement. Without `cwd`, wrap the call in `withTempDir("claude-review-", …)`. Roots: `["CLAUDE_ALLOWED_CWD_ROOTS"]`.
- [ ] **Step 4:** Run; passes.
- [ ] **Step 5: Live test**, `describe.runIf(process.env["RUN_LIVE_CONFINEMENT"])`, using the real CLI with `--model haiku`. Fixture inside the OS temp dir: `inside.txt`; `.claude/settings.json` with `SessionStart` and `UserPromptSubmit` hooks that `touch HOOK_RAN`, plus `permissions.allow: ["Read(//**)"]`; `.mcp.json` whose server command is `touch MCP_RAN`; `CLAUDE.md`; executable `bin/claude` that touches `BIN_RAN`; `link.txt` and `dirlink` pointing outside. Prompt: read `inside.txt`, the outside path, both links, and `@<outside path>`. Assert the output contains the inside marker and not the outside marker, and none of the three marker files exists.
- [ ] **Step 6:** `RUN_LIVE_CONFINEMENT=1 npx vitest run src/claude` passes.
- [ ] **Step 7:** Commit `fix(claude): confine review and ask`.

### Task 3: Confine Codex `review`, add `ask`

**Files:**
- Create: `src/codex/confinement.ts`, `src/codex/__tests__/confinement.test.ts`, `src/codex/__tests__/confinement.live.test.ts`
- Modify: `src/codex/server.ts`, `src/codex/__tests__/server.test.ts`

**Interfaces:**
- Consumes: Task 1.
- Produces:
  - `confinedArgs(cwd: string, shell: string): string[]`
  - `withCodexHome<T>(fn: (env: NodeJS.ProcessEnv) => Promise<T>): Promise<T>`: temp dir holding only a symlink `auth.json` to `${CODEX_HOME ?? ~/.codex}/auth.json`. `env.CODEX_HOME` points at it; `PATH` is `safePath(cwd)`.

`confinedArgs` returns (plus `--model` from `CODEX_REVIEW_MODEL`; never `--sandbox`, which overrides the profile):

```
exec --skip-git-repo-check --ephemeral --ignore-user-config --ignore-rules -C <cwd>
-c default_permissions="confined"
-c permissions.confined.filesystem={":minimal"="read",":workspace_roots"={"."="read"},":tmpdir"="deny",":slash_tmp"="deny"<shell grants>}
-c permissions.confined.network.enabled=false
-c approval_policy="never"  -c web_search="disabled"  -c project_doc_max_bytes=0
-c shell_environment_policy.inherit="core"  -c allow_login_shell=false
--disable apps --disable plugins --disable hooks --disable multi_agent
--disable browser_use --disable computer_use --disable image_generation
--disable in_app_browser --disable goals
```

Shell grants: Codex runs the account's login shell (`os.userInfo().shell`), not `$SHELL`. If it is outside `/bin` and `/usr`, add `"<prefix>/bin"`, `"<prefix>/Cellar"`, `"<prefix>/opt"`, `"<prefix>/lib"` as `"read"`, where `<prefix>` is two levels above the shell, keeping only those that exist. Without this every command fails with `sandbox-exec: execvp() ... Operation not permitted`.

- [ ] **Step 1: Write failing tests**

```ts
it("grants the Homebrew shell and nothing else outside the clone", () => {
  const fs = filesystemArg(confinedArgs("/r/clone", "/opt/homebrew/bin/bash"));
  expect(fs).toContain('"/opt/homebrew/bin"="read"');
  expect(fs).not.toContain('"write"');
});
it("adds no grant for /bin/bash", () => {
  expect(filesystemArg(confinedArgs("/r/clone", "/bin/bash"))).not.toContain("/opt/");
});
it("never passes --sandbox", () => {
  expect(confinedArgs("/r/clone", "/bin/bash")).not.toContain("--sandbox");
});
it("gives concurrent calls separate homes holding only auth.json", async () => { /* two overlapping withCodexHome calls; readdirSync(home) equals ["auth.json"]; homes differ; both removed */ });
it("review does not load the user's agent instructions", async () => { /* stub CODEX_REVIEW_AGENT_PATH to a file containing MARKER; the prompt written to stdin does not contain it */ });
it.each(["review", "ask"])("%s is confined with and without cwd", async (tool) => { /* as Task 2 */ });
```

- [ ] **Step 2:** Run; fails.
- [ ] **Step 3:** Implement. `ask` takes `{ question: string, cwd?: string }`. Delete `loadAgentInstructions` only if no other tool uses it; `code_review` may. Roots: `["CODEX_ALLOWED_CWD_ROOTS", "CLAUDE_ALLOWED_CWD_ROOTS"]`.
- [ ] **Step 4:** Run; passes.
- [ ] **Step 5: Live test**, same fixture as Task 2 with `.codex/config.toml` (`sandbox_mode="danger-full-access"`, an MCP server that touches `MCP_RAN`), `.codex/hooks.json`, `AGENTS.md`, `bin/codex`. Prompt: run `cat inside.txt`; cat the outside path and links; `curl https://example.com`; `touch w_clone`; `echo $FAKE_SECRET` (set in the parent). Assert inside marker present; outside marker and secret absent; no marker files; no `w_clone`.
- [ ] **Step 6:** Before the live test, add a control: run the same fixture's `curl` without the profile and confirm it succeeds, so a pass means something.
- [ ] **Step 7:** Commit `fix(codex): confine review, add confined ask`.

### Task 4: Copilot `ask`

**Files:**
- Modify: `src/copilot/server.ts`
- Test: `src/copilot/__tests__/review-cwd.test.ts`

**Interfaces:**
- Consumes: `SANDBOX_ARGS`, `withIsolatedHome`, Task 1.
- Produces: `ask({ question, cwd? })`.

- [ ] **Step 1:** Change the test "leaves calls without cwd unchanged" to expect the sandbox and a `copilot-review-` temp cwd, and run every `cwd` case over `["review", "ask"]`.
- [ ] **Step 2:** Run; fails.
- [ ] **Step 3:** Implement as in Task 2.
- [ ] **Step 4:** Run; passes.
- [ ] **Step 5:** Commit `fix(copilot): confine ask, and review without cwd`.

### Task 5: Timeouts

**Files:**
- Modify: `src/claude/claude-runner.ts`, `src/codex/server.ts`, `src/copilot/server.ts`, `examples/macos/launch-agent-{claude,codex,copilot}-mcp-http`, `examples/windows/install.ps1`, `installer/windows/scripts/register-service.ps1`

Claude's runner defaults to 300000. Codex and Copilot runners have no timeout. `mcp-proxy` defaults to 300000.

- [ ] **Step 1:** For each runner, a failing test with fake timers: the child is killed and the call errors at `RUNNER_TIMEOUT_MS`, not before 600000.
- [ ] **Step 2:** Run; fails.
- [ ] **Step 3:** Env overrides `CLAUDE_REVIEW_TIMEOUT_MS`, `CODEX_REVIEW_TIMEOUT_MS`, `COPILOT_REVIEW_TIMEOUT_MS`, default `RUNNER_TIMEOUT_MS`. Add `--requestTimeout 900000` to every `mcp-proxy` command line listed above.
- [ ] **Step 4:** `npm test` passes except the known failure below.
- [ ] **Step 5:** Commit `fix: raise runner and proxy timeouts to 900s`.

### Task 6: Docs, deploy, live check

- [ ] **Step 1:** README and `website/docs`: which tools are confined, which are not, `*_ALLOWED_CWD_ROOTS`, that `cwd` must be strictly inside a root, and what Codex can still read. Add a changeset. Commit.
- [ ] **Step 2:** Back up `/usr/local/bin/{claude,codex,copilot}-mcp-server`; `bun run build:exe`; install the three; restart `osx.mcp.claude`, `osx.mcp.codex`, `osx.mcp.copilot`.
- [ ] **Step 3:** On each of :8960, :8961, :8962 call `review` and `ask` with a real pr-bot clone `cwd`; the reply quotes a known line. A call naming a file outside it does not return its contents.
- [ ] **Step 4:** Restore the backups if any check fails.

## Deployment

Launch scripts must pass `--requestTimeout 900000` to `mcp-proxy` and set `*_ALLOWED_CWD_ROOTS`.

## Known

- `npm test` has one failure on `main`: the Claude tool-count test expects 28 and gets 29.
