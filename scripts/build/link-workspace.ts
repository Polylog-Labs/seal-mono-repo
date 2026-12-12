// Node resolves imports from each source directory. Expose the locked install there.
import { readlink, symlink } from "node:fs/promises";

for (const [name, target, type] of [
  ["node_modules", "config/npm/node_modules", "dir"],
  ["seal-pool/node_modules", "../node_modules", "dir"],
  ["package-lock.json", "config/npm/package-lock.json", "file"],
] as const) {
  const path = new URL("../../" + name, import.meta.url);
  try {
    await symlink(target, path, type);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    if ((await readlink(path).catch(() => null)) !== target)
      throw new Error(
        `Move the existing ${name} aside and run just install again.`,
      );
  }
}
