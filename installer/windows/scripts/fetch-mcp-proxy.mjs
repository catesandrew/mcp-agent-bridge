// Fetch mcp-proxy's dist/ and runtime node_modules/ into vendor/mcp-proxy
// before `wix build`. Neither is checked in. The version comes from the
// vendored package.json and the dependencies from its package-lock.json.
import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** SHA-1 of the published mcp-proxy tarball. Update together with the version. */
const TARBALL_SHA1 = "888a0c148d1b012485eedb4468569527322f3504";

const vendorDir = fileURLToPath(new URL("../vendor/mcp-proxy/", import.meta.url));
const { version } = JSON.parse(readFileSync(join(vendorDir, "package.json"), "utf8"));

// execSync, not execFileSync: npm is a .cmd file on Windows and needs a shell.
const run = (command, cwd) => execSync(command, { cwd, stdio: "inherit" });

const work = mkdtempSync(join(tmpdir(), "mcp-proxy-"));
try {
  run(`npm pack mcp-proxy@${version}`, work);
  const tarball = `mcp-proxy-${version}.tgz`;
  const sha1 = createHash("sha1").update(readFileSync(join(work, tarball))).digest("hex");
  if (sha1 !== TARBALL_SHA1) {
    throw new Error(`${tarball}: expected SHA-1 ${TARBALL_SHA1}, got ${sha1}`);
  }
  run(`tar -xzf ${tarball}`, work);
  rmSync(join(vendorDir, "dist"), { recursive: true, force: true });
  cpSync(join(work, "package", "dist"), join(vendorDir, "dist"), { recursive: true });
} finally {
  rmSync(work, { recursive: true, force: true });
}

run("npm ci --omit=dev --ignore-scripts --no-audit --no-fund", vendorDir);
