import { spawn } from "node:child_process";
import { resolve, normalize } from "node:path";
import type {
  ChatResult,
  ClaudeJsonOutput,
  ClaudeRunnerOptions,
  ReviewResult,
} from "../shared/types.js";
import { CHAT_JSON_SCHEMA, REVIEW_JSON_SCHEMA, QUICK_ANALYSIS_JSON_SCHEMA } from "../shared/types.js";
import type { QuickAnalysisResult } from "../shared/types.js";
import { readClaudeOutput } from "../shared/review-log.js";
import { runnerTimeoutMs, safePath, withTempDir } from "../shared/confinement.js";

const DEFAULT_ALLOWED_TOOLS = ["Read", "Grep", "Glob", "LS"];

/**
 * Read-only tools inside the working directory, and no user, project or local
 * settings, instructions, hooks, plugins or MCP servers. `--bare` is not used:
 * it stops reading the keychain login.
 */
const CONFINED_ARGS: readonly string[] = [
  "--restricted",
  "--safe-mode",
  "--setting-sources",
  "",
  "--strict-mcp-config",
  "--tools",
  "Read,Grep,Glob",
  "--permission-mode",
  "dontAsk",
  "--permission-prompts",
  "none",
  "--disable-slash-commands",
  "--no-session-persistence",
];

const MAX_OUTPUT_BYTES = 10 * 1024 * 1024; // 10 MB

function getEnvConfig(): ClaudeRunnerOptions {
  return {
    model: process.env["CLAUDE_REVIEW_MODEL"],
    maxTurns: process.env["CLAUDE_REVIEW_MAX_TURNS"]
      ? (Number.isNaN(parseInt(process.env["CLAUDE_REVIEW_MAX_TURNS"], 10))
          ? undefined
          : parseInt(process.env["CLAUDE_REVIEW_MAX_TURNS"], 10))
      : undefined,
    cwd: process.env["CLAUDE_REVIEW_CWD"],
    allowedTools: process.env["CLAUDE_REVIEW_ALLOWED_TOOLS"]
      ? process.env["CLAUDE_REVIEW_ALLOWED_TOOLS"].split(",")
      : undefined,
  };
}

/**
 * Validate that a working directory path falls within the allowed roots.
 *
 * Allowed roots default to `process.cwd()` and can be extended via the
 * colon-separated `CLAUDE_ALLOWED_CWD_ROOTS` env var.
 *
 * @param cwd - Absolute or relative path to validate. `undefined` passes through.
 * @returns The resolved absolute path, or `undefined` if input was `undefined`.
 * @throws {Error} If the resolved path is outside every allowed root.
 *
 * @example
 * ```ts
 * validateCwd("/allowed/project");   // "/allowed/project"
 * validateCwd(undefined);            // undefined
 * validateCwd("/etc/shadow");        // throws Error
 * ```
 */
export function validateCwd(cwd: string | undefined): string | undefined {
  if (!cwd) return undefined;
  const resolved = resolve(normalize(cwd));
  const allowedRoots = (
    process.env["CLAUDE_ALLOWED_CWD_ROOTS"] ?? process.cwd()
  ).split(":");
  const isAllowed = allowedRoots.some((root) =>
    resolved.startsWith(resolve(root)),
  );
  if (!isAllowed) {
    throw new Error(`cwd "${cwd}" is outside allowed directories`);
  }
  return resolved;
}

/**
 * Extract the result entry from claude JSON output, which may be a single
 * object or an array of event objects (when --verbose is used).
 */
function extractResultEntry(parsed: unknown): ClaudeJsonOutput {
  // Array format: find the entry with type === "result"
  if (Array.isArray(parsed)) {
    const resultEntry = parsed.find(
      (entry: unknown) =>
        entry &&
        typeof entry === "object" &&
        "type" in entry &&
        (entry as Record<string, unknown>).type === "result",
    );
    if (
      !resultEntry ||
      typeof resultEntry !== "object" ||
      !("result" in resultEntry)
    ) {
      throw new Error(
        "No result entry found in claude output array",
      );
    }
    return resultEntry as ClaudeJsonOutput;
  }

  // Single object format
  if (
    parsed &&
    typeof parsed === "object" &&
    "result" in parsed &&
    "session_id" in parsed
  ) {
    return parsed as ClaudeJsonOutput;
  }

  throw new Error("Unexpected claude output structure");
}

/**
 * Build a clean process environment for spawning claude subprocesses.
 * - Strips ANTHROPIC_BASE_URL so automated claude -p calls hit Anthropic
 *   directly rather than routing through any interactive session proxy
 *   (e.g. headroom sets ANTHROPIC_BASE_URL=http://127.0.0.1:8787).
 * - Ensures ~/.local/bin is in PATH — the Claude Code CLI moved there in
 *   v2.1+ (previously /opt/homebrew/bin) and may be absent if this server
 *   was started with a minimal or stale PATH.
 */
function buildSpawnEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env["ANTHROPIC_BASE_URL"];

  const home = env["HOME"] ?? "";
  const localBin = `${home}/.local/bin`;
  const pathParts = (env["PATH"] ?? "").split(":");
  if (home && !pathParts.includes(localBin)) {
    env["PATH"] = [localBin, ...pathParts].join(":");
  }

  return env;
}

function buildArgs(options: ClaudeRunnerOptions): string[] {
  const args: string[] = ["-p", "--output-format", "json", "--verbose"];

  if (!options.confined) {
    const permissionMode =
      process.env["CLAUDE_REVIEW_PERMISSION_MODE"] ?? "dontAsk";
    args.push("--permission-mode", permissionMode);
  }

  if (options.model) {
    args.push("--model", options.model);
  }

  if (options.maxTurns !== undefined) {
    args.push("--max-turns", String(options.maxTurns));
  }

  if (options.confined) {
    args.push(...CONFINED_ARGS);
    return args;
  }

  if (options.sessionId) {
    args.push("--resume", options.sessionId);
  }

  const tools =
    options.allowedTools && options.allowedTools.length > 0
      ? options.allowedTools
      : DEFAULT_ALLOWED_TOOLS;
  args.push("--allowedTools", tools.join(","));

  return args;
}

/**
 * Give `run` the options and environment for one child. A confined call runs in
 * the caller's `cwd`, or an empty throwaway directory without one; the
 * `CLAUDE_REVIEW_CWD` default never applies to it.
 */
async function withSpawnContext<T>(
  requested: ClaudeRunnerOptions,
  merged: ClaudeRunnerOptions,
  run: (options: ClaudeRunnerOptions, env: NodeJS.ProcessEnv) => Promise<T>,
): Promise<T> {
  if (!merged.confined) return run(merged, buildSpawnEnv());
  const inDir = async (cwd: string): Promise<T> => {
    const env = Object.fromEntries(
      Object.entries(buildSpawnEnv()).filter(
        ([name]) =>
          !name.startsWith("CLAUDE_CODE_") || /^CLAUDE_CODE_(OAUTH|USE_|SKIP_)/.test(name),
      ),
    );
    const PATH = await safePath(cwd, env["PATH"]);
    return run({ ...merged, cwd }, { ...env, PATH });
  };
  return requested.cwd === undefined
    ? withTempDir("claude-review-", inDir)
    : inDir(requested.cwd);
}

/**
 * Spawn `claude -p` with the given prompt and return the parsed JSON output.
 *
 * Options are merged over environment-based defaults (`CLAUDE_REVIEW_*`).
 * The process is killed after the timeout or if stdout exceeds
 * {@link MAX_OUTPUT_BYTES}.
 *
 * @param prompt - The prompt string passed as the final positional argument.
 * @param options - Override model, max turns, cwd, allowed tools, or session.
 * @returns Parsed {@link ClaudeJsonOutput} envelope from the CLI.
 * @throws {Error} On spawn failure, non-zero exit, timeout, output overflow,
 *   or malformed JSON.
 *
 * @example
 * ```ts
 * const out = await runClaude("Explain this function", { model: "sonnet" });
 * console.log(out.result);
 * ```
 */
export async function runClaude(
  prompt: string,
  options: ClaudeRunnerOptions = {},
): Promise<ClaudeJsonOutput> {
  const envConfig = getEnvConfig();
  const merged: ClaudeRunnerOptions = { ...envConfig, ...options };
  const args = buildArgs(merged);

  return withSpawnContext(options, merged, (context, env) => new Promise<ClaudeJsonOutput>((resolve, reject) => {
    const proc = spawn("claude", args, {
      stdio: ["pipe", "pipe", "pipe"],
      cwd: context.cwd,
      env,
    });

    // Write prompt via stdin — claude -p reads from stdin when no positional arg
    proc.stdin.write(prompt);
    proc.stdin.end();

    let stdout = "";
    let stderr = "";
    let stdoutSize = 0;
    let settled = false;

    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };

    const timeoutMs = runnerTimeoutMs("CLAUDE_REVIEW_TIMEOUT_MS");
    if (context.log) context.log.requestedModel = context.model ?? null;
    const timer = setTimeout(() => {
      settle(() => {
        proc.kill("SIGTERM");
        if (context.log) context.log.outcome = "timeout";
        reject(new Error(`claude process timed out after ${timeoutMs}ms`));
      });
    }, timeoutMs);

    proc.on("error", (err: Error) => {
      settle(() => reject(new Error(`Failed to spawn claude: ${err.message}`)));
    });

    proc.stdout.on("data", (chunk: Buffer) => {
      stdoutSize += chunk.length;
      if (stdoutSize > MAX_OUTPUT_BYTES) {
        settle(() => {
          proc.kill("SIGTERM");
          reject(new Error("claude output exceeded maximum allowed size"));
        });
        return;
      }
      stdout += chunk.toString();
    });

    proc.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    proc.on("close", (code: number | null) => {
      settle(() => {
        if (context.log) readClaudeOutput(context.log, stdout, context.cwd);
        if (code !== 0) {
          const detail = stderr.trim();
          reject(
            new Error(
              `claude exited with code ${code ?? "null"}${detail ? `: ${detail}` : ""}`,
            ),
          );
          return;
        }

        try {
          const parsed: unknown = JSON.parse(stdout);
          resolve(extractResultEntry(parsed));
        } catch (err) {
          reject(
            new Error(
              `Failed to parse claude output as JSON: ${err instanceof Error ? err.message : String(err)}`,
            ),
          );
        }
      });
    });
  }));
}

function isReviewResult(value: unknown): value is ReviewResult {
  return (
    !!value &&
    typeof value === "object" &&
    "verdict" in value &&
    "issues" in value
  );
}

function isQuickAnalysisResult(value: unknown): value is QuickAnalysisResult {
  return (
    !!value &&
    typeof value === "object" &&
    "verdict" in value &&
    "reason" in value
  );
}

function isChatResult(value: unknown): value is ChatResult {
  return (
    !!value &&
    typeof value === "object" &&
    "reply" in value &&
    "toolCalls" in value &&
    Array.isArray((value as ChatResult).toolCalls)
  );
}

const DEFAULT_STRUCTURED_INSTRUCTION =
  "You are a code reviewer. Analyze the following and respond with a structured review.";

/**
 * Shared spawn + `--json-schema` + parse machinery for any `claude -p`
 * call that must return one specific JSON shape. `runClaudeReview`,
 * `runQuickAnalysis`, and `runClaudeChat` are all thin wrappers around this
 * with their own schema, validator, and instruction framing.
 */
function runClaudeStructuredInternal<T>(
  prompt: string,
  schema: object,
  validate: (value: unknown) => value is T,
  invalidMessage: string,
  options: ClaudeRunnerOptions = {},
  instruction: string = DEFAULT_STRUCTURED_INSTRUCTION,
): Promise<T> {
  const envConfig = getEnvConfig();
  const merged: ClaudeRunnerOptions = { ...envConfig, ...options };
  merged.model = merged.model ?? "opus";

  const schemaStr = JSON.stringify(schema);

  const reviewPrompt = `${instruction}

${prompt}`;

  const args = buildArgs(merged);
  args.push("--json-schema", schemaStr);

  return withSpawnContext(options, merged, (context, env) => new Promise<T>((resolve, reject) => {
    const proc = spawn("claude", args, {
      stdio: ["pipe", "pipe", "pipe"],
      cwd: context.cwd,
      env,
    });

    proc.stdin.write(reviewPrompt);
    proc.stdin.end();

    let stdout = "";
    let stderr = "";
    let stdoutSize = 0;
    let settled = false;

    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };

    const timeoutMs = runnerTimeoutMs("CLAUDE_REVIEW_TIMEOUT_MS");
    if (context.log) context.log.requestedModel = context.model ?? null;
    const timer = setTimeout(() => {
      settle(() => {
        proc.kill("SIGTERM");
        if (context.log) context.log.outcome = "timeout";
        reject(new Error(`claude process timed out after ${timeoutMs}ms`));
      });
    }, timeoutMs);

    proc.on("error", (err: Error) => {
      settle(() => reject(new Error(`Failed to spawn claude: ${err.message}`)));
    });

    proc.stdout.on("data", (chunk: Buffer) => {
      stdoutSize += chunk.length;
      if (stdoutSize > MAX_OUTPUT_BYTES) {
        settle(() => {
          proc.kill("SIGTERM");
          reject(new Error("claude output exceeded maximum allowed size"));
        });
        return;
      }
      stdout += chunk.toString();
    });

    proc.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    proc.on("close", (code: number | null) => {
      settle(() => {
        if (context.log) readClaudeOutput(context.log, stdout, context.cwd);
        if (code !== 0) {
          const detail = stderr.trim();
          reject(
            new Error(
              `claude exited with code ${code ?? "null"}${detail ? `: ${detail}` : ""}`,
            ),
          );
          return;
        }

        try {
          const parsed: unknown = JSON.parse(stdout);
          const output = extractResultEntry(parsed);

          // --json-schema puts the result in structured_output, not result
          let value: unknown;
          if (output.structured_output !== undefined) {
            value = output.structured_output;
          } else if (output.result) {
            value = JSON.parse(output.result);
          } else {
            throw new Error("No structured content in claude output");
          }

          if (!validate(value)) {
            throw new Error(invalidMessage);
          }
          resolve(value);
        } catch (err) {
          reject(
            new Error(
              `Failed to parse structured output: ${err instanceof Error ? err.message : String(err)}`,
            ),
          );
        }
      });
    });
  }));
}

/**
 * Run a schema-constrained `claude -p --json-schema` call and return the parsed
 * structured output.
 *
 * This is the generic structured-output path shared by every tool that needs a
 * schema-constrained response (code review, failure analysis, ...). The prompt
 * is passed through verbatim — callers supply any system/role framing.
 *
 * @param prompt - The full prompt to send (framing included by the caller).
 * @param schema - JSON Schema passed to `--json-schema` to constrain output.
 * @param options - Override model, max turns, cwd, or allowed tools.
 * @returns The parsed structured output, typed as `T`.
 * @throws {Error} On spawn failure, non-zero exit, timeout, output overflow,
 *   or if no structured content is present.
 */
export async function runClaudeStructured<T>(
  prompt: string,
  schema: object,
  options: ClaudeRunnerOptions = {},
): Promise<T> {
  // Use a generic validator that always returns true
  const genericValidator = (_value: unknown): _value is T => true;
  return runClaudeStructuredInternal(
    prompt,
    schema,
    genericValidator,
    "Failed to parse structured output",
    options,
  );
}

export async function runClaudeReview(
  prompt: string,
  options: ClaudeRunnerOptions = {},
): Promise<ReviewResult> {
  return runClaudeStructuredInternal(
    prompt,
    REVIEW_JSON_SCHEMA,
    isReviewResult,
    "Review result missing required fields",
    options,
  );
}

/**
 * Run a lightweight, non-agentic triage over a stale PR review via
 * `claude -p --json-schema`, constrained to {@link QuickAnalysisResult}.
 * Unlike {@link runClaudeReview}, this does not re-read the diff — it is
 * meant to be cheap enough to run over dozens of PRs in one batch.
 *
 * @example
 * ```ts
 * const { verdict, reason } = await runQuickAnalysis("This PR has had no activity in 9 days...");
 * ```
 */
export async function runQuickAnalysis(
  prompt: string,
  options: ClaudeRunnerOptions = {},
): Promise<QuickAnalysisResult> {
  return runClaudeStructuredInternal(
    prompt,
    QUICK_ANALYSIS_JSON_SCHEMA,
    isQuickAnalysisResult,
    "Quick analysis result missing required fields",
    options,
  );
}

/**
 * Run one turn of an interactive chat via `claude -p --json-schema`,
 * constrained to {@link ChatResult}. The caller is responsible for
 * assembling `prompt` from system instructions, available tool
 * descriptions, conversation history, and the user's latest message —
 * this bridge has no notion of multi-turn state and never executes a
 * proposed tool call itself.
 *
 * @example
 * ```ts
 * const { reply, toolCalls } = await runClaudeChat(assembledPrompt);
 * ```
 */
export async function runClaudeChat(
  prompt: string,
  options: ClaudeRunnerOptions = {},
): Promise<ChatResult> {
  return runClaudeStructuredInternal(
    prompt,
    CHAT_JSON_SCHEMA,
    isChatResult,
    "Chat result missing required fields",
    options,
    "You are an assistant embedded in a PR review tool. Respond to the latest message using the supplied context and conversation history. If the user's request maps to one of the described tools, propose it in toolCalls instead of just describing it in prose; otherwise return an empty toolCalls array.",
  );
}
