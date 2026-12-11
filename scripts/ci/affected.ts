// Keep this planner dependency-free: the pre-push hook runs the copy from the target commit.
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const sites = ["web", "landing", "docs"] as const;
export const checks = [
  ...sites,
  "sdk",
  "contracts",
  "prover",
  "cli",
  "relayer",
  "formal",
  "ops",
] as const;
type Site = (typeof sites)[number];
type Check = (typeof checks)[number];
type Work = { checks: readonly Check[]; sites: readonly Site[] };

// The landing build validates its external source and asset inputs against this selector.
const landingWalletFiles = new Set([
  "apps/web/tsconfig.json",
  ...[
    "assets",
    "issuer-freeze",
    "market-data",
    "number-format",
    "swap-asset",
    "token-amount",
  ].map((name) => `apps/web/src/${name}.ts`),
  ...[
    "TokenBadge.tsx",
    "TokenSelect.tsx",
    "flow-renderer.ts",
    "token-select.css",
  ].map((name) => `apps/web/src/components/${name}`),
]);

export function affectedBy(file: string): Work {
  if (
    file.startsWith("scripts/ops/") ||
    file === ".github/workflows/probe.yml" ||
    file === "scripts/tests/unit/ops-probe.test.ts"
  )
    return { checks: ["ops"], sites: [] };
  for (const site of ["web", "landing"] as const) {
    if (file === `apps/${site}/public/.well-known/security.txt`)
      return { checks: [site, "ops"], sites: [site] };
  }
  if (file.startsWith("scripts/tests/fixtures/relayer-wire/"))
    return { checks: ["web", "relayer"], sites: [] };
  if (
    [
      "config/deny.toml",
      "config/osv-scanner.toml",
      "config/oxlint.json",
      "config/solhint.json",
      "config/solhintignore",
    ].includes(file)
  )
    return { checks, sites: [] };
  if (file.startsWith("docs/public/spec/")) return { checks, sites: ["docs"] };
  if (file === "docs/hash-based/SPEC.md")
    return { checks: ["docs", "contracts", "formal"], sites: ["docs"] };
  if (file.startsWith("docs/"))
    return {
      checks: ["docs"],
      sites: file.endsWith(".test.ts") ? [] : ["docs"],
    };
  if (
    file === "justfile" ||
    file.startsWith("scripts/just/") ||
    file.startsWith("config/npm/") ||
    file === "scripts/build/link-workspace.ts" ||
    file === "scripts/build/build-proof-workers.ts" ||
    file.endsWith("/package.json")
  )
    return { checks, sites };
  if (file.startsWith("apps/landing/")) {
    const test =
      file.includes("/e2e/") ||
      file.endsWith(".test.ts") ||
      file.includes("/playwright.");
    return { checks: ["landing", "docs"], sites: test ? [] : ["landing"] };
  }
  if (file.startsWith("apps/shared/")) {
    const consumers =
      file === "apps/shared/analytics.ts"
        ? sites
        : (["web", "landing"] as const);
    return { checks: consumers, sites: consumers };
  }
  if (file.startsWith("apps/web/")) {
    if (
      file.includes("/e2e/") ||
      file.includes("/e2e-integration/") ||
      file.includes("/test-support/") ||
      /\.(test|spec)\.tsx?$/.test(file) ||
      file.includes("/playwright.")
    )
      return { checks: ["web", "landing", "relayer"], sites: [] };
    if (file.startsWith("apps/web/public/") || landingWalletFiles.has(file))
      return { checks: ["web", "landing"], sites: ["web", "landing"] };
    return { checks: ["web", "landing", "relayer"], sites: ["web"] };
  }
  if (
    file === "config/action-gas.json" ||
    file === "seal-pool/packages/contracts/deployments/ethereum-assets.json"
  )
    return { checks, sites: ["web", "landing"] };
  if (file.startsWith("intent-service-rs/"))
    return { checks: ["web", "relayer", "cli", "formal"], sites: [] };
  if (file.startsWith("seal-cli/"))
    return { checks: ["cli", "relayer"], sites: [] };
  if (file.startsWith("formal-verification/"))
    return { checks: ["formal"], sites: [] };
  // The pinned hash-based prover: only the web app serves it.
  if (file.startsWith("releases/prover/seal-wasm/"))
    return { checks: ["web"], sites: ["web"] };
  if (file === "seal-pool/packages/sdk/src/paymentAddressFormat.ts")
    return { checks, sites: ["web", "landing"] };
  if (
    file.startsWith("config/") ||
    file.startsWith("seal-pool/packages/") ||
    file.startsWith("scripts/build/") ||
    file.startsWith("scripts/lib/") ||
    file.startsWith("scripts/deploy/")
  )
    return { checks, sites: ["web"] };
  if (file.startsWith("api/") || file === "vercel.json")
    return { checks: ["web"], sites: ["web"] };
  if (file.startsWith("scripts/ci/") || file.startsWith("scripts/git-hooks/"))
    return { checks, sites };
  if (
    file.startsWith("scripts/") ||
    file.startsWith(".github/") ||
    file.startsWith("releases/") ||
    file.endsWith(".md") ||
    ["Makefile", "LICENSE"].includes(file)
  )
    return { checks, sites: [] };
  // A new root, toolchain, or dependency lock can affect any product.
  return { checks, sites };
}

export function changedFiles(
  base: string,
  head?: string,
  cwd = process.cwd(),
): string[] {
  const git = (args: string[]) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    });
  const commit = (ref: string) =>
    git([
      "rev-parse",
      "--verify",
      "--end-of-options",
      ref + "^{commit}",
    ]).trim();
  // --no-renames keeps both ends. Without a head, include staged, unstaged and new files.
  const diff = git([
    "diff",
    "--no-relative",
    "--name-only",
    "--no-renames",
    "-z",
    commit(base),
    ...(head ? [commit(head)] : []),
    "--",
  ]);
  const untracked = head
    ? ""
    : git([
        "ls-files",
        "--others",
        "--exclude-standard",
        "--full-name",
        "-z",
        "--",
        ":/",
      ]);
  return [...new Set((diff + untracked).split("\0").filter(Boolean))].sort();
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const { values } = parseArgs({
    options: {
      base: { type: "string", default: "HEAD" },
      head: { type: "string" },
      site: { type: "string" },
    },
  });
  const files = changedFiles(values.base, values.head);
  if (values.site !== undefined) {
    const site = sites.find((name) => name === values.site);
    if (!site) throw new Error("Unknown site: " + values.site);
    console.log(
      files.some((file) => affectedBy(file).sites.includes(site))
        ? "build"
        : "skip",
    );
  } else {
    for (const file of files) {
      const work = affectedBy(file);
      console.log(
        `${file}\n  checks: ${work.checks.join(", ")}\n  sites: ${work.sites.join(", ") || "none"}`,
      );
    }
    if (!files.length) console.log("No changed files.");
  }
}
