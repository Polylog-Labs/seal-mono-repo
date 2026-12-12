// Build-only syntax compatibility for pinned upstream sources. Original npm/Git
// inputs stay untouched; no arithmetic, control flow or ABI types are changed.
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export function soliditySourceCompatibility(
  path: string,
  source: string,
): string {
  let result = source.replace(
    /^([ \t]*)\/\/\/ @solidity memory-safe-assembly\r?\n[ \t]*assembly\s*\{/gm,
    '$1assembly ("memory-safe") {',
  );
  if (path.endsWith("/Vm.sol"))
    result = result.replace(/string calldata error\b/g, "string calldata err");
  if (path.endsWith("/ECDSA.sol"))
    result = result
      .replace(/RecoverError error\b/g, "RecoverError recoveryError")
      .replace(/_throwError\(error,/g, "_throwError(recoveryError,")
      .replace(/\(error == RecoverError\./g, "(recoveryError == RecoverError.");
  return result;
}

export async function prepareCompatibleSolidity(
  source: string,
  destination: string,
) {
  for (const entry of await readdir(source, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const input = join(source, entry.name);
    const output = join(destination, entry.name);
    if (entry.isDirectory()) await prepareCompatibleSolidity(input, output);
    else if (entry.isFile() && entry.name.endsWith(".sol")) {
      const converted = soliditySourceCompatibility(
        input,
        await readFile(input, "utf8"),
      );
      await mkdir(destination, { recursive: true });
      // Preserve mtimes when content is unchanged, so setup doesn't invalidate
      // Foundry's cache on every build.
      if ((await readFile(output, "utf8").catch(() => undefined)) !== converted)
        await writeFile(output, converted);
    }
  }
}
