/**
 * Read-only confinement for `copilot -p` when it reads an untrusted clone.
 */
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, parse, sep } from "node:path";

/**
 * Flags that leave the model with `view` and `glob` only. Nothing is granted:
 * in `-p` mode any request that would prompt (a path outside the working
 * directory, for instance) is denied.
 *
 * `grep` is deliberately absent. It searches through symlinks, so a symlink
 * committed to a clone would expose files outside it.
 */
export const SANDBOX_ARGS: readonly string[] = [
  "--available-tools",
  "view",
  "glob",
  "--disable-builtin-mcps",
  "--no-custom-instructions",
  "--no-ask-user",
  "--disallow-temp-dir",
  "--no-auto-update",
];

/** `COPILOT_*` and `GITHUB_COPILOT_*` variables that carry authentication or location, not permission. */
const KEPT_COPILOT_ENV = new Set(["COPILOT_GITHUB_TOKEN", "COPILOT_CACHE_HOME"]);

/**
 * Resolve `cwd` through symlinks and require it to sit inside an allowed root.
 *
 * Roots come from `COPILOT_ALLOWED_CWD_ROOTS`, then `CLAUDE_ALLOWED_CWD_ROOTS`,
 * then the process working directory.
 *
 * @throws {Error} If the directory is missing or outside every root.
 */
export async function resolveReviewCwd(cwd: string): Promise<string> {
  const roots = (
    process.env["COPILOT_ALLOWED_CWD_ROOTS"] ??
    process.env["CLAUDE_ALLOWED_CWD_ROOTS"] ??
    process.cwd()
  )
    .split(delimiter)
    .filter(Boolean);

  const resolved = await realpath(cwd);
  for (const root of roots) {
    const realRoot = await realpath(root).catch(() => null);
    if (realRoot === null || realRoot === parse(realRoot).root) continue;
    if (resolved === realRoot || resolved.startsWith(realRoot + sep)) {
      return resolved;
    }
  }
  throw new Error(`cwd "${cwd}" is outside allowed directories`);
}

/**
 * `PATH` without entries that could resolve inside the clone. A relative entry
 * such as `./bin` would let the clone supply its own `copilot` or `git`.
 */
async function safePath(cwd: string): Promise<string> {
  const entries = await Promise.all(
    (process.env["PATH"] ?? "")
      .split(delimiter)
      .filter((entry) => isAbsolute(entry))
      .map((entry) => realpath(entry).catch(() => null)),
  );
  return entries
    .filter(
      (entry): entry is string =>
        entry !== null && entry !== cwd && !entry.startsWith(cwd + sep),
    )
    .join(delimiter);
}

/**
 * Run `fn` with an environment whose `COPILOT_HOME` is new and empty, so the
 * user's trusted folders, hooks, plugins, MCP servers and saved permissions do
 * not apply. An untrusted folder also skips the clone's own hooks and MCP
 * servers. The directory is removed afterwards.
 */
export async function withIsolatedHome<T>(
  cwd: string,
  fn: (env: NodeJS.ProcessEnv) => Promise<T>,
): Promise<T> {
  const home = await mkdtemp(join(tmpdir(), "copilot-review-home-"));
  try {
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([name]) =>
          !/^(GITHUB_)?COPILOT_/i.test(name) || KEPT_COPILOT_ENV.has(name),
      ),
    );
    const PATH = await safePath(cwd);
    return await fn({ ...env, PATH, COPILOT_HOME: home });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}
