import { accountRpc } from "./rpc";
import * as providers from "ethers";
import * as utils from "ethers";
import type { Config, Session } from "./types";
import { en } from "../../shared/i18n/core";
import { restoreInjectedWallet } from "./injected-wallets";
import { WALLET_CONNECTION_KEY as KEY, forgetWallet } from "./wallet-cache";
export { forgetWallet } from "./wallet-cache";

export type WalletKind = "injected" | "local-funding" | number;
export type WalletLink = Pick<
  Session,
  | "address"
  | "name"
  | "connector"
  | "walletEvents"
  | "disconnect"
  | "providerId"
> & { kind: WalletKind };

export function rememberWallet(
  session: Pick<
    Session,
    | "address"
    | "name"
    | "connector"
    | "walletEvents"
    | "disconnect"
    | "providerId"
  >,
  kind: WalletKind,
  config: Config,
): WalletLink {
  const link: WalletLink = {
    address: session.address,
    name: session.name,
    connector: session.connector,
    walletEvents: session.walletEvents,
    disconnect: session.disconnect,
    kind,
    providerId: session.providerId,
  };
  // Public connection metadata only. Optional device keys live separately in
  // IndexedDB; signatures and key bytes are never stored in this link.
  try {
    localStorage.setItem(
      KEY,
      JSON.stringify({
        address: link.address,
        kind,
        chainId: config.chainId,
        deploymentId: config.deploymentId,
        providerId: session.providerId,
      }),
    );
  } catch {
    /* A blocked optional cache must not break a connection. */
  }
  return link;
}
export async function disconnectRememberedWallet(_config: Config) {
  // Only public connection metadata is removed. Never initialize an old relay
  // session just to disconnect it; encrypted vaults and device keys stay intact.
  forgetWallet();
}

export async function restoreWallet(
  config: Config,
): Promise<WalletLink | null> {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) || "null");
    if (
      !saved ||
      saved.chainId !== config.chainId ||
      saved.deploymentId !== config.deploymentId ||
      !utils.isAddress(saved.address)
    )
      return null;
    let accounts: string[], chainId: number, link: Omit<WalletLink, "address">;
    if (saved.kind === "injected") {
      const wallet = await restoreInjectedWallet(saved.providerId);
      if (!wallet) return null;
      const provider = new providers.BrowserProvider(wallet.provider, "any");
      [accounts, chainId] = await Promise.all([
        provider.send("eth_accounts", []),
        provider.send("eth_chainId", []).then(Number),
      ]);
      link = {
        kind: "injected",
        name: wallet.name,
        connector: "injected",
        walletEvents: wallet.provider,
        providerId: wallet.id,
      };
    } else if (
      (saved.kind === "local-funding" || [1, 2, 3].includes(saved.kind)) &&
      isLocalConfig(config)
    ) {
      const index = saved.kind === "local-funding" ? 1 : saved.kind;
      const provider = accountRpc(config);
      if (
        !(await provider.send("web3_clientVersion", []))
          .toLowerCase()
          .includes("anvil")
      )
        return null;
      accounts = [
        await (
          await provider.getSigner(localAccount(config, index))
        ).getAddress(),
      ];
      chainId = Number((await provider.getNetwork()).chainId);
      link = {
        kind: saved.kind,
        name:
          saved.kind === "local-funding"
            ? en("Local test wallet")
            : ["", "Alice", "Bob", "Charlie"][index],
        connector: "local",
      };
    } else return null;
    if (
      !Number.isSafeInteger(chainId) ||
      chainId <= 0 ||
      accounts[0]?.toLowerCase() !== saved.address.toLowerCase()
    )
      return null;
    return { ...link, address: utils.getAddress(accounts[0]) };
  } catch {
    return null;
  }
}
import { isLocalConfig, localAccount } from "./config";
