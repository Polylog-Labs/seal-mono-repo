import { expect, it } from "vitest";
import {
  applySavedSettlements,
  savedTransfer,
  settlementMessage,
  transferKey,
  mergeTransferRecords,
  validateTransferRecords,
  type TransferRecord,
} from "./transfer-records";
import type { AccountVault, Config, TransferFile } from "./types";

const record: TransferRecord = {
  chainId: 1,
  pool: `0x${"ab".repeat(20)}`,
  scope: "100",
  commitment: "101",
  nullifier: "102",
  recipientPayloadHash: "103",
  refundPayloadHash: "104",
  transferTxHash: `0x${"cd".repeat(32)}`,
  role: "recipient",
  observedBlock: 20,
  observedBlockHash: `0x${"ef".repeat(32)}`,
  settlement: {
    kind: "claimed",
    txHash: `0x${"11".repeat(32)}`,
    block: 19,
    blockHash: `0x${"22".repeat(32)}`,
    timestamp: 1_700_000_000,
  },
};
const file = {
  ...record,
  txHash: record.transferTxHash,
} as unknown as TransferFile;
const config = { chainId: 1, pool: record.pool } as Config;
const vault = {
  transferRecords: { [transferKey(file)]: record },
} as AccountVault;
it("recognizes a settled file locally with its settlement date, not its send date", () => {
  expect(savedTransfer(file, config, vault)).toEqual(record);
  expect(settlementMessage(record)).toBe(
    "You already deposited this into your balance on 14 Nov 2023, 22:13:20 UTC.",
  );
});
it("does not confuse another output of the same send transaction or another network", () => {
  expect(
    savedTransfer({ ...file, commitment: "105" }, config, vault),
  ).toBeUndefined();
  expect(
    savedTransfer({ ...file, chainId: 8453 }, config, vault),
  ).toBeUndefined();
  expect(
    savedTransfer({ ...file, recipientPayloadHash: "106" }, config, vault),
  ).toBeUndefined();
});
it("asks the recipient to contact the sender after a reclaim", () => {
  expect(
    settlementMessage({
      ...record,
      settlement: { ...record.settlement!, kind: "reclaimed" },
    }),
  ).toContain(
    "The sender reclaimed this transfer on 14 Nov 2023, 22:13:20 UTC. Ask them to send it again.",
  );
});
it("does not show an imported-and-claimed transfer as incoming when an older poll completes", () => {
  const poll = [{ commitment: 101n, spent: false }];
  const shown = applySavedSettlements(poll, vault.transferRecords, config, 18);
  expect(shown.filter((transfer) => !transfer.spent)).toEqual([]);
  expect(shown[0]).toMatchObject({ spent: true, settledAs: "claimed" });
  expect(poll[0].spent).toBe(false);
  expect(
    applySavedSettlements(
      poll,
      vault.transferRecords,
      { ...config, chainId: 8453 },
      18,
    )[0].spent,
  ).toBe(false);
  expect(
    applySavedSettlements(poll, vault.transferRecords, config, 21)[0].spent,
  ).toBe(false);
});
it("merges a confirmed claim over an earlier imported/unspent observation in either order", () => {
  const early = { ...record, observedBlock: 18, settlement: undefined };
  const key = transferKey(file);
  expect(mergeTransferRecords({ [key]: early }, vault.transferRecords)).toEqual(
    vault.transferRecords,
  );
  expect(mergeTransferRecords(vault.transferRecords, { [key]: early })).toEqual(
    vault.transferRecords,
  );
  const reorg = { ...record, observedBlock: 21, settlement: undefined };
  expect(
    mergeTransferRecords(vault.transferRecords, { [key]: reorg })![key]
      .settlement,
  ).toBeUndefined();
});
it("invalidates an orphaned transfer and rejects malformed imported evidence", () => {
  const missing = {
    ...record,
    observedBlock: 21,
    settlement: undefined,
    missing: true,
  };
  const records = mergeTransferRecords(vault.transferRecords, {
    [transferKey(file)]: missing,
  });
  expect(
    savedTransfer(file, config, { ...vault, transferRecords: records }),
  ).toBeUndefined();
  expect(() =>
    validateTransferRecords({
      [transferKey(file)]: {
        ...record,
        settlement: { ...record.settlement!, timestamp: NaN },
      },
    }),
  ).toThrow("settlement");
  expect(() =>
    validateTransferRecords({
      [transferKey(file)]: { ...record, commitment: "0101" },
    }),
  ).toThrow("identity");
});
