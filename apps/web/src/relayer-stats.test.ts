import { Interface, type Provider } from "ethers";
import { INTENT_ADAPTER_ABI } from "@seal-pool/sdk";
import { expect, it, vi } from "vitest";
import { verifiedFills } from "./relayer-stats";
import { advertisedMarkup } from "./relayer-availability";

it("reads percentage points from advertised basis points, including free and operation-specific rates", () => {
  expect(advertisedMarkup({ serviceMarkupBps: 0 })).toBe("0%");
  expect(
    advertisedMarkup({
      serviceMarkupBps: 1025,
      operations: { withdraw: {}, transfer: { serviceMarkupBps: 150 } },
    }),
  ).toBe("1.5–10.25%");
  expect(advertisedMarkup({ serviceMarkupBps: -1 })).toBeUndefined();
  expect(advertisedMarkup(undefined)).toBeUndefined();
});

const addr = (byte: string) => "0x" + byte.repeat(20);
const hash = (byte: string) => "0x" + byte.repeat(32);
const solver = { contract: addr("ab"), filler: addr("cd") };
const adapter = addr("ee");
const abi = new Interface(INTENT_ADAPTER_ABI);
const blockHash = hash("aa");
const tx = hash("dd");
const otherTx = hash("ff");
const fill = (id: string, contract = solver.contract) => ({
  address: adapter,
  ...abi.encodeEventLog("IntentFilled", [
    hash(id),
    contract,
    adapter,
    adapter,
    10,
    11,
    1,
    11,
    hash("99"),
  ]),
});

it("counts distinct adapter fills in a batch and excludes other callers of the same solver contract", async () => {
  const getLogs = vi
    .fn()
    .mockResolvedValue(
      [tx, tx, otherTx].map((transactionHash) => ({
        blockNumber: 1900,
        blockHash,
        transactionHash,
      })),
    );
  const getTransactionReceipt = vi.fn(async (h: string) => ({
    hash: h,
    blockHash,
    status: 1,
    from: h === tx ? solver.filler : adapter,
    logs: [
      fill("11"),
      fill("22"),
      fill("11"),
      { ...fill("33"), address: solver.contract },
      fill("44", adapter),
    ],
  }));
  const rpc = {
    getBlock: vi.fn().mockResolvedValue({ number: 2000, hash: blockHash }),
    getLogs,
    getTransactionReceipt,
  };
  const read = () =>
    verifiedFills(
      rpc as unknown as Provider,
      adapter,
      100,
      solver,
      new AbortController().signal,
    );
  expect(await read()).toMatchObject({
    first: 1001,
    last: 2000,
    count: 2,
    evidence: [{ hash: tx, count: 2 }],
  });
  expect(rpc.getBlock).toHaveBeenCalledWith("finalized");
  expect(getLogs).toHaveBeenCalledWith(
    expect.objectContaining({
      address: adapter,
      fromBlock: 1001,
      toBlock: 2000,
    }),
  );
  expect(getTransactionReceipt).toHaveBeenCalledTimes(2);
  getTransactionReceipt.mockRejectedValueOnce(new Error("RPC offline"));
  await expect(read()).rejects.toThrow("RPC offline");
  getLogs.mockResolvedValueOnce([]);
  expect(await read()).toMatchObject({ count: 0, evidence: [] });
});
