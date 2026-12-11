// The UI's pre-proof planning budgets (config/action-gas.json), from config/gas-estimates.json.
// Each budget must cover its measured receipt (config/measured-gas.json) with the estimates'
// headroom: `--check` fails once a measurement outgrows its budget, or the catalog is stale.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";

const read = async (path: string) =>
  JSON.parse(await readFile(new URL(`../../${path}`, import.meta.url), "utf8"));
const budgets = await read("config/gas-estimates.json");
const measured = await read("config/measured-gas.json");
assert.equal(budgets.proofScheme, "hash-based");
assert.equal(
  budgets.basis.sourceDigest,
  measured.sources.digest,
  "config/gas-estimates.json was planned from other measurements: update its budgets and basis",
);

const actions = [
  "approval",
  "deposit",
  "transfer",
  "claim",
  "withdraw",
  "consolidate",
] as const;
const entries = [1, 8453].flatMap((chainId) =>
  actions.map((action) => {
    const gas =
      action === "approval" ? budgets.approvalGas : budgets.gas[action];
    const bytes = budgets.unsignedBytes[action];
    assert.ok(
      Number.isSafeInteger(gas) && gas > 0 && Number.isSafeInteger(bytes),
      `config/gas-estimates.json has no budget for ${action}`,
    );
    const id = budgets.basis.measurements[action];
    const row = id && measured.measurements.find((m: any) => m.id === id);
    if (action !== "approval") {
      assert.ok(row, `config/measured-gas.json has no ${id} for ${action}`);
      assert.ok(
        gas * 10_000 >= row.gas * budgets.headroomBps,
        `${action}: ${gas} gas no longer covers the measured ${row.gas} with its headroom`,
      );
      assert.ok(
        bytes >= row.calldataBytes,
        `${action}: calldata outgrew ${bytes} bytes`,
      );
    }
    return {
      id: `${chainId}:${action}:*:*`,
      chainId,
      action,
      gas,
      bytes,
      kind: "planning-budget",
      proofScheme: budgets.proofScheme,
      // Measured calldata counted as nonzero: a bound on Ethereum's calldata floor.
      calldata: { zero: 0, nonzero: row?.calldataBytes ?? bytes - 120 },
      label: action,
      source: "hash-based-planning-budgets",
    };
  }),
);
const output =
  JSON.stringify(
    {
      version: 1,
      proofScheme: budgets.proofScheme,
      notice:
        "Hash-based SealPool planning budgets: measured mainnet-fork receipts with headroom, not upper bounds. Final simulation determines gas; live chain prices and L2 data charges are quoted separately.",
      sources: {
        budgets: { file: "config/gas-estimates.json" },
        measurements: {
          file: "config/measured-gas.json",
          sourceDigest: measured.sources.digest,
        },
      },
      entries,
    },
    null,
    2,
  ) + "\n";
const destination = new URL("../../config/action-gas.json", import.meta.url);
if (process.argv.includes("--check"))
  assert.equal(
    await readFile(destination, "utf8"),
    output,
    "Regenerate config/action-gas.json: node --experimental-strip-types scripts/lib/action-gas.ts",
  );
else await writeFile(destination, output);
console.log(`Verified ${entries.length} hash-based action budgets.`);
