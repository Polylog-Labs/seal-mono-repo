/**
 * A transaction the app asks a browser wallet to send names the network it was reviewed for, and
 * the wallet's network is compared with it right before each send: a deposit reviewed on Ethereum
 * is never asked for on Base because the site's network changed after the review's check (one
 * network per site, as MetaMask keeps it, shared by SEAL's tabs).
 */
import { expect, it } from "vitest";
import { JsonRpcProvider, ZeroAddress, toBeHex } from "ethers";
import { PositionWallet, emptyPositionWalletState } from "@seal-pool/sdk/stark";
import { loadNodeProver } from "../../../seal-pool/packages/sdk/src/stark/testProver";
import { connectInjected, ensureWalletNetwork } from "./wallet";
import { SealAccountWallet } from "./seal-account";
import type { Config } from "./types";

const h = await loadNodeProver();
const ME = "abandon ".repeat(23) + "art";
const POOL = "0x00000000000000000000000000000000000000A1";
const USER = "0x" + "ab".repeat(20);
const hex = (n: number | bigint) => toBeHex(n, 32);
const ETH = {
  id: hex(0),
  token: ZeroAddress,
  mode: "idle",
  symbol: "ETH",
  decimals: 18,
} as const;
const FIVE = 5n * 10n ** 18n;

/** An injected wallet as MetaMask answers one site: one selected network for the whole origin. */
function injected() {
  const wallet = {
    chain: 1,
    sent: [] as { chain: number; tx: Record<string, string> }[],
  };
  const request = async ({
    method,
    params,
  }: {
    method: string;
    params?: unknown[];
  }): Promise<unknown> => {
    switch (method) {
      case "eth_chainId":
        return "0x" + wallet.chain.toString(16);
      case "net_version":
        return String(wallet.chain);
      case "eth_accounts":
      case "eth_requestAccounts":
        return [USER];
      case "wallet_switchEthereumChain":
        wallet.chain = Number((params![0] as { chainId: string }).chainId);
        return null;
      // No code at the pool's address on the other chain: a plain transfer, which succeeds.
      case "eth_estimateGas":
        return "0x7530";
      case "eth_blockNumber":
        return "0x10";
      case "eth_sendTransaction": {
        const tx = params![0] as Record<string, string>;
        // What wallets check when the site names a chain.
        if (tx.chainId !== undefined && Number(tx.chainId) !== wallet.chain)
          throw Object.assign(
            new Error("active chainId is different than the one provided"),
            { code: -32602 },
          );
        wallet.sent.push({ chain: wallet.chain, tx });
        throw Object.assign(new Error("stop here"), { code: 4001 });
      }
      default:
        throw new Error("unexpected " + method);
    }
  };
  return { wallet, provider: { request, on() {}, removeListener() {} } };
}

async function setup() {
  const { wallet, provider } = injected();
  const config = {
    chainId: 1,
    chainName: "Ethereum",
    rpcUrl: "https://rpc.example",
    local: false,
  } as unknown as Config;
  const connection = await connectInjected(config, {
    id: "x",
    name: "Wallet",
    provider,
  } as never);
  const rpc = new JsonRpcProvider("http://127.0.0.1:1");
  rpc.destroy();
  const sdk = new PositionWallet({
    chainId: 1n,
    pool: POOL,
    deploymentBlock: 0,
    positions: [ETH],
    rpc,
    words: ME,
    helpers: h,
    prove: (() => {
      throw new Error("unused");
    }) as never,
    state: emptyPositionWalletState(1n, POOL),
    save: async () => {},
  });
  (sdk as unknown as { pool: unknown }).pool = {
    previewDeposit: async (_t: string, _m: number, a: bigint) => a,
  };
  return {
    wallet,
    config,
    connection,
    account: new SealAccountWallet(sdk, rpc),
  };
}

it("an ETH deposit reviewed for Ethereum is refused, not asked for on Base, when the site's network changed after the check", async () => {
  const { wallet, config, connection, account } = await setup();
  // PositionApp signer(): the network check before the slow steps of the review.
  await ensureWalletNetwork(connection, config);
  expect(wallet.chain).toBe(1);
  // Address screening can take up to 35 s on a cold page. Meanwhile SEAL's Base tab, the same
  // origin, runs its own check, and the person approves its switch.
  await ensureWalletNetwork(connection, {
    ...config,
    chainId: 8453,
    chainName: "Base",
  } as Config);
  expect(wallet.chain).toBe(8453);

  await expect(
    account.deposit(connection.signer, ETH.id, FIVE, 1n),
  ).rejects.toThrow("Switch your wallet to Ethereum.");
  expect(wallet.sent).toEqual([]);
});

it("the deposit the wallet is asked for names Ethereum", async () => {
  const { wallet, config, connection, account } = await setup();
  await ensureWalletNetwork(connection, config);
  await expect(
    account.deposit(connection.signer, ETH.id, FIVE, 1n),
  ).rejects.toThrow();
  expect(wallet.sent).toHaveLength(1);
  const [{ chain, tx }] = wallet.sent;
  expect(chain).toBe(1);
  expect(Number(tx.chainId)).toBe(1);
  expect(BigInt(tx.value)).toBe(FIVE);
  expect(tx.to.toLowerCase()).toBe(POOL.toLowerCase());
});
