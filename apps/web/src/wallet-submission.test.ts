import * as ethersV6 from "ethers";
import * as providers from "ethers";
import { afterEach, expect, it, vi } from "vitest";
import { sendWalletTransaction, WalletProvider } from "./wallet-submission";

const owner = `0x${"11".repeat(20)}`;
const to = `0x${"22".repeat(20)}`;
const hash = `0x${"ab".repeat(32)}`;
const request = { to, nonce: 7, data: "0x1234", value: 0, gasLimit: 100000 };
const transaction = {
  hash,
  from: owner,
  to,
  nonce: 7,
  data: "0x1234",
  value: ethersV6.getBigInt(0),
} as providers.TransactionResponse;
afterEach(() => vi.restoreAllMocks());

async function wallet() {
  const rpc = vi.fn(async ({ method }: { method: string }) => {
    if (method === "eth_chainId") return "0xaa36a7";
    if (method === "eth_accounts") return [owner];
    if (method === "eth_blockNumber") return "0xa";
    if (method === "eth_sendTransaction") return hash;
    throw new Error(`Unexpected RPC ${method}`);
  });
  const provider = new WalletProvider({ request: rpc }, 11155111);
  return { provider, rpc, signer: await provider.getSigner(owner) };
}

function indexedTransaction(provider: providers.Provider) {
  return new providers.TransactionResponse(
    {
      ...transaction,
      blockNumber: null,
      blockHash: null,
      index: 0,
      type: 0,
      gasLimit: 100000n,
      gasPrice: 1n,
      maxFeePerGas: null,
      maxPriorityFeePerGas: null,
      chainId: 11155111n,
      signature: ethersV6.Signature.from({
        r: ethersV6.toBeHex(1, 32),
        s: ethersV6.toBeHex(1, 32),
        v: 27,
      }),
      accessList: null,
    },
    provider,
  );
}

it("reports the broadcast hash while ethers is still waiting for the wallet RPC to index it", async () => {
  const f = await wallet();
  let indexed!: (tx: providers.TransactionResponse) => void;
  vi.spyOn(f.provider, "getTransaction").mockImplementation(
    () =>
      new Promise((resolve) => {
        indexed = resolve;
      }),
  );
  const broadcast = vi.fn(async () => {});
  let resolved = false;
  const sending = sendWalletTransaction(f.signer, request, broadcast).then(
    (tx) => {
      resolved = true;
      return tx;
    },
  );
  await vi.waitFor(() =>
    expect(broadcast).toHaveBeenCalledExactlyOnceWith(hash),
  );
  await vi.waitFor(() => expect(indexed).toBeTypeOf("function"));
  expect(resolved).toBe(false);
  indexed(indexedTransaction(f.provider));
  const tx = await sending;
  expect(tx).toMatchObject(transaction);
  expect(tx.wait).toBeTypeOf("function");
  expect(broadcast).toHaveBeenCalledTimes(1);
  expect(
    f.rpc.mock.calls.filter(([r]) => r.method === "eth_sendTransaction"),
  ).toHaveLength(1);
  // Exercise the real ethers receipt waiter on the returned transaction.
  const receipt = {
    status: 1,
    blockNumber: 11,
  } as providers.TransactionReceipt;
  const waiting = vi
    .spyOn(f.provider, "getTransactionReceipt")
    .mockResolvedValue(receipt);
  await expect(tx.wait()).resolves.toBe(receipt);
  expect(waiting).toHaveBeenCalledWith(hash);
});

it("does not report a rejected wallet request and removes its observer before a retry", async () => {
  const f = await wallet();
  const original = f.rpc.getMockImplementation()!;
  f.rpc.mockImplementation(async (args) => {
    if (args.method === "eth_sendTransaction")
      throw { code: 4001, message: "User rejected" };
    return original(args);
  });
  const rejected = vi.fn(async () => {});
  await expect(
    sendWalletTransaction(f.signer, request, rejected),
  ).rejects.toMatchObject({ code: "ACTION_REJECTED" });
  expect(rejected).not.toHaveBeenCalled();
  f.rpc.mockImplementation(original);
  vi.spyOn(f.provider, "getTransaction").mockResolvedValue(
    indexedTransaction(f.provider),
  );
  const accepted = vi.fn(async () => {});
  await sendWalletTransaction(f.signer, request, accepted);
  expect(accepted).toHaveBeenCalledExactlyOnceWith(hash);
  expect(rejected).not.toHaveBeenCalled();
});

it("ignores hashes for other wallet accounts or nonces", async () => {
  const f = await wallet();
  const observed = vi.fn(async () => {});
  const stop = f.provider.watchBroadcast(owner, 7, observed);
  await f.provider.send("eth_sendTransaction", [{ from: to, nonce: "0x7" }]);
  await f.provider.send("eth_sendTransaction", [{ from: owner, nonce: "0x8" }]);
  expect(observed).not.toHaveBeenCalled();
  await f.provider.send("eth_sendTransaction", [{ from: owner, nonce: "0x7" }]);
  expect(observed).toHaveBeenCalledExactlyOnceWith(hash);
  stop();
});

it.each([
  [1, false],
  [11155111, true],
  [31339, false],
] as const)(
  "recovers a refused send on chain %i only with the reviewed account (switched=%s)",
  async (chainId, switched) => {
    const { provider, rpc } = await wallet();
    provider.expectedChainId = chainId;
    let authorized = false;
    const sends: unknown[] = [];
    rpc.mockImplementation(async (request) => {
      if (request.method === "eth_chainId") return "0x" + chainId.toString(16);
      if (request.method === "wallet_requestPermissions") {
        authorized = true;
        return [];
      }
      if (request.method === "eth_accounts") return [switched ? to : owner];
      if (request.method === "eth_sendTransaction") {
        sends.push(request);
        if (!authorized)
          throw Object.assign(new Error("Unauthorized"), { code: 4100 });
        return hash;
      }
      throw new Error(request.method);
    });
    const submitted = provider.send("eth_sendTransaction", [
      { from: owner, to },
    ]);
    if (switched) {
      await expect(submitted).rejects.toThrow(
        "funding account or network changed",
      );
      expect(sends).toHaveLength(1);
    } else {
      await expect(submitted).resolves.toBe(hash);
      expect(sends).toHaveLength(2);
      expect(sends[1]).toMatchObject({ params: [{ from: owner, to }] });
    }
  },
);
