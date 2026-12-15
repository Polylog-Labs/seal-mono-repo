import { beforeEach, expect, it, vi } from "vitest";
import {
  Network,
  Transaction,
  keccak256,
  verifyMessage,
  verifyTypedData,
  type Provider,
} from "ethers";
import {
  addWallet,
  appWalletProvider,
  openWallets,
  removeWallet,
  savedWallets,
  walletFromKey,
  walletFromPhrase,
  type WalletAccess,
} from "./app-wallet";

// Hardhat's public test phrase and its first key: known addresses, never funded on a real chain.
const PHRASE = "test test test test test test test test test test test junk";
const FIRST = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const SECOND = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const FIRST_KEY =
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const CHAIN = 11155111;
const ACCOUNT = "0x00000000000000000000000000000000000000aa";

const aesKey = () =>
  crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);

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

beforeEach(() => {
  const items = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
  });
});

it("reads a seed phrase at the standard path, account by account, as other wallets do", () => {
  expect(walletFromPhrase(PHRASE).address).toBe(FIRST);
  expect(walletFromPhrase(` 1. ${PHRASE.toUpperCase()}\n`, 1).address).toBe(
    SECOND,
  );
  expect(() => walletFromPhrase("test test test")).toThrow("This one has 3.");
  expect(() => walletFromPhrase(PHRASE.replace(/junk$/, "test"))).toThrow(
    "valid seed phrase",
  );
  expect(() => walletFromPhrase(PHRASE, -1)).toThrow("account number");
});

it("reads a private key with or without 0x, and nothing else", () => {
  expect(walletFromKey(FIRST_KEY).address).toBe(FIRST);
  expect(walletFromKey(` ${FIRST_KEY.slice(2)} `).address).toBe(FIRST);
  expect(() => walletFromKey(FIRST_KEY.slice(0, 40))).toThrow("64");
  expect(() => walletFromKey(`0x${"0".repeat(64)}`)).toThrow("isn’t valid");
});

it("keeps imported secrets encrypted, derives recovery wallets again, and opens only with the key", async () => {
  const key = await aesKey();
  const access: WalletAccess = {
    account: ACCOUNT,
    encryptionKey: key,
    words: async () => PHRASE,
  };
  const { provider } = stubRpc();
  const rpc = () => provider;
  const fromWords = await addWallet(access, CHAIN, rpc, {
    kind: "recovery",
    index: 1,
  });
  expect(fromWords.address).toBe(SECOND);
  const imported = await addWallet(access, CHAIN, rpc, {
    kind: "key",
    key: FIRST_KEY,
  });
  expect(imported.injected.id).toBe(`app:${FIRST.toLowerCase()}`);

  const stored = localStorage.getItem(`seal:app-wallets:v1:${ACCOUNT}`)!;
  expect(stored).not.toContain(FIRST_KEY.slice(2));
  expect(stored).not.toContain("junk");
  const records = savedWallets(ACCOUNT);
  expect(records.find((r) => r.kind === "recovery")?.sealed).toBeUndefined();
  expect(records.find((r) => r.kind === "key")?.sealed).toBeDefined();

  const reopened = await openWallets(access, CHAIN, rpc);
  expect(reopened.map((w) => w.address).sort()).toEqual([FIRST, SECOND].sort());

  // Another account's key opens the derived wallet (no secret) and nothing imported.
  const other = await openWallets(
    { ...access, encryptionKey: await aesKey() },
    CHAIN,
    rpc,
  );
  expect(other.map((w) => w.address)).toEqual([SECOND]);

  removeWallet(ACCOUNT, FIRST);
  expect(savedWallets(ACCOUNT).map((r) => r.address)).toEqual([SECOND]);
});

it("answers as a wallet: its account, SEAL's chain, signatures only for itself", async () => {
  const { provider: rpc } = stubRpc();
  const wallet = appWalletProvider(walletFromKey(FIRST_KEY), CHAIN, () => rpc);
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
  const wallet = appWalletProvider(walletFromKey(FIRST_KEY), CHAIN, () => rpc);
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
