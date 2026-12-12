import { existsSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { expect, it } from "vitest";

// main.tsx's static imports make the entry chunk. When they reached the account code
// (account-session.ts and through it account-file and account-key-cache), the
// production bundle split those modules into chunks that import each other, and the app rendered a
// blank page ("… is not a function" while a chunk was still initialising). The development server,
// type checks and unit tests all passed. Account code loads with the app shell, or on demand.
const STATIC_IMPORT =
  /^\s*(import|export)\s(?!type\s)[^;]*?\sfrom\s+"(\.[^"]+)"/gms;
const ACCOUNT_CODE = [
  "account-session.ts",
  "account-file.ts",
  "account-key-cache.ts",
  "account-document.ts",
  "storage.ts",
  "private-account.ts",
  "PositionApp.tsx",
];

function resolve(from: string, specifier: string) {
  const path = normalize(join(dirname(from), specifier));
  return [`${path}.ts`, `${path}.tsx`, join(path, "index.ts"), path].find(
    (file) => existsSync(file) && file.match(/\.tsx?$/),
  );
}

function reached(entry: string) {
  const seen = new Set<string>();
  const queue = [entry];
  while (queue.length) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const match of readFileSync(file, "utf8").matchAll(STATIC_IMPORT)) {
      const next = resolve(file, match[2]);
      if (next) queue.push(next);
    }
  }
  return [...seen].map((file) => file.slice(__dirname.length + 1));
}

it("the entry chunk reaches no account code", () => {
  const files = reached(join(__dirname, "main.tsx"));
  expect(files).toContain("stale-release.ts");
  expect(files.filter((file) => ACCOUNT_CODE.includes(file))).toEqual([]);
});
