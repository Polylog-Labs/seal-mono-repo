import { expect, it, vi } from "vitest";
import {
  Network,
  Transaction,
  keccak256,
  verifyMessage,
  verifyTypedData,
  type Provider,
} from "ethers";
import {
  appWalletProvider,
  openWallets,
  type WalletApproval,
} from "./app-wallet";
import {
  importedKey,
  importedPhrase,
  walletFromKey,
  withWallet,
  withoutWallet,
} from "./ethereum-wallets";

// Hardhat's public test phrase and its first key: known addresses, never funded on a real chain.
const PHRASE = "test test test test test test test test test test test junk";
const FIRST = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const SECOND = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const FIRST_KEY =
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
// Hardhat's second key, from the same phrase.
const SECOND_KEY =
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const CHAIN = 11155111;
/** Enough of a provider for a send: the network, and the signed transaction it is handed. */
function stubRpc() {
  const sent: string[] = [];
  const provider = {
    getNetwork: async () => new Network("sepolia", CHAIN),
    getTransactionCount: async () => 7,
    estimateGas: async () => 21000n,
    getFeeData: async () => ({
      gasPrice: null,
      maxFeePerGas: 2_000_000_000n,
      maxPriorityFeePerGas: 1_000_000_000n,
    }),
    resolveName: async (name: string) => name,
    broadcastTransaction: async (signed: string) => {
      sent.push(signed);
      return { hash: keccak256(signed) };
    },
  } as unknown as Provider;
  return { provider, sent };
}

it("answers as a wallet: its account, SEAL's chain, signatures only for itself", async () => {
  const { provider: rpc } = stubRpc();
  const wallet = appWalletProvider(
    walletFromKey(FIRST_KEY),
    CHAIN,
    () => rpc,
    async () => true,
  );
  const ask = (method: string, params?: unknown[]) =>
    wallet.request!({ method, params });
  expect(await ask("eth_requestAccounts")).toEqual([FIRST]);
  expect(await ask("eth_chainId")).toBe("0xaa36a7");
  expect(
    await ask("wallet_switchEthereumChain", [{ chainId: "0xaa36a7" }]),
  ).toBeNull();
  await expect(
    ask("wallet_switchEthereumChain", [{ chainId: "0x1" }]),
  ).rejects.toMatchObject({ code: 4902 });

  const signed = (await ask("personal_sign", [
    "0x68656c6c6f",
    FIRST,
  ])) as string;
  expect(verifyMessage("hello", signed)).toBe(FIRST);
  await expect(
    ask("personal_sign", ["0x68656c6c6f", SECOND]),
  ).rejects.toMatchObject({ code: 4100 });

  const typed = {
    domain: { name: "SEAL", version: "1", chainId: CHAIN },
    types: {
      EIP712Domain: [
        { name: "name", type: "string" },
        { name: "version", type: "string" },
        { name: "chainId", type: "uint256" },
      ],
      Note: [{ name: "amount", type: "uint256" }],
    },
    primaryType: "Note",
    message: { amount: "5" },
  };
  const typedSignature = (await ask("eth_signTypedData_v4", [
    FIRST,
    JSON.stringify(typed),
  ])) as string;
  expect(
    verifyTypedData(
      typed.domain,
      { Note: typed.types.Note },
      typed.message,
      typedSignature,
    ),
  ).toBe(FIRST);
  await expect(ask("eth_sign", [FIRST, "0x00"])).rejects.toMatchObject({
    code: 4200,
  });
});

it("signs and sends a transaction through the account's RPC, then stops when closed", async () => {
  const { provider: rpc, sent } = stubRpc();
  const wallet = appWalletProvider(
    walletFromKey(FIRST_KEY),
    CHAIN,
    () => rpc,
    async () => true,
  );
  const changed: unknown[] = [];
  wallet.on!("accountsChanged", (accounts) => changed.push(accounts));
  const hash = await wallet.request!({
    method: "eth_sendTransaction",
    params: [
      {
        from: FIRST.toLowerCase(),
        to: SECOND,
        value: "0x2386f26fc10000",
        data: "0x1234",
        gas: "0x7530",
      },
    ],
  });
  expect(sent).toHaveLength(1);
  const tx = Transaction.from(sent[0]);
  expect(hash).toBe(keccak256(sent[0]));
  expect(tx.from).toBe(FIRST);
  expect(tx.to).toBe(SECOND);
  expect(tx.value).toBe(10_000_000_000_000_000n);
  expect(tx.data).toBe("0x1234");
  expect(tx.gasLimit).toBe(30_000n);
  expect(tx.nonce).toBe(7);
  expect(tx.chainId).toBe(BigInt(CHAIN));

  wallet.close();
  expect(changed).toEqual([[]]);
  expect(await wallet.request!({ method: "eth_accounts", params: [] })).toEqual(
    [],
  );
  await expect(
    wallet.request!({ method: "personal_sign", params: ["0x00", FIRST] }),
  ).rejects.toMatchObject({ code: 4100 });
});

it("opens the account's kept wallets, and none it removed or whose key doesn't match", () => {
  const { provider } = stubRpc();
  let records = withWallet([], importedKey(FIRST_KEY, 1));
  records = withWallet(records, importedPhrase(PHRASE, 1, 2));
  const open = openWallets(records, CHAIN, () => provider);
  expect(open.map((w) => w.address)).toEqual([FIRST, SECOND]);
  expect(open[0].injected.id).toBe(`app:${FIRST.toLowerCase()}`);
  expect(open.map((w) => w.injected.name)).toEqual([
    "Imported key",
    "Imported wallet · HD/1",
  ]);
  const swapped = records.map((record) =>
    record.kind === "key" ? { ...record, privateKey: SECOND_KEY } : record,
  );
  expect(
    openWallets(swapped, CHAIN, () => provider).map((w) => w.address),
  ).toEqual([SECOND]);
  expect(
    openWallets(withoutWallet(records, FIRST, 3), CHAIN, () => provider).map(
      (w) => w.address,
    ),
  ).toEqual([SECOND]);
});

it("reviews the actual destination, value and maximum gas cost and sends nothing after rejection", async () => {
  const { provider, sent } = stubRpc();
  const approve = vi.fn<WalletApproval>().mockResolvedValue(false);
  const wallet = appWalletProvider(
    walletFromKey(FIRST_KEY),
    CHAIN,
    () => provider,
    approve,
  );
  await expect(
    wallet.request!({
      method: "eth_sendTransaction",
      params: [
        {
          from: FIRST,
          to: SECOND,
          value: "0x1",
          data: "0x1234",
        },
      ],
    }),
  ).rejects.toMatchObject({ code: 4001 });
  expect(approve.mock.calls[0][0]).toEqual({
    kind: "transaction",
    address: FIRST,
    chainId: CHAIN,
    to: SECOND,
    value: 1n,
    data: "0x1234",
    maxGasCost: 42000000000000n,
    nonce: 7,
  });
  expect(sent).toHaveLength(0);
});

it("declines a pending approval on lock and refuses cross-network requests", async () => {
  const { provider, sent } = stubRpc();
  const approve = vi
    .fn<WalletApproval>()
    .mockImplementation(async (_, signal) => {
      wallet.close();
      expect(signal.aborted).toBe(true);
      return true;
    });
  const wallet = appWalletProvider(
    walletFromKey(FIRST_KEY),
    CHAIN,
    () => provider,
    approve,
  );
  const tx = { from: FIRST, to: SECOND };
  await expect(
    wallet.request!({
      method: "eth_sendTransaction",
      params: [{ ...tx, chainId: "0x1" }],
    }),
  ).rejects.toMatchObject({ code: 4902 });
  await expect(
    wallet.request!({
      method: "eth_signTypedData_v4",
      params: [FIRST, { domain: { chainId: 1 } }],
    }),
  ).rejects.toMatchObject({ code: 4902 });
  expect(approve).not.toHaveBeenCalled();
  await expect(
    wallet.request!({ method: "eth_sendTransaction", params: [tx] }),
  ).rejects.toMatchObject({ code: 4100 });
  expect(approve).toHaveBeenCalledOnce();
  expect(sent).toHaveLength(0);
});

it("only signs messages and structured data after separate approval", async () => {
  const { provider } = stubRpc();
  const approve = vi.fn<WalletApproval>().mockResolvedValue(false);
  const wallet = appWalletProvider(
    walletFromKey(FIRST_KEY),
    CHAIN,
    () => provider,
    approve,
  );
  await expect(
    wallet.request!({ method: "personal_sign", params: ["hello", FIRST] }),
  ).rejects.toMatchObject({ code: 4001 });
  await expect(
    wallet.request!({
      method: "eth_signTypedData_v4",
      params: [
        FIRST,
        { domain: { chainId: CHAIN }, types: {}, message: { value: "42" } },
      ],
    }),
  ).rejects.toMatchObject({ code: 4001 });
  expect(approve.mock.calls.map(([review]) => review.kind)).toEqual([
    "message",
    "typed",
  ]);
});
