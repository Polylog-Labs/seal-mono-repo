import { useEffect, useState } from "react";
import { Contract, ZeroAddress, formatUnits, type Provider } from "ethers";
import type { PoolPosition } from "./types";
import { boundedWalletRead } from "./account-access";
import { WalletForkMismatchError } from "./rpc";
import type { Config, TokenSymbol, WalletEvents } from "./types";
import { walletNetworkReader, type ConnectedWallet } from "./wallet";

type Token = Pick<PoolPosition, "symbol" | "underlying" | "decimals">;
type Reader = Pick<Provider, "getBalance" | "call" | "getNetwork" | "getBlock">;

/** A wallet's public balances in tokens. One that couldn't be read is left out. */
export interface WalletBalances {
  tokens: Partial<Record<TokenSymbol, number>>;
  eth?: number;
}

export type WalletBalanceStatus =
  | "disconnected"
  | "loading"
  | "ready"
  | "wrong-network"
  | "wrong-fork"
  | "unavailable";

/**
 * Read through the wallet's own provider only: the app's RPC also syncs the private account and
 * must not see the public wallet beside it. A wallet on another network has no balances here.
 */
export async function readWalletBalances(
  provider: Reader,
  address: string,
  config: Config,
  tokens?: readonly Token[],
  events?: WalletEvents,
): Promise<WalletBalances | undefined> {
  const network = walletNetworkReader(provider, events);
  if ((await network.chainId()) !== config.chainId) return undefined;
  await network.checkFork(config);
  if (!tokens) return { tokens: {} };
  const quiet = (read: Promise<bigint>, decimals: number) =>
    boundedWalletRead(read).then(
      (value) => Number(formatUnits(value, decimals)),
      () => undefined,
    );
  const native = quiet(provider.getBalance(address), 18);
  const [eth, ...amounts] = await Promise.all([
    native,
    ...tokens.map((token) =>
      token.underlying === ZeroAddress
        ? native
        : quiet(
            new Contract(
              token.underlying,
              ["function balanceOf(address) view returns(uint256)"],
              provider as Provider,
            ).balanceOf(address) as Promise<bigint>,
            token.decimals,
          ),
    ),
  ]);
  return {
    tokens: Object.fromEntries(
      tokens.flatMap((token, i) =>
        amounts[i] === undefined ? [] : [[token.symbol, amounts[i]]],
      ),
    ),
    eth,
  };
}

/**
 * The connected wallet's balances, read again after an action (`busy` ends), when the wallet
 * changes network, and when the tab is returned to.
 */
export function useWalletBalances(
  connection: ConnectedWallet | undefined,
  config: Config,
  tokens: readonly Token[] | undefined,
  { enabled, busy }: { enabled: boolean; busy: boolean },
): { status: WalletBalanceStatus; balances?: WalletBalances } {
  const [read, setRead] = useState<{
    key: string;
    status: WalletBalanceStatus;
    balances?: WalletBalances;
  }>();
  const key = [
    config.deploymentId,
    config.rpcUrl,
    connection?.address,
    ...(tokens?.map((token) => token.underlying) ?? []),
  ].join(":");
  useEffect(() => {
    const provider = connection?.signer.provider;
    if (!enabled || busy || !connection || !provider) return;
    let latest = 0;
    const refresh = () => {
      const turn = ++latest;
      void readWalletBalances(
        provider,
        connection.address,
        config,
        tokens,
        connection.walletEvents,
      ).then(
        (balances) => {
          if (turn !== latest) return;
          setRead({
            key,
            status: balances ? "ready" : "wrong-network",
            balances,
          });
        },
        (error: unknown) => {
          if (turn === latest)
            setRead({
              key,
              status:
                error instanceof WalletForkMismatchError
                  ? "wrong-fork"
                  : "unavailable",
            });
        },
      );
    };
    refresh();
    const events = connection.walletEvents;
    const chainChanged = () => {
      setRead(undefined);
      refresh();
    };
    events?.on?.("chainChanged", chainChanged);
    window.addEventListener("focus", refresh);
    return () => {
      latest = -1;
      events?.removeListener?.("chainChanged", chainChanged);
      window.removeEventListener("focus", refresh);
    };
    // `key` stands for the tokens, which are a new array on each render.
  }, [connection, config, key, enabled, busy]);
  if (!connection) return { status: "disconnected" };
  if (!connection.signer.provider) return { status: "unavailable" };
  return read?.key === key ? read : { status: "loading" };
}
