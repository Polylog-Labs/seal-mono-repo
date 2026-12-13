/** Check the published tables without making RPC requests or changing the paper. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import benchmark from "../../benchmarks/2026-12-13.json" with { type: "json" };

const root = resolve(import.meta.dirname, "../..");
const paper = readFileSync(
  process.argv[2] ?? resolve(root, "docs/protocol/WHITEPAPER.tex"),
  "utf8",
);
const generator = resolve(import.meta.dirname, "whitepaper-costs.ts");

function rows(text: string) {
  return text
    .split(/\r?\n/)
    .filter(
      (line) =>
        line.includes(" & ") && !line.trimStart().startsWith("\\textbf{"),
    )
    .map((line) =>
      line
        .trim()
        .replace(/\\\\$/, "")
        .split("&")
        .map((cell) => cell.trim()),
    );
}

const tables = [
  { name: "5", label: "tab:3", args: [], count: 17 },
  { name: "6", label: "tab:cohort", args: ["--batches"], count: 5 },
  { name: "A1", label: "tab:A1", args: ["--appendix"], count: 35 },
];
const mismatches: string[] = [];
for (const { name, label, args, count } of tables) {
  const marker = "\\label{" + label + "}";
  const section = paper.split(marker);
  assert.equal(section.length, 2, "Expected one " + marker);
  const actual = rows(section[1].split(/\\end\{(?:longtable|tabular)\}/)[0]);
  const reference = rows(
    execFileSync(
      process.execPath,
      ["--experimental-strip-types", generator, ...args],
      { encoding: "utf8" },
    ),
  );
  assert.equal(
    reference.length,
    count,
    "Benchmark row count for Table " + name,
  );
  if (actual.length !== count)
    mismatches.push(
      "Table " + name + " has " + actual.length + " rows, expected " + count,
    );
  for (const [index, cells] of reference.entries()) {
    const found = actual[index] ?? [];
    if (cells.length !== found.length || cells.some((v, i) => v !== found[i])) {
      mismatches.push(
        [
          "Table " + name + ", row " + (index + 1),
          "record: " + cells.join(" | "),
          "paper:  " + found.join(" | "),
        ].join("\n"),
      );
    }
  }
}
assert.equal(mismatches.length, 0, mismatches.join("\n"));

const { prices } = benchmark;
const end = new Date(prices.end).toLocaleDateString("en-GB", {
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});
const gwei = (wei: string) => (Number(wei) / 1e9).toFixed(3) + " gwei";
const usd = prices.eth.toLocaleString("en-US", { minimumFractionDigits: 2 });
const caption = paper.split("\\label{tab:3}")[0].split("\\caption{").at(-1)!;
for (const value of [
  gwei(prices.baseFee),
  gwei(prices.tip),
  prices.days + " days to " + end,
  "\\$" + usd,
]) {
  assert.ok(caption.includes(value), "Table 5 caption missing " + value);
}
const baseline =
  benchmark.receipts["withdraw-eth-two"].gas.toLocaleString("en-US");
const batchCaption = paper
  .split("\\label{tab:cohort}")[0]
  .split("\\caption{")
  .at(-1)!;
assert.ok(batchCaption.includes(baseline + " gas"), "Table 6 baseline differs");

function checksum(file: string, expected: string) {
  const data = readFileSync(resolve(root, file));
  assert.equal(createHash("sha256").update(data).digest("hex"), expected, file);
}
for (const [name, digest] of Object.entries(benchmark.fixtureSha256))
  checksum(benchmark.fixtureDirectory + "/" + name, digest);
checksum(
  "benchmarks/2026-12-13-verifiers.patch",
  benchmark.environment.patchSha256,
);
console.log(
  "Tables 5, 6 and A1 match all 57 rows. Checked prices, baseline, proof fixtures and verifier patch.",
);
