/**
 * Confinement for `codex exec` when it reads untrusted content.
 *
 * Codex reads files through a shell, so the limits come from a permissions
 * profile: the clone is readable, nothing is writable and there is no network.
 *
 * Codex never starts in the clone. It loads skills from its working directory
 * and from `$HOME`, and follows skill symlinks itself, outside the sandbox. Both
 * point at empty directories and the clone is granted by absolute path.
 */
import { existsSync, realpathSync } from "node:fs";
import { mkdir, symlink } from "node:fs/promises";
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
  // Without this, Codex runs the shell's startup files outside the sandbox.
  "shell_snapshot",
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
 * `:minimal` leaves `/var/tmp` writable and executable, and neither `:tmpdir`
 * nor `:slash_tmp` covers it. The profile needs the real path.
 */
function varTmpDeny(): string {
  return existsSync("/var/tmp")
    ? `,${JSON.stringify(realpathSync("/var/tmp"))}="deny"`
    : "";
}

export interface ConfinedArgsOptions {
  /** Empty directory Codex starts in. */
  workDir: string;
  /** Directory the model may read, if any. */
  readDir?: string;
  shell?: string;
  exists?: (path: string) => boolean;
}

/**
 * Arguments for a confined `codex exec`. `--sandbox` must never be added: it
 * overrides the permissions profile.
 */
export function confinedArgs({
  workDir,
  readDir,
  shell = userInfo().shell ?? "/bin/sh",
  exists = existsSync,
}: ConfinedArgsOptions): string[] {
  const clone = readDir === undefined ? "" : `,${JSON.stringify(readDir)}="read"`;
  const filesystem = `{":minimal"="read",":workspace_roots"={"."="read"}${clone},":tmpdir"="deny",":slash_tmp"="deny"${varTmpDeny()}${shellGrants(shell, exists)}}`;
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
    workDir,
    ...config.flatMap((value) => ["-c", value]),
    ...DISABLED_FEATURES.flatMap((name) => ["--disable", name]),
  ];
}

export interface CodexSession {
  /** Empty directory to start Codex in. */
  workDir: string;
  env: NodeJS.ProcessEnv;
}

/**
 * Run `fn` with a new empty working directory, `HOME` and `CODEX_HOME`. The
 * last holds only a link to the user's `auth.json`, so their config,
 * instructions, hooks and skills do not load. All are removed afterwards.
 */
export async function withCodexSession<T>(
  readDir: string | undefined,
  fn: (session: CodexSession) => Promise<T>,
): Promise<T> {
  const realHome = process.env["CODEX_HOME"] ?? join(homedir(), ".codex");
  return withTempDir("codex-review-", async (base) => {
    const workDir = join(base, "work");
    const home = join(base, "home");
    const codexHome = join(base, "codex-home");
    await Promise.all([workDir, home, codexHome].map((dir) => mkdir(dir)));
    await symlink(join(realHome, "auth.json"), join(codexHome, "auth.json"));
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([name]) => !name.startsWith("CODEX_") || name === "CODEX_API_KEY",
      ),
    );
    const PATH = await safePath(readDir ?? workDir);
    return fn({ workDir, env: { ...env, PATH, HOME: home, CODEX_HOME: codexHome } });
  });
}
