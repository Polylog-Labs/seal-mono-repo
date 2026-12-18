import { expect, it, vi } from "vitest";
import { PoolView } from "../src/stark/history.js";
import type { IntentRecord } from "../src/stark/wallet.js";
import { hex, note, relayOf, wallet } from "./support/withdrawal.js";

it("uses the mined transaction for an order cancellation when the relayer returns a bad hash", async () => {
  const { w, internals, saved } = wallet();
  const input = note(61, 100n);
  const id = hex(10);
  w.state.intents.push({ id, nullifiers: [input.nf] } as IntentRecord);
  const tx = hex(99);
  internals.landed = async () =>
    new PoolView({ number: 8, hash: hex(8), timestamp: 1100 }, [
      {
        event: "Transact",
        nf: [input.nf, hex(2)],
        cm: [hex(3), hex(4), hex(5)],
        firstIndex: 0,
        memoHash: hex(0),
        hint: hex(0),
        index: 0,
        block: 8,
        tx,
      },
    ]);
  const relay = relayOf(
    "direct",
    0n,
    vi.fn(async () => ({ transactionHash: "pending" })),
  );
  const result = await w.cancelIntent(undefined, id, relay);
  expect(saved.at(-1)!.intents[0].cancelled).toBe(tx);
  expect(result.transactionHash).toBe(tx);
});
