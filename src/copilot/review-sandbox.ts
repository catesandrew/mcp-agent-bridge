/**
 * Read-only confinement for `copilot -p` when it reads an untrusted clone.
 */
import { safePath, withTempDir } from "../shared/confinement.js";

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
 * Run `fn` with an environment whose `COPILOT_HOME` is new and empty, so the
 * user's trusted folders, hooks, plugins, MCP servers and saved permissions do
 * not apply. An untrusted folder also skips the clone's own hooks and MCP
 * servers. The directory is removed afterwards.
 */
export async function withIsolatedHome<T>(
  cwd: string,
  fn: (env: NodeJS.ProcessEnv) => Promise<T>,
): Promise<T> {
  return withTempDir("copilot-home-", async (home) => {
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([name]) =>
          !/^(GITHUB_)?COPILOT_/i.test(name) || KEPT_COPILOT_ENV.has(name),
      ),
    );
    return fn({ ...env, PATH: await safePath(cwd), COPILOT_HOME: home });
  });
}
