/**
 * Helpers shared by the bridges when a CLI reads untrusted content.
 */
import { mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, parse, sep } from "node:path";

/** Default time a CLI child may run before it is killed. */
export const RUNNER_TIMEOUT_MS = 900_000;

/** `envName` in milliseconds, or {@link RUNNER_TIMEOUT_MS} when unset or invalid. */
export function runnerTimeoutMs(envName: string): number {
  const value = Number(process.env[envName]);
  return Number.isFinite(value) && value > 0 ? value : RUNNER_TIMEOUT_MS;
}

/**
 * Resolve `cwd` through symlinks and require a directory strictly inside an
 * allowed root. The roots come from the first set variable in `rootEnvNames`,
 * then the process working directory. `/` is never a root.
 *
 * @throws {Error} If `cwd` is relative, missing, not a directory or not inside a root.
 */
export async function resolveReviewCwd(
  cwd: string,
  rootEnvNames: readonly string[],
): Promise<string> {
  if (!isAbsolute(cwd)) {
    throw new Error(`cwd "${cwd}" must be an absolute path`);
  }
  const configured = rootEnvNames
    .map((name) => process.env[name])
    .find((value) => value !== undefined);
  const roots = (configured ?? process.cwd()).split(delimiter).filter(Boolean);

  const resolved = await realpath(cwd);
  if (!(await stat(resolved)).isDirectory()) {
    throw new Error(`cwd "${cwd}" is not a directory`);
  }
  for (const root of roots) {
    const realRoot = await realpath(root).catch(() => null);
    if (realRoot === null || realRoot === parse(realRoot).root) continue;
    if (resolved.startsWith(realRoot + sep)) return resolved;
  }
  throw new Error(`cwd "${cwd}" is outside allowed directories`);
}

/**
 * `PATH` without entries that could resolve inside `cwd`. A relative entry such
 * as `./bin` would let the clone supply its own CLI or `git`.
 */
export async function safePath(
  cwd: string,
  path: string = process.env["PATH"] ?? "",
): Promise<string> {
  const entries = await Promise.all(
    path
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

/** Run `fn` with a new empty directory and remove it afterwards. */
export async function withTempDir<T>(
  prefix: string,
  fn: (dir: string) => Promise<T>,
): Promise<T> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
