import { STATEMENT_FORMAT, STATEMENT_VERSION } from "@seal-pool/sdk/stark";
import { expect, it } from "vitest";
import { reportSummary, type MadeStatement } from "./statements";

const address = "0x" + "ab".repeat(20);
const time = Date.UTC(2026, 11, 10) / 1000;

// Only the display uses this fixture. Verification requires a real key proof.
function report(): MadeStatement {
  return {
    statement: {
      format: STATEMENT_FORMAT,
      version: STATEMENT_VERSION,
      deployment: { chainId: "1", pool: "0x" + "01".repeat(20) },
      issuedAt: time,
      asOf: { block: 2, hash: "0x" + "02".repeat(32), time },
      scope: { kind: "range", from: time - 1, to: time },
      account: { pk: "0x" + "03".repeat(32) },
      notes: [],
      proofs: [],
    },
    activity: {
      rows: [1, 2].map((block) => ({
        kind: "deposit",
        transaction: "0x" + String(block).repeat(64),
        block,
        time: time - 3 + block,
        out: [],
        in: [],
        notes: [],
      })),
      balances: [],
      fundingAddresses: [address],
    },
  };
}

it("distinguishes an unavailable list from a check with no matches", () => {
  const made = report();
  expect(reportSummary(made)).toBe("1 entry · No screening in this statement");
  made.statement.screening = {
    source: "eth-labels",
    revision: "a".repeat(40),
    checkedAt: time * 1000,
    addresses: [{ address, listed: false }],
  };
  expect(reportSummary(made)).toBe(
    "1 entry · 1 funding address screened: none on the screening list",
  );
  made.statement.screening.addresses[0].listed = true;
  made.statement.scope = { kind: "all" };
  expect(reportSummary(made)).toBe(
    "2 entries · 1 funding address screened: 1 on the screening list",
  );
});

it("distinguishes no deposits from unavailable screening", () => {
  const made = report();
  made.activity.rows = [];
  made.activity.fundingAddresses = [];
  expect(reportSummary(made)).toBe(
    "0 entries · no deposits, so no funding addresses to screen",
  );
});
