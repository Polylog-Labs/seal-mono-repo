import { validateMarginDeployments } from "./margin/config";
import { sealAppConfig } from "./seal-config";
import { MAX_PROTOCOL_FEE_BPS } from "@seal-pool/sdk/protocol-fees";
import type { Config, DeploymentCatalog } from "./types";

import { ASSETS, supportsAssetMode } from "./assets";
import { bindHostedRelayer } from "./hosted-relayer-config";
import { isRelayerKey, isSoundRelayerKey } from "./relayer-key";
import { isMirrorHost, pageOrigin } from "./mirror-host";
import {
  isSupportedLocalFork,
  validateNetworkFeeProfile,
  validateRpcPolicy,
} from "@seal-pool/sdk/config-validation";
const address = /^0x[\da-f]{40}$/i;
const loopback = (url: URL) =>
  ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
/** HTTPS, or a Tor/IPFS mirror's own origin: the mirror serves the relayer API. */
export const secureRelayer = (url: URL) =>
  url.protocol === "https:" ||
  (url.origin === pageOrigin() && isMirrorHost(url.hostname));
export function isSepoliaTestConfig(config: Config) {
  return (
    config.testAssets === "sepolia-mock-aave-uniswap-v1" &&
    config.version === 1 &&
    config.chainId === 11155111 &&
    !config.local &&
    !config.preview &&
    config.verifierPolicy === "fixed-v1"
  );
}
export function isLocalConfig(config: Config) {
  return (
    config.local &&
    !config.preview &&
    loopback(new URL(config.rpcUrl)) &&
    (config.chainId === 31337 ||
      Boolean(
        config.fork &&
          isSupportedLocalFork(config.chainId, config.fork.chainId),
      ))
  );
}
/** The most relayers one deployment names. The user may add more, up to the pool's limit. */
export const MAX_DEPLOYMENT_RELAYERS = 8;

/**
 * `relayers` lists the deployment's relayers, each an origin that the endpoint rules accept
 * (HTTPS, a mirror's own origin, loopback on a local chain), none twice. It need not contain
 * `relayerUrl`, which a Tor mirror, a hosted build or the user's own choice may replace: the app's
 * list is always `relayerUrl`, then these without it, then the user's (`relayerEndpoints`).
 */
function validateRelayerList(config: Config) {
  if (config.relayers === undefined) return;
  const list = config.relayers;
  if (
    !Array.isArray(list) ||
    !list.length ||
    list.length > MAX_DEPLOYMENT_RELAYERS ||
    config.relayerTransport !== "private-queue" ||
    !config.relayerUrl ||
    config.preview
  )
    throw new Error("Invalid relayer list.");
  const origins = list.map((entry) => {
    let url: URL;
    try {
      url = new URL(String(entry));
    } catch {
      throw new Error("Invalid relayer list.");
    }
    if (
      url.origin !== String(entry).replace(/\/$/, "") ||
      url.username ||
      url.password ||
      !(config.local ? loopback(url) : secureRelayer(url) || loopback(url))
    )
      throw new Error("Invalid relayer list.");
    return url.origin;
  });
  if (new Set(origins).size !== origins.length)
    throw new Error("Invalid relayer list.");
}

export function localAccount(config: Config, index: number): string | number {
  if (![1, 2, 3].includes(index)) throw new Error("Unknown local account.");
  if (!config.fork) return index;
  const account = config.accounts?.[index - 1];
  if (!account || !address.test(account))
    throw new Error("Local fork account is unavailable.");
  return account;
}
export function validateConfig(value: unknown): Config {
  let config = value as Config;
  const nativeListing = Boolean(config?.sealPool);
  if (nativeListing) {
    validateSealPool(config);
    if (typeof config.pool !== "string" || config.pool.toLowerCase() !== config.sealPool!.pool.toLowerCase())
      throw new Error("The deployment and its SealPool section name different pools.");
    config = sealAppConfig(config);
  }
  if (
    !config ||
    config.version !== 1 ||
    typeof config.local !== "boolean" ||
    (config.preview !== undefined && typeof config.preview !== "boolean") ||
    !Number.isSafeInteger(config.chainId) ||
    config.chainId <= 0 ||
    typeof config.deploymentId !== "string" ||
    !config.deploymentId ||
    typeof config.chainName !== "string" ||
    !Array.isArray(config.tokens) ||
    !config.tokens.length ||
    (!nativeListing && !config.walletDeployment &&
      config.tokens.length > Object.keys(ASSETS).length) ||
    !address.test(config.pool) ||
    !address.test(config.aavePool)
  )
    throw new Error("The app configuration is unavailable.");
  if (config.testAssets !== undefined && !isSepoliaTestConfig(config))
    throw new Error("Test assets require the Sepolia mock deployment.");
  if (config.testAssets !== undefined) {
    if (
      config.mockDex !== "constant-product-v1" ||
      !["additive-testnet-v1", "sepolia-eoa"].includes(
        config.governance ?? "",
      ) ||
      !config.authority ||
      !address.test(config.authority) ||
      !config.swap ||
      config.swap.factory.toLowerCase() !== config.swap.quoter.toLowerCase()
    )
      throw new Error(
        "Test assets require the Sepolia test DEX and its configured guardian.",
      );
  } else if (
    config.mockDex !== undefined ||
    config.governance !== undefined ||
    config.authority !== undefined
  ) {
    throw new Error(
      "Testnet mock governance/DEX metadata cannot appear in a production configuration.",
    );
  }
  if (
    config.relayerDiscoverKey !== undefined &&
    (typeof config.relayerDiscoverKey !== "boolean" ||
      config.relayerTransport !== "private-queue" ||
      !config.relayerUrl ||
      !(config.local
        ? isLocalConfig(config) && loopback(new URL(config.relayerUrl))
        : secureRelayer(new URL(config.relayerUrl))) ||
      config.preview)
  )
    throw new Error(
      "ZK Intent Service discovery requires HTTPS or an isolated loopback deployment.",
    );
  validateRelayerList(config);
  if (config.feePolicy !== undefined && config.feePolicy !== "timelocked-v1")
    throw new Error("Invalid fee policy version.");
  if (
    config.verifierPolicy !== undefined &&
    config.verifierPolicy !== "fixed-v1"
  )
    throw new Error("Invalid verifier policy version.");
  if (
    config.verifierPolicy === "fixed-v1" &&
    config.feePolicy !== "timelocked-v1"
  )
    throw new Error("SEAL requires its capped fee policy.");
  if ("externalAdapter" in config || "externalRecipe" in config)
    throw new Error("General external actions are not supported by SEAL.");
  if (config.protocolFees) {
    if (!config.preview)
      throw new Error("Live fee rates must come from the chain.");
    // Each protocol fee is capped at 25 bps in its contract.
    const rates = [
      config.protocolFees.stableSwapBps,
      config.protocolFees.otherSwapBps,
    ];
    if (
      "yieldBps" in config.protocolFees ||
      rates.some(
        (rate) =>
          !Number.isInteger(rate) || rate < 0 || rate > MAX_PROTOCOL_FEE_BPS,
      )
    )
      throw new Error("Invalid sandbox fee rates.");
  }
  if (
    config.tokens.some(
      (token) =>
        token.stablecoin !== undefined && typeof token.stablecoin !== "boolean",
    )
  )
    throw new Error("Invalid stablecoin registration flag.");
  // Retain the onchain adapter identity for historical deposit discovery even
  // when a recovery deployment disables relaying. depositPermit gates new use.
  if (
    config.depositAdapter !== undefined &&
    (!address.test(config.depositAdapter) ||
      BigInt(config.depositAdapter) === 0n)
  )
    throw new Error("Invalid deposit adapter configuration.");
  const rpc = new URL(config.rpcUrl);
  if (!nativeListing && !config.preview)
    throw new Error("A SealPool deployment is required.");
  if (
    !["http:", "https:"].includes(rpc.protocol) ||
    rpc.username ||
    rpc.password
  )
    throw new Error("Invalid network configuration.");
  if (
    config.fork &&
    (!config.local ||
      !isSupportedLocalFork(config.chainId, config.fork.chainId) ||
      !Number.isSafeInteger(config.fork.blockNumber) ||
      config.fork.blockNumber < 1 ||
      !/^0x[\da-f]{64}$/i.test(config.fork.blockHash))
  )
    throw new Error("Invalid pinned fork configuration.");
  if (config.local && !isLocalConfig(config))
    throw new Error("Invalid local network configuration.");
  if (config.rpcPolicy) {
    validateRpcPolicy(config.rpcPolicy);
    if (!config.local && config.rpcPolicy.maxHeadAgeSeconds === 0)
      throw new Error("Live RPCs require a freshness limit.");
  }
  const fallbacks = config.rpcFallbacks ?? [];
  if (
    !Array.isArray(fallbacks) ||
    fallbacks.length > 3 ||
    new Set([config.rpcUrl, ...fallbacks].map((url) => new URL(url).toString()))
      .size !==
      fallbacks.length + 1
  )
    throw new Error("Invalid RPC fallback configuration.");
  for (const endpoint of fallbacks) {
    const url = new URL(endpoint);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.hash ||
      (config.local && !loopback(url))
    )
      throw new Error("Invalid RPC fallback endpoint.");
  }
  if (
    config.transferDelivery !== undefined &&
    (config.transferDelivery !== "relayer" ||
      config.recoveryMode !== "local" ||
      !config.relayerUrl ||
      config.relayerTransport !== "private-queue")
  )
    throw new Error("Invalid optimistic transfer delivery configuration.");
  if (!config.preview) {
    if (config.recoveryIndex !== undefined && config.recoveryIndex !== "public")
      throw new Error("Invalid recovery index policy.");
    const replicas = config.archiveReplicas ?? [];
    if (
      !Array.isArray(replicas) ||
      replicas.length > 3 ||
      (config.recoveryMode === "local" && replicas.length) ||
      (config.archiveWriteQuorum !== undefined &&
        (!Number.isInteger(config.archiveWriteQuorum) ||
          config.archiveWriteQuorum < 1 ||
          config.archiveWriteQuorum > replicas.length + 1))
    )
      throw new Error("Invalid archive replica policy.");
    if (
      new Set(
        [config.archiveUrl, ...replicas]
          .filter(Boolean)
          .map((url) => new URL(url!).toString().replace(/\/$/, "")),
      ).size !==
      replicas.length + (config.archiveUrl ? 1 : 0)
    )
      throw new Error("Duplicate archive endpoint.");
    if (
      (config.recoveryMode !== undefined &&
        !["archive", "local"].includes(config.recoveryMode)) ||
      (config.recoveryMode === "local" &&
        config.relayerUrl &&
        !config.relayerTransport)
    )
      throw new Error("Invalid account recovery configuration.");
    if (
      config.relayerTransport !== undefined ||
      config.relayerSubmissionKey !== undefined
    ) {
      if (
        config.relayerTransport !== "private-queue" ||
        !config.relayerUrl ||
        (!(
          config.relayerDiscoverKey && config.relayerSubmissionKey === undefined
        ) &&
          !isRelayerKey(config.relayerSubmissionKey))
      )
        throw new Error("Invalid encrypted intent service configuration.");
      const relay = config.relayerUrl ? new URL(config.relayerUrl) : undefined;
      if (
        relay &&
        (relay.pathname !== "/" || (!secureRelayer(relay) && !loopback(relay)))
      )
        throw new Error(
          "Encrypted intent service requires an HTTPS origin or loopback endpoint.",
        );
    }
    for (const endpoint of [
      ...(config.recoveryMode === "local" ? [] : [config.archiveUrl]),
      ...replicas,
      ...(config.relayerUrl ? [config.relayerUrl] : []),
    ]) {
      if (!endpoint) throw new Error("An encrypted archive URL is required.");
      const url = new URL(endpoint);
      if (
        !["http:", "https:"].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        (config.local && !loopback(url))
      )
        throw new Error(
          "Invalid encrypted archive or intent service configuration.",
        );
    }
  }
  const symbols = new Set();
  const addresses = new Set();
  for (const token of config.tokens) {
    if (
      token?.permit !== undefined &&
      (!config.depositAdapter ||
        !token.permit ||
        typeof token.permit.name !== "string" ||
        !token.permit.name ||
        token.permit.name.length > 128 ||
        typeof token.permit.version !== "string" ||
        !token.permit.version ||
        token.permit.version.length > 32)
    )
      throw new Error("Invalid token permit configuration.");
    if (
      !token ||
      ((nativeListing || config.walletDeployment)
        ? typeof token.symbol !== "string" ||
          !token.symbol ||
          token.symbol.length > 16
        : !Object.keys(ASSETS).includes(token.symbol) ||
          symbols.has(token.symbol)) ||
      addresses.has(token.address?.toLowerCase()) ||
      (!config.preview &&
        token.pool?.toLowerCase() !== config.pool.toLowerCase()) ||
      ((nativeListing || config.walletDeployment)
        ? !Number.isInteger(token.decimals) ||
          token.decimals < 0 ||
          token.decimals > 18 ||
          (token.mode !== undefined && !["idle", "aave"].includes(token.mode))
        : token.decimals !== ASSETS[token.symbol].decimals ||
          (token.mode !== undefined &&
            !supportsAssetMode(token.symbol, token.mode))) ||
      (nativeListing && !/^0x[0-9a-f]{64}$/i.test(token.vault)) ||
      !(nativeListing ? [token.address, token.pool] : [token.address, token.pool, token.vault]).every(
        (value) => typeof value === "string" && address.test(value),
      ) ||
      !Number.isSafeInteger(token.deploymentBlock) ||
      token.deploymentBlock < 0 ||
      typeof token.scope !== "string" ||
      !/^\d+$/.test(token.scope)
    )
      throw new Error("Invalid asset configuration.");
    symbols.add(token.symbol);
    addresses.add(token.address.toLowerCase());
  }
  validateSwap(config, addresses);

  if (
    !config.preview &&
    (config.networkFees || [8453, 42161].includes(config.chainId))
  )
    validateNetworkFeeProfile({
      chainId: BigInt(config.chainId),
      ...(config.networkFees ?? { model: "ethereum" }),
    });
  return config;
}
/**
 * The hash-based pool's section: its chain, a pool and adapters that are distinct contracts, and
 * positions `token | mode << 160` with mode 0 (idle) or 1 (Aave), none twice.
 */
function validateSealPool(config: Config) {
  const seal = config.sealPool!;
  const fail = () => {
    throw new Error("Invalid hash-based pool deployment.");
  };
  if (
    !seal ||
    typeof seal !== "object" ||
    seal.chainId !== config.chainId ||
    !address.test(seal.pool) ||
    BigInt(seal.pool) === 0n ||
    !Number.isSafeInteger(seal.deploymentBlock) ||
    seal.deploymentBlock < 0 ||
    !Array.isArray(seal.positions) ||
    !seal.positions.length
  )
    fail();
  const adapters = [
    seal.intentAdapter,
    seal.rfqAdapter,
    seal.depositAdapter,
    seal.convertAdapter,
    seal.routeSolver,
    seal.depositAddressFactory,
    seal.previousDepositAddressFactory,
    seal.batchSettlement,
  ].filter((value) => value !== undefined);
  if (
    (seal.previousDepositAddressFactory !== undefined &&
      !seal.depositAddressFactory) ||
    adapters.some(
      (value) =>
        typeof value !== "string" ||
        !address.test(value) ||
        BigInt(value) === 0n,
    ) ||
    new Set([seal.pool, ...adapters].map((a) => a!.toLowerCase())).size !==
      adapters.length + 1 ||
    [seal.aavePool, seal.weth].some(
      (value) =>
        value !== undefined &&
        (typeof value !== "string" || !address.test(value)),
    )
  )
    fail();
  const ids = new Set<bigint>();
  const tokens = new Map<string, { symbol: string; decimals: number }>();
  const symbols = new Map<string, string>();
  for (const p of seal.positions) {
    if (
      !p ||
      typeof p.id !== "string" ||
      !/^0x[\da-f]{1,64}$/i.test(p.id) ||
      typeof p.token !== "string" ||
      !address.test(p.token) ||
      !["idle", "aave"].includes(p.mode) ||
      !Number.isInteger(p.decimals) ||
      p.decimals < 0 ||
      p.decimals > 18 ||
      typeof p.symbol !== "string" ||
      !p.symbol ||
      p.symbol.length > 16
    )
      fail();
    const id = BigInt(p.id);
    const expected =
      BigInt(p.token) | (BigInt(p.mode === "aave" ? 1 : 0) << 160n);
    if (id !== expected || ids.has(id)) fail();
    ids.add(id);
    const token = p.token.toLowerCase();
    const listed = tokens.get(token);
    if ((listed && (listed.symbol !== p.symbol || listed.decimals !== p.decimals)) ||
        (symbols.has(p.symbol) && symbols.get(p.symbol) !== token)) fail();
    tokens.set(token, p);
    symbols.set(p.symbol, token);
  }
  if (seal.marginAdapters !== undefined)
    validateMarginDeployments(
      config,
      new Set([seal.pool, ...adapters].map((a) => a!.toLowerCase())),
    );
}
function validateSwap(config: Config, tokens: Set<unknown>) {
  if (config.marketSwap && (!config.preview || config.swap))
    throw new Error("Public swap markets require a sandbox configuration.");
  const swap = config.swap ?? config.marketSwap;
  if (!swap) return;
  const { factory, quoter, pools } = swap;
  const dependencies = [
    factory,
    quoter,
    ...(config.swap ? [config.swap.adapter] : []),
  ];
  if (
    (config.preview && Boolean(config.swap)) ||
    !dependencies.every((v) => address.test(v) && BigInt(v) !== 0n) ||
    !Array.isArray(pools) ||
    !pools.length ||
    pools.length > 128
  )
    throw new Error("Invalid swap configuration.");
  const seen = new Set<string>();
  for (const route of pools) {
    if (
      !route ||
      ![route.pool, route.tokenA, route.tokenB].every(
        (v) => address.test(v) && BigInt(v) !== 0n,
      ) ||
      route.tokenA.toLowerCase() === route.tokenB.toLowerCase() ||
      !tokens.has(route.tokenA.toLowerCase()) ||
      !tokens.has(route.tokenB.toLowerCase()) ||
      !Number.isInteger(route.fee) ||
      route.fee <= 0 ||
      route.fee >= 1_000_000 ||
      seen.has(route.pool.toLowerCase())
    )
      throw new Error("Invalid approved swap route.");
    seen.add(route.pool.toLowerCase());
  }
}
export function validateCatalog(value: unknown): DeploymentCatalog {
  if ((value as DeploymentCatalog)?.kind !== "seal-deployments") {
    const config = validateConfig(value);
    return {
      kind: "seal-deployments",
      version: 1,
      defaultDeploymentId: config.deploymentId,
      deployments: [config],
    };
  }
  const catalog = value as DeploymentCatalog;
  if (
    catalog.version !== 1 ||
    !Array.isArray(catalog.deployments) ||
    !catalog.deployments.length ||
    catalog.deployments.length > 32
  )
    throw new Error("Invalid deployment catalog.");
  const ids = new Set<string>();
  const scopes = new Set<string>();
  const deployments = catalog.deployments.map(validateConfig);
  for (const config of deployments) {
    const scope = `${config.chainId}:${config.pool.toLowerCase()}`;
    if (ids.has(config.deploymentId) || scopes.has(scope))
      throw new Error("Duplicate deployment.");
    ids.add(config.deploymentId);
    scopes.add(scope);
  }
  if (!ids.has(catalog.defaultDeploymentId))
    throw new Error("Missing default deployment.");
  return { ...catalog, deployments };
}
export function selectDeployment(
  catalog: DeploymentCatalog,
  id?: string,
): Config {
  if (id) {
    const selected = catalog.deployments.find(
      (entry) => entry.deploymentId === id,
    );
    if (!selected)
      throw new Error(
        "This deployment is no longer in the catalog. Reload network settings.",
      );
    return selected;
  }
  let remembered: string | null = null;
  try {
    remembered = localStorage.getItem("seal:selected-deployment");
  } catch {
    /* Optional public preference. */
  }
  return (
    catalog.deployments.find((entry) => entry.deploymentId === remembered) ??
    catalog.deployments.find(
      (entry) => entry.deploymentId === catalog.defaultDeploymentId,
    )!
  );
}
export async function loadDeploymentCatalog(signal: AbortSignal) {
  const override = import.meta.env.VITE_CONFIG_URL;
  const path =
    override ||
    (import.meta.env.DEV ? "/local-config.json" : "/testnet-config.json");
  let response = await fetch(path, { signal, cache: "no-store" });
  if (
    !override &&
    import.meta.env.DEV &&
    (response.status === 404 ||
      response.headers.get("content-type")?.includes("text/html"))
  )
    response = await fetch("/preview-config.json", { signal });
  if (!response.ok)
    throw new Error("The app configuration could not be loaded.");
  const origin =
    typeof window === "undefined" ? undefined : window.location.origin;
  return onionRelayerCatalog(
    hostedRpcCatalog(
      hostedRelayer(
        validateCatalog(await response.json()),
        import.meta.env.VITE_SEAL_RELAYER,
      ),
      import.meta.env.VITE_SEPOLIA_RPC_PROXY,
      origin,
    ),
    origin,
  );
}

/**
 * A relayer's onion address serves the app and the relayer's API (`/relay/*`,
 * `/archive/*`) on one origin. Opened there, every live deployment that
 * discovers its relayer key uses that origin as its relayer, and discovers
 * that relayer's key. Anywhere else, such as an IPFS gateway, the packaged
 * relayer stays.
 */
export function onionRelayerCatalog(
  catalog: DeploymentCatalog,
  origin?: string,
): DeploymentCatalog {
  const page = origin ? new URL(origin) : undefined;
  if (page?.protocol !== "http:" || !page.hostname.endsWith(".onion"))
    return catalog;
  const relayerUrl = page.origin;
  return {
    ...catalog,
    deployments: catalog.deployments.map((config) => {
      if (
        config.local ||
        config.preview ||
        config.relayerTransport !== "private-queue" ||
        !config.relayerUrl ||
        !config.relayerDiscoverKey
      )
        return config;
      const { relayerSubmissionKey: _pinned, ...same } = config;
      return validateConfig({ ...same, relayerUrl });
    }),
  };
}

/** An optional service must not prevent access to the account or wallet path. */
export async function discoverAccountRelayer(
  config: Config,
  signal: AbortSignal,
  request: typeof fetch = fetch,
  timeoutMs?: number,
): Promise<Config> {
  try {
    return await discoverRelayer(config, signal, request, timeoutMs);
  } catch {
    signal.throwIfAborted();
    // Keep the endpoint for status checks, but never retain a key from a
    // mismatched service. Quotes and submission still enforce pool identity.
    const { relayerSubmissionKey: _key, ...unavailable } = config;
    return unavailable;
  }
}

export async function discoverRelayer(
  config: Config,
  signal: AbortSignal,
  request: typeof fetch = fetch,
  timeoutMs = 3000,
): Promise<Config> {
  if (!config.relayerDiscoverKey) return config;
  let response: Response;
  try {
    response = await request(`${config.relayerUrl}/relay/info`, {
      // Optional relayer discovery must leave time for the wallet/file path to open.
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
      cache: "no-store",
      redirect: "error",
    });
  } catch {
    signal.throwIfAborted();
    return config; // The account UI remains available while the relayer is offline.
  }
  if (!response.ok) return config;
  const info = await response.json();
  if (
    info.transport !== "private-queue" ||
    String(info.chainId) !== String(config.chainId) ||
    info.pool?.toLowerCase() !== config.pool.toLowerCase()
  )
    throw new Error(
      "ZK Intent Service identity does not match this deployment.",
    );
  if (!(await isSoundRelayerKey(info.submissionKey)))
    throw new Error("Invalid intent service encryption key.");
  // A relayer that keeps payment envelopes delivers payments: the recipient's app finds a
  // payment sent to it without a file. A deployment that sets its own delivery keeps it.
  const delivers =
    info.transferDelivery === "archive" &&
    config.transferDelivery === undefined &&
    config.recoveryMode === "local";
  // validateConfig checks the endpoint itself: HTTPS, loopback on a local
  // deployment, or a mirror's own origin.
  return validateConfig({
    ...config,
    relayerSubmissionKey: info.submissionKey,
    ...(delivers ? { transferDelivery: "relayer" as const } : {}),
  });
}

export function hostedRelayer(
  catalog: DeploymentCatalog,
  encoded?: string,
): DeploymentCatalog {
  return {
    ...catalog,
    deployments: bindHostedRelayer(catalog.deployments, encoded).map(
      validateConfig,
    ),
  };
}

export function hostedRpcCatalog(
  catalog: DeploymentCatalog,
  path?: string,
  origin?: string,
): DeploymentCatalog {
  if (!path) return catalog;
  if (path !== "/api/sepolia-rpc" || !origin)
    throw new Error("Invalid hosted RPC route");
  // The gateway exists only in a hosted testnet build and enforces its own
  // server-side policy, so route by chain rather than a fixed deployment.
  return {
    ...catalog,
    deployments: catalog.deployments.map((config) =>
      !config.local && !config.preview && config.chainId === 11155111
        ? {
            ...config,
            rpcUrl: new URL(path, origin).href,
            walletRpcUrl: config.rpcUrl,
            // Keep public reads available if the hosted gateway is slow or down.
            // Each endpoint must pass the deployment's RPC safety policy. Without
            // one, fallbacks only serve history the gateway's node has pruned.
            rpcFallbacks: config.rpcPolicy
              ? [...new Set([config.rpcUrl, ...(config.rpcFallbacks ?? [])])]
              : (config.rpcFallbacks ?? []),
          }
        : config,
    ),
  };
}
export async function loadConfig(signal: AbortSignal, deploymentId?: string) {
  return discoverAccountRelayer(
    selectDeployment(await loadDeploymentCatalog(signal), deploymentId),
    signal,
  );
}
export async function loadSandboxConfig(
  signal: AbortSignal,
  path = "/preview-config.json",
) {
  const response = await fetch(path, {
    signal,
    cache: "no-store",
  });
  if (!response.ok) throw new Error("Sandbox settings could not be loaded.");
  const config = validateConfig(await response.json());
  if (!config.preview || config.local)
    throw new Error("A sandbox configuration is required.");
  return config;
}

export async function loadSandboxCatalog(
  signal: AbortSignal,
): Promise<DeploymentCatalog> {
  const config = await loadSandboxConfig(signal);
  if (config.chainId !== 1) throw new Error("Sandbox requires Ethereum.");
  return {
    kind: "seal-deployments",
    version: 1,
    defaultDeploymentId: config.deploymentId,
    deployments: [config],
  };
}

export function mockSepoliaDeployment(deployments: readonly Config[]) {
  return deployments.find(
    (entry) =>
      entry.chainId === 11155111 &&
      !entry.local &&
      entry.walletDeployment?.mockMarkets,
  );
}

export function selectAccountDeployment(
  catalog: DeploymentCatalog,
  search: string,
) {
  const params = new URLSearchParams(search);
  const deployment = params.get("deployment");
  if (deployment) return selectDeployment(catalog, deployment);
  const mockSepolia = mockSepoliaDeployment(catalog.deployments);
  const network = params.get("network");
  if (network) {
    if (network === "sepolia" && mockSepolia) return mockSepolia;
    const chains: Record<string, number> = {
      ethereum: 1,
      sepolia: 11155111,
      base: 8453,
    };
    const chain = chains[network];
    const selected = catalog.deployments.find(
      (entry) => entry.chainId === chain && !entry.preview,
    );
    if (!selected)
      throw new Error("This network is not available in this deployment.");
    return selected;
  }
  const selected = selectDeployment(catalog);
  return selected.chainId === 11155111 && !selected.local && mockSepolia
    ? mockSepolia
    : selected;
}
