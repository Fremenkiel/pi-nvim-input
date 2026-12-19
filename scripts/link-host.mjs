import { readFile, mkdir, lstat, symlink, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Development only: reuse installed Pi types/classes rather than install another host.
const project = fileURLToPath(new URL("../", import.meta.url));
const install =
  process.env.PI_MANAGED_INSTALL_ROOT ?? join(homedir(), ".pi/agent/install");
const version = (
  await readFile(join(install, "current-version"), "utf8")
).trim();
const target = join(
  install,
  "releases",
  version,
  "node_modules/@earendil-works",
);
const scope = join(project, "node_modules/@earendil-works");
await mkdir(scope, { recursive: true });
for (const name of ["pi-coding-agent", "pi-tui"]) {
  const destination = join(scope, name);
  try {
    const stat = await lstat(destination);
    if (!stat.isSymbolicLink())
      throw new Error(`Refusing to replace non-symlink: ${destination}`);
    await unlink(destination);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  await symlink(join(target, name), destination, "dir");
}
console.log(`Development host links point to Pi ${version}`);
