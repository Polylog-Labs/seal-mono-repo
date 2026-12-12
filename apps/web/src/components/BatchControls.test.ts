import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  BatchControls,
  batchReady,
  batchSelection,
  feeDisplay,
} from "./BatchControls";
import type { BatchOptions, RelayQuote, SpendableNote } from "../batch";
import type { Snapshot, TokenState } from "../types";

function note(id: number, token: "USDC" | "WETH" = "USDC"): SpendableNote {
  return {
    id: String(id),
    kind: id % 2 ? 1 : 2,
    token,
    commitment: BigInt(id + 100),
    nullifier: BigInt(id),
    amount: 1_000_000n,
  };
}
const state: TokenState = {
  token: {
    symbol: "USDC",
    address: "0x0000000000000000000000000000000000000002",
    pool: "0x0000000000000000000000000000000000000003",
    vault: "0x0000000000000000000000000000000000000004",
    decimals: 6,
    scope: "1",
    deploymentBlock: 1,
  },
  balance: 1_000_000_000n,
  pendingOutgoing: 0n,
  pendingIncoming: 0n,
  shares: 1_000_000_000n,
  apr: 0,
  feeBPS: 0,
  minimumDeposit: 0n,
  totalAssets: 0n,
  maxWithdraw: 0n,
  notes: [],
  pending: [],
};
const snapshot: Snapshot = {
  tokens: [
    state,
    {
      ...state,
      token: {
        ...state.token,
        symbol: "WETH",
        decimals: 18,
        address: "0x0000000000000000000000000000000000000005",
      },
    },
  ],
  block: 1,
  chainTime: 1000,
  fetchedAt: 1,
};
const quote: RelayQuote = {
  id: "0x1",
  operation: "settle",
  chainId: "31337",
  pool: state.token.pool,
  scope: "1",
  executor: state.token.vault,
  feeAsset: state.token.address,
  fee: "100000",
  deadline: "2000",
  feeViewingPublicKey: "0x1",
};
const render = (
  notes: SpendableNote[],
  options: BatchOptions = {},
  extra = {},
) =>
  renderToStaticMarkup(
    createElement(BatchControls, {
      snapshot,
      notes,
      options,
      onChange: () => {},
      operation: "settle",
      quote: async () => quote,
      nowSeconds: 1000,
      ...extra,
    }),
  );

describe("batch review", () => {
  it("blocks a custom transfer above 8 notes without blocking batched claims or withdrawals", () => {
    const notes = Array.from({ length: 9 }, (_, i) => note(i + 1));
    const options: BatchOptions = {
      grouping: "custom",
      selectedIds: notes.map((note) => note.id),
      submission: "relayer",
      quote,
    };
    expect(batchReady(options, 1000, "transfer")).toBe(false);
    expect(batchReady(options, 1000, "settle")).toBe(true);
    expect(batchReady(options, 1000, "withdraw")).toBe(true);
    const markup = render(notes, options, { operation: "transfer" });
    expect(markup).toContain("Select at most 8 notes");
    expect(markup).toContain("A transfer can consume at most 8 notes");
    expect(markup).not.toContain("2 proofs");
    expect(markup).not.toContain("needs 2 transactions");
    expect(markup).not.toContain("fee is charged for each");
    const allowed = {
      ...options,
      selectedIds: options.selectedIds!.slice(0, 8),
    };
    expect(batchReady(allowed, 1000, "transfer")).toBe(true);
    expect(render(notes, allowed, { operation: "transfer" })).toContain(
      "1 proof · 1 transaction",
    );
  });
  it("shows an upper bound when a partial withdrawal may finish before consuming every selected note", () => {
    const notes = Array.from({ length: 9 }, (_, i) => note(i + 1));
    const markup = render(
      notes,
      { grouping: "custom", selectedIds: notes.map((note) => note.id) },
      { operation: "withdraw", automatic: true },
    );
    expect(markup).toContain("Up to 2 proofs · up to 2 transactions");
    expect(markup).not.toContain("needs 2 transactions");
  });
  it("shows exact 8-note limits and separates each note when requested", () => {
    const notes = Array.from({ length: 9 }, (_, i) =>
      note(i + 1, i % 2 ? "WETH" : "USDC"),
    );
    expect(batchSelection(notes, { grouping: "combine" })).toMatchObject({
      transactions: 2,
      assets: 2,
    });
    expect(batchSelection(notes, { grouping: "separate" })).toMatchObject({
      transactions: 9,
      assets: 2,
    });
    const markup = render(notes);
    expect(markup).toContain("This action needs 2 transactions");
    expect(markup).toContain("batch settles independently");
    expect(markup).toContain("Up to 8 notes per proof");
  });
  it("counts only selected available custom notes and requires a nonempty selection", () => {
    const options: BatchOptions = {
      grouping: "custom",
      selectedIds: ["1", "3", "stale"],
    };
    expect(
      batchSelection([note(1), note(2), note(3, "WETH")], options),
    ).toMatchObject({ transactions: 1, assets: 2 });
    expect(
      batchReady({ grouping: "custom", selectedIds: [] }, 1000, "settle"),
    ).toBe(false);
    const markup = render([note(1), note(2)], {
      grouping: "custom",
      selectedIds: ["1"],
    });
    expect(markup).toContain("1 of 2 selected");
    expect(markup).toContain("Incoming payment");
    expect(markup).toContain('aria-label="Choose notes"');
  });
  it("requires a current reviewed execution fee and explains per-transaction payment", () => {
    expect(batchReady({}, 1000, "settle")).toBe(false);
    expect(batchReady({ submission: "direct" }, 1000, "settle")).toBe(true);
    expect(batchReady({ submission: "relayer" }, 1000, "settle")).toBe(false);
    expect(batchReady({ submission: "relayer", quote }, 1000, "settle")).toBe(
      true,
    );
    expect(batchReady({ submission: "relayer", quote }, 2000, "settle")).toBe(
      false,
    );
    expect(feeDisplay(quote, snapshot)).toBe("≈ 0.1 USDC");
    expect(feeDisplay({ ...quote, operation: "withdraw" }, snapshot)).toBe(
      "0.1 USDC",
    );
    const markup = render(
      [note(1), note(2)],
      { grouping: "separate", submission: "relayer", quote },
      { relayAvailable: true },
    );
    expect(markup).toContain("per transaction");
    expect(markup).toContain("fee is charged for each of the 2 transactions");
    expect(markup).toContain(
      "Timing, submitting wallets and withdrawal destinations can still link transactions",
    );
  });
  it("shows expired quotes and avoids claiming an exact input count before funding selection", () => {
    expect(
      render(
        [note(1)],
        { submission: "relayer", quote },
        { nowSeconds: 2000, relayAvailable: true },
      ),
    ).toContain("Quote expired");
    expect(render([note(1), note(2)], {}, { automatic: true })).toContain(
      "Inputs selected when proving",
    );
    expect(render([note(1)])).toContain("No intent service is configured");
    expect(
      feeDisplay({ ...quote, fee: "999999999999999" }, snapshot),
    ).toContain("exceeds");
  });
});
