import { en } from "../../shared/i18n/core";
import * as providers from "ethers";
import * as utils from "ethers";
import { GuardedRpcProvider } from "@seal-pool/sdk";
import { retryRpcReadHeadLag } from "@seal-pool/sdk/rpc-retry";
import type { Config } from "./types";

export type MinedBlock = providers.Block & { hash: string };

const swapProviders = new WeakMap<Config, providers.JsonRpcProvider>();
const estimateProviders = new WeakMap<Config, providers.JsonRpcProvider>();
const accountProviders = new WeakMap<Config, providers.JsonRpcProvider>();
/** Foreground prices must not queue behind a nine-asset account scan. */
export function swapEstimateRpc(config: Config) {
  let provider = estimateProviders.get(config);
  if (!provider || provider.destroyed) {
    provider = createAccountRpc(config);
    estimateProviders.set(config, provider);
  }
  return provider;
}
/** Reuse qualified account/review reads without sharing their queue with foreground prices. */
export function swapRpc(config: Config) {
  let provider = swapProviders.get(config);
  if (!provider || provider.destroyed) {
    provider = accountRpc(config);
    swapProviders.set(config, provider);
  }
  return provider;
}

export async function latestBlock(
  provider: Pick<providers.Provider, "getBlock">,
): Promise<MinedBlock> {
  const block = await provider.getBlock("latest");
  if (!block?.hash)
    throw new Error("The network has not returned a canonical latest block.");
  return block as MinedBlock;
}

export function accountRpc(config: Config): providers.JsonRpcProvider {
  let provider = accountProviders.get(config);
  if (!provider || provider.destroyed) {
    provider = createAccountRpc(config);
    accountProviders.set(config, provider);
  }
  return provider;
}

/** Start each status check at the primary without changing the wallet's selected RPC. */
export async function statusBlock(config: Config) {
  const provider = createAccountRpc(config);
  try {
    const { number, timestamp } = await latestBlock(provider);
    return {
      block: number,
      ageSeconds: Math.max(0, Date.now() / 1000 - timestamp),
      fallback:
        provider instanceof GuardedRpcProvider && provider.usingFallback,
    };
  } finally {
    provider.destroy();
  }
}

function createAccountRpc(config: Config): providers.JsonRpcProvider {
  if (config.rpcPolicy)
    return new GuardedRpcProvider(
      [config.rpcUrl, ...(config.rpcFallbacks ?? [])],
      config.chainId,
      config.chainId === 11155111 &&
      !config.local &&
      config.rpcFallbacks?.length
        ? { ...config.rpcPolicy, readTimeoutMs: 4000 }
        : config.rpcPolicy,
    );
  // A cold Anvil fork fetches upstream storage during a single QuoterV2
  // simulation. Bound the whole simulation, including those reads.
  let timeout = 10_000;
  if (config.local && config.fork) timeout = 60_000;
  else if (new URL(config.rpcUrl).pathname === "/api/sepolia-rpc")
    timeout = 25_000;
  return new HistoryFallbackRpc(
    Object.assign(new providers.FetchRequest(config.rpcUrl), { timeout }),
    config.chainId,
    config.rpcFallbacks ?? [],
    timeout,
  );
}

/** PublicNode answers 4444 "pruned history unavailable" for logs past its recent window; other
 * nodes say it in their own words. */
export function prunedHistory(error: unknown): boolean {
  const wrapped = (error ?? {}) as {
    error?: unknown;
    info?: { error?: unknown };
  };
  return [error, wrapped.error, wrapped.info?.error].some((reply) => {
    if (!reply || typeof reply !== "object") return false;
    const { code, message } = reply as { code?: unknown; message?: unknown };
    return (
      code === 4444 ||
      (typeof message === "string" &&
        /history (is )?(unavailable|not available)|\bpruned\b/i.test(message))
    );
  });
}

/** A public node that limits requests answers a little later. */
async function unhurried<T>(read: () => Promise<T>): Promise<T> {
  const delays = [500, 1500];
  for (let attempt = 0; ; attempt++) {
    try {
      return await read();
    } catch (error) {
      const { message, error: inner } = (error ?? {}) as {
        message?: string;
        error?: { message?: string };
      };
      if (
        attempt === delays.length ||
        !/rate.?limit|too many requests/i.test(`${message} ${inner?.message}`)
      )
        throw error;
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    }
  }
}

const logsFrom = (method: string, params: unknown) => {
  const from =
    method === "eth_getLogs" && Array.isArray(params)
      ? (params[0] as { fromBlock?: unknown } | undefined)?.fromBlock
      : undefined;
  return typeof from === "string" && /^0x[\da-f]+$/i.test(from)
    ? Number(from)
    : undefined;
};

/**
 * The deployment's RPC, with its fallbacks as full-history nodes: a read the RPC refuses because
 * it pruned that history (the pool's older logs) is sent unchanged to each fallback in turn. Any
 * other failure stays the RPC's own. Without a safety policy, fallbacks serve only this case. Logs
 * as old as ones the RPC already refused go straight to the fallback that last answered. The RPC
 * must serve this deployment's chain: it is asked once, before its first read.
 */
export class HistoryFallbackRpc extends providers.JsonRpcProvider {
  private history: {
    provider: providers.JsonRpcProvider;
    checked?: Promise<void>;
  }[];
  private checked?: Promise<void>;
  /** The newest first block of a log range the RPC refused as pruned. */
  private prunedThrough = -1;

  constructor(
    request: providers.FetchRequest,
    private readonly chainId: number,
    fallbacks: string[],
    timeout: number,
  ) {
    const network = providers.Network.from(chainId);
    super(request, network, {
      cacheTimeout: -1,
      batchMaxCount: 1,
      staticNetwork: network,
    });
    this.history = fallbacks.map((url) => ({
      provider: new providers.JsonRpcProvider(
        Object.assign(new providers.FetchRequest(url), { timeout }),
        undefined,
        {
          cacheTimeout: -1,
          batchMaxCount: 1,
          staticNetwork: providers.Network.from(chainId),
        },
      ),
    }));
  }

  override async send(
    method: string,
    params: Array<unknown> | Record<string, unknown>,
  ): Promise<any> {
    const from = logsFrom(method, params);
    if (from !== undefined && from <= this.prunedThrough) {
      const served = await this.fromHistory(method, params);
      if (served) return served.result;
    }
    this.checked ??= super
      .send("eth_chainId", [])
      .then((id) => {
        if (BigInt(id) !== BigInt(this.chainId))
          throw new Error(
            `The RPC serves chain ${BigInt(id)}, not chain ${this.chainId}.`,
          );
      })
      .catch((error) => {
        this.checked = undefined;
        throw error;
      });
    await this.checked;
    try {
      return await retryRpcReadHeadLag(method, () =>
        super.send(method, params),
      );
    } catch (error) {
      if (!/^eth_(get\w+|call)$/.test(method) || !prunedHistory(error))
        throw error;
      if (from !== undefined)
        this.prunedThrough = Math.max(this.prunedThrough, from);
      const served = await this.fromHistory(method, params);
      if (!served) throw error;
      return served.result;
    }
  }

  private async fromHistory(
    method: string,
    params: Array<unknown> | Record<string, unknown>,
  ): Promise<{ result: unknown } | undefined> {
    for (const fallback of this.history) {
      try {
        // A fallback serves this deployment's chain, checked once.
        fallback.checked ??= fallback.provider
          .send("eth_chainId", [])
          .then((id) => {
            if (BigInt(id) !== BigInt(this.chainId))
              throw new Error("RPC fallback serves another chain.");
          })
          .catch((error) => {
            fallback.checked = undefined;
            throw error;
          });
        await fallback.checked;
        const result = await unhurried(() =>
          fallback.provider.send(method, params),
        );
        this.history = [
          fallback,
          ...this.history.filter((other) => other !== fallback),
        ];
        return { result };
      } catch {
        /* The next fallback; the RPC's own error if none answers. */
      }
    }
  }

  override destroy() {
    for (const { provider } of this.history) provider.destroy();
    super.destroy();
  }
}

/** Different forks can share a chain ID; compare a post-fork block too. */
export class WalletForkMismatchError extends Error {
  constructor(
    config: Config,
    readonly rpcAdded = false,
  ) {
    const rpcUrl = config.walletRpcUrl || config.rpcUrl;
    super(
      rpcAdded
        ? en`Your wallet added the local RPC but kept another RPC selected. Choose ${rpcUrl} as its Default RPC URL, then retry.`
        : en`Choose ${rpcUrl} as the Default RPC URL for chain ${config.chainId} in your wallet, then retry.`,
    );
    this.name = "WalletForkMismatchError";
  }
}

export async function assertWalletFork(
  config: Config,
  walletProvider:
    | { getBlock(block: number): Promise<{ hash: string | null } | null> }
    | undefined
    | null,
  forkProvider?: {
    getBlock(block: number): Promise<{ hash: string | null } | null>;
  },
) {
  if (!config.local || !config.fork) return;
  if (!walletProvider) throw new WalletForkMismatchError(config);
  const blockNumber = config.fork.blockNumber + 1;
  const [expected, actual] = await Promise.all([
    (forkProvider ?? accountRpc(config)).getBlock(blockNumber),
    walletProvider.getBlock(blockNumber),
  ]);
  if (
    !expected?.hash ||
    expected.hash.toLowerCase() !== actual?.hash?.toLowerCase()
  )
    throw new WalletForkMismatchError(config);
}

/** Unlike ethers v5 provider.call(), send preserves eth_call reverts as errors. */
export async function simulateTransaction(
  provider: providers.JsonRpcProvider,
  request: providers.TransactionRequest,
  from: string,
): Promise<void> {
  const transaction = provider.getRpcTransaction(
    await utils.resolveProperties({ ...request, from }),
  );
  await provider.send("eth_call", [transaction, "latest"]);
}
