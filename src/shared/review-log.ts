/**
 * One log record per `review` or `ask` call, written to stderr.
 *
 * A record holds names and numbers only: never file contents, prompts,
 * responses, commands, error messages or tokens.
 */
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

export type Provider = "claude" | "codex" | "copilot";

export interface TokenUsage {
  /** All input tokens, cached ones included. */
  input?: number;
  cachedInput?: number;
  output?: number;
}

export interface ReviewLog {
  /** Models that answered, as reported by the CLI. */
  models: string[] | null;
  /** Model the bridge asked for. `null` means the CLI's default. */
  requestedModel: string | null;
  /** Files the CLI reports it read. */
  files: string[] | null;
  /**
   * Codex only: files in the clone that are named in its shell commands. It
   * reports no file reads, so this is neither complete nor proof of a read.
   */
  filesNamedInCommands?: string[];
  tokens: TokenUsage | null;
  premiumRequests: number | null;
  outcome: "ok" | "error" | "timeout";
}

/** Fields each CLI never supplies. */
const NOT_EXPOSED: Record<Provider, string[]> = {
  claude: ["premiumRequests"],
  codex: ["models", "files", "premiumRequests"],
  copilot: ["tokens.input"],
};

const MAX_FILES = 200;

/** Run `fn`, then write its record whether it succeeds or not. */
export async function withReviewLog<T>(
  provider: Provider,
  tool: "review" | "ask",
  fn: (log: ReviewLog) => Promise<T>,
): Promise<T> {
  const log: ReviewLog = {
    models: null,
    requestedModel: null,
    files: null,
    tokens: null,
    premiumRequests: null,
    outcome: "ok",
  };
  const started = Date.now();
  try {
    return await fn(log);
  } catch (err) {
    if (log.outcome !== "timeout") log.outcome = "error";
    throw err;
  } finally {
    const record = {
      time: new Date().toISOString(),
      provider,
      tool,
      ...log,
      durationMs: Date.now() - started,
      notExposed: NOT_EXPOSED[provider],
    };
    process.stderr.write(`review-log ${JSON.stringify(record)}\n`);
  }
}

type Json = Record<string, unknown>;

const object = (value: unknown): Json =>
  value !== null && typeof value === "object" ? (value as Json) : {};
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const count = (value: unknown): number => (typeof value === "number" ? value : 0);

/** Parse JSON lines, skipping anything else. */
export function jsonLines(stdout: string): Json[] {
  return stdout.split("\n").flatMap((line) => {
    try {
      return [object(JSON.parse(line))];
    } catch {
      return [];
    }
  });
}

/** `view` also lists directories; those are not files read. */
function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function fileList(paths: Iterable<string>, cwd: string | undefined): string[] {
  const names = [...paths].map((path) => {
    if (cwd === undefined || !isAbsolute(path)) return path;
    const inside = relative(cwd, path);
    return inside.startsWith("..") ? path : inside || ".";
  });
  return [...new Set(names)].slice(0, MAX_FILES);
}

const unique = (values: unknown[]): string[] | null => {
  const names = [...new Set(values.filter((v): v is string => typeof v === "string"))];
  return names.length > 0 ? names : null;
};

/** Fill `log` from `claude -p --output-format json --verbose` output. */
export function readClaudeOutput(log: ReviewLog, stdout: string, cwd?: string): void {
  let events: Json[];
  try {
    const parsed: unknown = JSON.parse(stdout);
    events = (Array.isArray(parsed) ? parsed : [parsed]).map(object);
  } catch {
    return;
  }
  const reads = new Map<unknown, string>();
  const succeeded = new Set<unknown>();
  const models: unknown[] = [];
  for (const event of events) {
    const message = object(event["message"]);
    // "<synthetic>" marks a reply Claude Code wrote itself, such as an error.
    if (event["type"] === "assistant" && message["model"] !== "<synthetic>") {
      models.push(message["model"]);
    }
    for (const block of list(message["content"]).map(object)) {
      if (block["type"] === "tool_use" && block["name"] === "Read") {
        const path = object(block["input"])["file_path"];
        if (typeof path === "string") reads.set(block["id"], path);
      }
      if (block["type"] === "tool_result" && block["is_error"] !== true) {
        succeeded.add(block["tool_use_id"]);
      }
    }
    if (event["type"] === "result" && event["usage"] !== undefined) {
      const usage = object(event["usage"]);
      const cached = count(usage["cache_read_input_tokens"]);
      log.tokens = {
        input: count(usage["input_tokens"]) + count(usage["cache_creation_input_tokens"]) + cached,
        cachedInput: cached,
        output: count(usage["output_tokens"]),
      };
    }
  }
  log.models = unique(models);
  log.files = fileList(
    [...reads].filter(([id]) => succeeded.has(id)).map(([, path]) => path),
    cwd,
  );
}

/** Existing files inside `cwd` that appear as words in a shell command. */
function filesNamed(command: string, cwd: string): string[] {
  return command.split(/[\s'"`;|&<>()=]+/).flatMap((word) => {
    if (!word) return [];
    try {
      const path = realpathSync(resolve(cwd, word));
      return path.startsWith(cwd + sep) && statSync(path).isFile() ? [path] : [];
    } catch {
      return [];
    }
  });
}

/** Fill `log` from `codex exec --json` output. */
export function readCodexOutput(log: ReviewLog, stdout: string, cwd?: string): void {
  const named: string[] = [];
  for (const event of jsonLines(stdout)) {
    const item = object(event["item"]);
    if (event["type"] === "item.completed" && item["type"] === "command_execution" && cwd !== undefined) {
      named.push(...filesNamed(String(item["command"]), cwd));
    }
    if (event["type"] === "turn.completed") {
      const usage = object(event["usage"]);
      log.tokens = {
        input: count(usage["input_tokens"]),
        cachedInput: count(usage["cached_input_tokens"]),
        output: count(usage["output_tokens"]),
      };
    }
  }
  log.filesNamedInCommands = fileList(named, cwd);
}

/** Fill `log` from `copilot --output-format json` output. */
export function readCopilotOutput(log: ReviewLog, stdout: string, cwd?: string): void {
  const views = new Map<unknown, string>();
  const succeeded = new Set<unknown>();
  const models: unknown[] = [];
  let output: number | undefined;
  for (const event of jsonLines(stdout)) {
    const data = object(event["data"]);
    if (event["type"] === "tool.execution_start" && data["toolName"] === "view") {
      const path = object(data["arguments"])["path"];
      if (typeof path === "string") views.set(data["toolCallId"], path);
    }
    if (event["type"] === "tool.execution_complete" && data["success"] === true) {
      succeeded.add(data["toolCallId"]);
    }
    if (event["type"] === "assistant.message") {
      models.push(data["model"]);
      if (typeof data["outputTokens"] === "number") output = (output ?? 0) + data["outputTokens"];
    }
    if (event["type"] === "result") {
      const premium = object(event["usage"])["premiumRequests"];
      if (typeof premium === "number") log.premiumRequests = premium;
    }
  }
  if (output !== undefined) log.tokens = { output };
  log.models = unique(models);
  log.files = fileList(
    [...views]
      .filter(([id, path]) => succeeded.has(id) && !isDirectory(path))
      .map(([, path]) => path),
    cwd,
  );
}
