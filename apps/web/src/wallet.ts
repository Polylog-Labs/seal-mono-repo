import { en } from "../../shared/i18n/core";
import { accountRpc, assertWalletFork, WalletForkMismatchError } from "./rpc";
import * as providers from "ethers";
import * as utils from "ethers";
import { isLocalConfig, localAccount } from "./config";
import type { Config, Session, WalletEvents } from "./types";
import type { Signer } from "ethers";
import { WalletProvider } from "./wallet-submission";
import { requestWalletPermission, boundedWalletRead } from "./account-access";
import {
  selectedInjectedWallet,
  type InjectedWallet,
} from "./injected-wallets";

export type ConnectedWallet = Pick<
  Session,
  | "signer"
  | "name"
  | "address"
  | "connector"
  | "walletEvents"
  | "disconnect"
  | "providerId"
> & { signer: Signer };

type WalletNetworkOptions = {
  onProgress?: (message: string) => void;
  forkRpcAdded?: boolean;
  signal?: AbortSignal;
};

export async function unlockWallet(
  wallet: ConnectedWallet,
  config: Config,
  options: WalletNetworkOptions = {},
) {
  options.signal?.throwIfAborted();
  // A browser wallet only funds deposits; private accounts open by their device password.
  if (wallet.connector !== "local")
    throw new Error("Open your private account with its device password.");
  await ensureWalletNetwork(wallet, config, options);
  options.onProgress?.(en("Unlocking your encrypted account…"));
  const { openLocalPersona } = await import("./storage");
  const session = await openLocalPersona(wallet.signer, wallet.name, config);
  return Object.assign(session, {
    connector: wallet.connector,
    providerId: wallet.providerId,
    walletEvents: wallet.walletEvents,
    disconnect: wallet.disconnect,
  });
}
export async function connectLocal(
  config: Config,
  index: number,
): Promise<ConnectedWallet> {
  if (!isLocalConfig(config))
    throw new Error("Local accounts are only available on a local test chain.");
  const provider = accountRpc(config);
  if (
    !(await provider.send("web3_clientVersion", []))
      .toLowerCase()
      .includes("anvil")
  )
    throw new Error("Local accounts require Anvil.");
  if (
    Number(await provider.send("eth_chainId", [])) !== config.chainId ||
    (config.fork &&
      (
        await provider.getBlock(config.fork.blockNumber)
      )?.hash?.toLowerCase() !== config.fork.blockHash.toLowerCase())
  )
    throw new Error("Local fork identity changed. Reload network settings.");
  const signer = await provider.getSigner(localAccount(config, index));
  return {
    signer,
    address: await signer.getAddress(),
    name: ["", "Alice", "Bob", "Charlie"][index],
    connector: "local",
  };
}
export async function connectInjected(
  config: Config,
  selected?: InjectedWallet,
  existingAddress?: string,
  reusePermission = false,
): Promise<ConnectedWallet> {
  const wallet = selected || selectedInjectedWallet();
  if (!wallet)
    throw new Error(
      "Choose a detected wallet, or open this page in your wallet’s browser.",
    );
  // Request accounts directly from the chosen extension. Connecting does not
  // depend on the public RPC, a SEAL deployment, chain switching, or signing.
  let accounts =
    existingAddress || reusePermission
      ? await boundedWalletRead(
          wallet.provider.request!({ method: "eth_accounts", params: [] }),
        )
      : undefined;
  if (!existingAddress && (!Array.isArray(accounts) || !accounts.length))
    accounts = await requestWalletPermission(wallet.provider, () =>
      wallet.provider.request!({ method: "eth_requestAccounts", params: [] }),
    );
  if (!Array.isArray(accounts) || !accounts.length)
    throw new Error("No account was shared. Open your wallet and try again.");
  if (
    existingAddress &&
    accounts[0].toLowerCase() !== existingAddress.toLowerCase()
  )
    throw new Error("Wallet account changed. Reconnect before unlocking.");
  const address = utils.getAddress(accounts[0]);
  return {
    // Accounts were checked above. Constructing the signer keeps connection
    // independent of chain detection and avoids a second permission request.
    signer: injectedSigner(wallet.provider, address, config),
    address,
    name: wallet.name,
    connector: "injected",
    providerId: wallet.id,
    walletEvents: wallet.provider,
  };
}

function injectedSigner(
  provider: providers.Eip1193Provider,
  address: string,
  config: Config,
) {
  const browser = new WalletProvider(provider, "any");
  browser.expectedChainId = config.chainId;
  browser.expectedChainName = config.chainName;
  return new providers.JsonRpcSigner(browser, address);
}

/** Reset ethers' cached chain and read state after the wallet has switched networks. */
export function refreshWalletProvider(wallet: ConnectedWallet, config: Config) {
  const provider = wallet.walletEvents as providers.Eip1193Provider | undefined;
  return provider?.request
    ? { ...wallet, signer: injectedSigner(provider, wallet.address, config) }
    : { ...wallet };
}

export function walletNetworkReader(
  provider: Pick<providers.Provider, "getNetwork" | "getBlock"> &
    Partial<Pick<providers.BrowserProvider, "send">>,
  events?: WalletEvents,
) {
  const injected = events as providers.Eip1193Provider | undefined;
  return {
    chainId: () =>
      boundedWalletRead(
        injected?.request
          ? injected.request({ method: "eth_chainId", params: [] }).then(Number)
          : provider.send
            ? provider.send("eth_chainId", []).then(Number)
            : provider.getNetwork().then((network) => Number(network.chainId)),
      ),
    checkFork: (config: Config) =>
      boundedWalletRead(
        assertWalletFork(
          config,
          injected?.request
            ? {
                getBlock: (block) =>
                  injected
                    .request({
                      method: "eth_getBlockByNumber",
                      params: [utils.toQuantity(block), false],
                    })
                    .catch(() => null),
              }
            : provider,
        ),
      ),
  };
}
export async function ensureWalletNetwork(
  wallet: ConnectedWallet,
  config: Config,
  { onProgress, forkRpcAdded = false }: WalletNetworkOptions = {},
) {
  const provider = wallet.signer.provider as providers.BrowserProvider;
  const injected = wallet.walletEvents as providers.Eip1193Provider | undefined;
  const request = (method: string, params: unknown[]) =>
    injected?.request
      ? injected.request({ method, params })
      : provider.send(method, params);
  const chainId = `0x${config.chainId.toString(16)}`;
  const reader = walletNetworkReader(provider, wallet.walletEvents);
  const currentChainId = reader.chainId;
  const localFork = config.local && config.fork && wallet.connector !== "local";
  const addNetwork = async () => {
    onProgress?.(
      localFork
        ? en("Approve adding the local fork RPC in your wallet…")
        : en("Approve adding the network in your wallet…"),
    );
    await request("wallet_addEthereumChain", [
      {
        chainId,
        chainName: config.chainName,
        rpcUrls: [config.walletRpcUrl || config.rpcUrl],
        nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      },
    ]);
    forkRpcAdded = Boolean(localFork);
  };
  const switchNetwork = () =>
    request("wallet_switchEthereumChain", [{ chainId }]);

  const sharesSourceChainId =
    config.fork && (config.fork.chainId ?? config.chainId) === config.chainId;
  if (
    localFork &&
    sharesSourceChainId &&
    !forkRpcAdded &&
    (await currentChainId()) !== config.chainId
  )
    await addNetwork();
  if ((await currentChainId()) !== config.chainId) {
    onProgress?.(en("Approve the network switch in your wallet…"));
    try {
      await switchNetwork();
    } catch (error) {
      const failure = error as {
        code?: number | string;
        message?: string;
        error?: { code?: number; message?: string };
        info?: { error?: { code?: number; message?: string } };
      };
      const reason = failure.info?.error ?? failure.error ?? failure;
      const code = Number(reason.code);
      if (
        code !== 4902 &&
        !(
          code === -32603 &&
          /^Unrecognized chain ID\b/i.test(reason.message ?? "")
        )
      )
        throw error;
      await addNetwork();
      // Some wallets add a network without selecting it.
      if ((await currentChainId()) !== config.chainId) await switchNetwork();
    }
  }
  if ((await currentChainId()) !== config.chainId)
    throw new Error(`Switch your wallet to ${config.chainName}.`);
  onProgress?.(en("Checking your wallet’s network…"));
  try {
    await reader.checkFork(config);
  } catch (error) {
    if (!(error instanceof WalletForkMismatchError) || !localFork) throw error;
    if (!forkRpcAdded) {
      await addNetwork();
      if ((await currentChainId()) !== config.chainId) await switchNetwork();
      if ((await currentChainId()) !== config.chainId)
        throw new Error(`Switch your wallet to ${config.chainName}.`);
      try {
        await reader.checkFork(config);
        return;
      } catch (retryError) {
        if (!(retryError instanceof WalletForkMismatchError)) throw retryError;
      }
    }
    throw new WalletForkMismatchError(config, true);
  }
}
