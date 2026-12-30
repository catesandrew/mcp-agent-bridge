/**
 * Confinement for `codex exec` when it reads untrusted content.
 *
 * Codex reads files through a shell, so the limits come from a permissions
 * profile: the working directory is readable, nothing is writable and there is
 * no network.
 */
import { existsSync } from "node:fs";
import { symlink } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { safePath, withTempDir } from "../shared/confinement.js";

const DISABLED_FEATURES = [
  "apps",
  "plugins",
  "hooks",
  "multi_agent",
  "browser_use",
  "computer_use",
  "image_generation",
  "in_app_browser",
  "goals",
];

/**
 * Codex runs the account's login shell, not `$SHELL`. One installed outside the
 * system directories (Homebrew, for example) needs read access to start.
 */
function shellGrants(shell: string, exists: (path: string) => boolean): string {
  if (shell.startsWith("/bin/") || shell.startsWith("/usr/bin/")) return "";
  const prefix = dirname(dirname(shell));
  return ["bin", "Cellar", "opt", "lib"]
    .map((name) => join(prefix, name))
    .filter(exists)
    .map((path) => `,${JSON.stringify(path)}="read"`)
    .join("");
}

/**
 * Arguments for a confined `codex exec`. `--sandbox` must never be added: it
 * overrides the permissions profile.
 */
export function confinedArgs(
  cwd: string,
  shell: string = userInfo().shell ?? "/bin/sh",
  exists: (path: string) => boolean = existsSync,
): string[] {
  const filesystem = `{":minimal"="read",":workspace_roots"={"."="read"},":tmpdir"="deny",":slash_tmp"="deny"${shellGrants(shell, exists)}}`;
  const config = [
    'default_permissions="confined"',
    `permissions.confined.filesystem=${filesystem}`,
    "permissions.confined.network.enabled=false",
    'approval_policy="never"',
    'web_search="disabled"',
    "project_doc_max_bytes=0",
    'shell_environment_policy.inherit="core"',
    "allow_login_shell=false",
  ];
  return [
    "exec",
    "--skip-git-repo-check",
    "--ephemeral",
    "--ignore-user-config",
    "--ignore-rules",
    "-C",
    cwd,
    ...config.flatMap((value) => ["-c", value]),
    ...DISABLED_FEATURES.flatMap((name) => ["--disable", name]),
  ];
}

/**
 * Run `fn` with an environment whose `CODEX_HOME` holds nothing but a link to
 * the user's `auth.json`, so their config, instructions, hooks and skills do
 * not load. The directory is removed afterwards.
 */
export async function withCodexHome<T>(
  cwd: string,
  fn: (env: NodeJS.ProcessEnv) => Promise<T>,
): Promise<T> {
  const realHome = process.env["CODEX_HOME"] ?? join(homedir(), ".codex");
  return withTempDir("codex-home-", async (home) => {
    await symlink(join(realHome, "auth.json"), join(home, "auth.json"));
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([name]) => !name.startsWith("CODEX_") || name === "CODEX_API_KEY",
      ),
    );
    return fn({ ...env, PATH: await safePath(cwd), CODEX_HOME: home });
  });
}
