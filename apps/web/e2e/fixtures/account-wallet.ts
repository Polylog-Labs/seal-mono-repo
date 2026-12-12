import { Wallet, type BaseWallet } from "ethers";
import * as utils from "ethers";
import type { BrowserContext, Page } from "@playwright/test";

/** What the wallet's node answers for token reads, as the pool fixture's RPC does: no
 * allowance or permit nonce, and 1,000 tokens (6 decimals) of balance. */
const TOKEN_READS = new Map(
  (
    [
      ["allowance(address,address)", 0n],
      ["nonces(address)", 0n],
      ["balanceOf(address)", 1000_000000n],
    ] as const
  ).map(([signature, value]) => [
    utils.id(signature).slice(0, 10),
    utils.toBeHex(value, 32),
  ]),
);

/** No transactions, funds or live chain required. Count requests, never signatures. */
export async function accountWallet(
  context: BrowserContext,
  options: {
    wallets?: BaseWallet[];
    rainbow?: boolean;
  } = {},
) {
  const wallets = options.wallets || [
    Wallet.createRandom(),
    Wallet.createRandom(),
  ];
  let account = 0;
  let chain = 11155111;
  let locked = false;
  let signatures = 0;
  let permissions = 0;
  let networkDelay: Promise<void> | undefined;
  let settleNetwork: (() => void) | undefined;
  await context.exposeFunction(
    "accountWalletRequest",
    async ({ method, params = [] }: { method: string; params?: any[] }) => {
      if (method === "eth_accounts")
        return locked ? [] : [wallets[account].address];
      if (method === "eth_requestAccounts") {
        permissions++;
        return [wallets[account].address];
      }
      if (method === "eth_chainId") return utils.toQuantity(chain);
      if (method === "net_version") return String(chain);
      if (method === "wallet_switchEthereumChain") {
        await networkDelay;
        chain = Number(params[0].chainId);
        return null;
      }
      if (method === "personal_sign") {
        signatures++;
        throw new Error("Unexpected account signature request");
      }
      // A real wallet answers reads through its own node, and the app reads the funding
      // wallet's balance and allowance only that way.
      if (method === "eth_call") {
        const word = TOKEN_READS.get(
          String(params[0]?.data ?? "").slice(0, 10),
        );
        if (word) return word;
        throw new Error("Wallet test does not allow this call");
      }
      if (method === "eth_getBalance") return utils.toQuantity(10n ** 18n);
      if (method === "eth_blockNumber") return "0x1";
      throw new Error("Wallet test does not allow " + method);
    },
  );
  await context.addInitScript((rainbow) => {
    const listeners = new Map<string, Set<(value: unknown) => void>>();
    const provider = {
      isMetaMask: true,
      request: (args: unknown) => (window as any).accountWalletRequest(args),
      on: (event: string, callback: (value: unknown) => void) => {
        if (!listeners.has(event)) listeners.set(event, new Set());
        listeners.get(event)!.add(callback);
      },
      removeListener: (event: string, callback: (value: unknown) => void) =>
        listeners.get(event)?.delete(callback),
    };
    if (rainbow) {
      const brave = {
        request: () => {
          throw new Error("Brave wallet must not be used for Rainbow");
        },
      };
      Object.defineProperty(window, "ethereum", { value: brave });
      const announce = () => {
        for (const [rdns, name, wallet] of [
          ["com.brave.wallet", "Brave Wallet", brave],
          ["me.rainbow", "Rainbow", provider],
        ] as const)
          window.dispatchEvent(
            new CustomEvent("eip6963:announceProvider", {
              detail: { info: { rdns, name }, provider: wallet },
            }),
          );
      };
      window.addEventListener("eip6963:requestProvider", announce);
      announce();
    } else Object.defineProperty(window, "ethereum", { value: provider });
    (window as any).walletEvent = (event: string, value: unknown) =>
      listeners.get(event)?.forEach((callback) => callback(value));
  }, Boolean(options.rainbow));
  const emit = (page: Page, name: string, value: unknown) =>
    page.evaluate(
      ({ name, value }) => (window as any).walletEvent(name, value),
      { name, value },
    );
  return {
    delayNetwork: () => {
      networkDelay = new Promise<void>((resolve) => {
        settleNetwork = resolve;
      });
    },
    settleNetwork: () => {
      settleNetwork?.();
      networkDelay = undefined;
    },
    signatures: () => signatures,
    permissions: () => permissions,
    addresses: wallets.map((wallet) => wallet.address),
    account: async (page: Page, value: number) => {
      account = value;
      await emit(page, "accountsChanged", [wallets[value].address]);
    },
    lock: async (page: Page, value: boolean) => {
      locked = value;
      await emit(
        page,
        "accountsChanged",
        value ? [] : [wallets[account].address],
      );
    },
    chain: async (page: Page, value: number) => {
      chain = value;
      await emit(page, "chainChanged", utils.toQuantity(value));
    },
  };
}
