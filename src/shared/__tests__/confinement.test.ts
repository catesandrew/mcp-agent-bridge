import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { resolveReviewCwd, safePath, withTempDir } from "../confinement.js";

describe("confinement helpers", () => {
  let base: string;
  let root: string;
  let clone: string;

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "confinement-test-")));
    root = join(base, "repos");
    clone = join(root, "clone");
    mkdirSync(clone, { recursive: true });
    vi.stubEnv("X_ROOTS", root);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  it("accepts a directory inside a root", async () => {
    await expect(resolveReviewCwd(clone, ["X_ROOTS"])).resolves.toBe(clone);
  });

  it("uses the first variable that is set", async () => {
    vi.stubEnv("Y_ROOTS", base);
    await expect(resolveReviewCwd(root, ["UNSET_ROOTS", "Y_ROOTS", "X_ROOTS"])).resolves.toBe(root);
  });

  it("rejects a cwd equal to a root", async () => {
    await expect(resolveReviewCwd(root, ["X_ROOTS"])).rejects.toThrow("outside allowed");
  });

  it.each(["", "relative/dir", "/no/such/dir"])("rejects %j", async (cwd) => {
    await expect(resolveReviewCwd(cwd, ["X_ROOTS"])).rejects.toThrow();
  });

  it("rejects a file", async () => {
    const file = join(clone, "f.txt");
    writeFileSync(file, "x");
    await expect(resolveReviewCwd(file, ["X_ROOTS"])).rejects.toThrow("not a directory");
  });

  it("rejects a symlink escaping the roots", async () => {
    const link = join(root, "escape");
    symlinkSync(base, link);
    await expect(resolveReviewCwd(link, ["X_ROOTS"])).rejects.toThrow("outside allowed");
  });

  it("drops relative and clone-local PATH entries", async () => {
    const inside = join(clone, "bin");
    mkdirSync(inside);
    vi.stubEnv("PATH", ["./bin", "", inside, clone, base].join(delimiter));
    await expect(safePath(clone)).resolves.toBe(base);
  });

  it("filters the PATH it is given", async () => {
    await expect(safePath(clone, [clone, base].join(delimiter))).resolves.toBe(base);
  });

  it("removes the temp dir when fn throws", async () => {
    let seen = "";
    await expect(
      withTempDir("t-", async (dir) => {
        seen = dir;
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(seen).not.toBe("");
    expect(existsSync(seen)).toBe(false);
  });
});
