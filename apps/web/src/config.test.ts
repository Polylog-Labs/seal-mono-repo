import { expect, it, vi } from "vitest";
import preview from "../public/preview-config.json";
import {
  localAccount,
  selectDeployment,
  validateCatalog,
  validateConfig,
  hostedRpcCatalog,
  hostedRelayer,
  discoverRelayer,
  discoverAccountRelayer,
  loadDeploymentCatalog,
  loadConfig,
} from "./config";
import sepolia from "../test-support/sepolia-config.json";
import type { Config } from "./types";
import { networkName } from "./network";
import { testXWingKey } from "../test-support/xwing-key";
import { batchRouteOffered } from "./batch-settlement";

it("the interaction-suite Sepolia fixture is a complete SealPool deployment", () => {
  const config = validateConfig(sepolia);
  const pool = config.walletDeployment!;
  expect(pool.intents).toMatch(/^0x[\da-fA-F]{40}$/);
  expect(pool.depositAdapter).toMatch(/^0x[\da-fA-F]{40}$/);
  expect(pool.fromBlock).toBe(sepolia.sealPool.deploymentBlock);
  expect(pool.positions).toHaveLength(2 * config.tokens.length);
  for (const token of config.tokens)
    expect(
      pool.positions
        .filter((p) => p.underlying === token.address)
        .map((p) => p.mode),
    ).toEqual(["idle", "aave"]);
});
it("loads catalog metadata without contacting services and discovers only the selected deployment", async () => {
  const pool = "0x" + "12".repeat(20);
  const second = {
    ...sepolia,
    deploymentId: "second-testnet",
    pool,
    sealPool: { ...sepolia.sealPool, pool },
    tokens: sepolia.tokens.map((token) => ({ ...token, pool })),
    relayerUrl: "https://second.example",
  };
  const catalog = validateCatalog({
    kind: "seal-deployments",
    version: 1,
    defaultDeploymentId: sepolia.deploymentId,
    deployments: [sepolia, second],
  });
  const requests: string[] = [];
  vi.stubEnv("VITE_CONFIG_URL", "/catalog.json");
  vi.stubEnv("VITE_SEAL_RELAYER", "");
  vi.stubEnv("VITE_SEPOLIA_RPC_PROXY", "");
  vi.stubGlobal("fetch", async (url: string) => {
    requests.push(url);
    if (url === "/catalog.json") return Response.json(catalog);
    return Response.json({
      transport: "private-queue",
      chainId: String(second.chainId),
      pool: second.pool,
      submissionKey: testXWingKey("ab"),
    });
  });
  try {
    const signal = new AbortController().signal;
    expect(await loadDeploymentCatalog(signal)).toEqual(catalog);
    expect(requests).toEqual(["/catalog.json"]);
    requests.length = 0;
    const selected = await loadConfig(signal, second.deploymentId);
    expect(selected.relayerSubmissionKey).toBe(testXWingKey("ab"));
    expect(requests).toEqual([
      "/catalog.json",
      "https://second.example/relay/info",
    ]);
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

it("binds a hosted API to its exact deployment and refuses mismatches or competing transports", () => {
  const catalog = validateCatalog({
    ...sepolia,
    transferDelivery: undefined,
    relayerUrl: undefined,
    relayerTransport: undefined,
    relayerSubmissionKey: undefined,
    relayerDiscoverKey: undefined,
  });
  const setting = {
    chainId: sepolia.chainId,
    pool: sepolia.pool,
    url: "https://relay.example.com",
    submissionKey: testXWingKey("12"),
  };
  const result = hostedRelayer(catalog, JSON.stringify(setting));
  expect(result.deployments[0].relayerUrl).toBe(setting.url);
  expect(result.deployments[0].relayerTransport).toBe("private-queue");
  expect(result.deployments[0].relayerSubmissionKey).toBe(
    setting.submissionKey,
  );
  expect(catalog.deployments[0].relayerUrl).toBeUndefined();
  for (const change of [
    { chainId: 1 },
    { pool: "0x" + "12".repeat(20) },
    { url: "http://relay.example.com" },
    { url: "https://relay.example.com/path" },
    { privateKey: "must-not-be-published" },
    { submissionKey: "0x" + "ab".repeat(32) },
  ])
    expect(() =>
      hostedRelayer(catalog, JSON.stringify({ ...setting, ...change })),
    ).toThrow();
  expect(() =>
    hostedRelayer(
      result,
      JSON.stringify({ ...setting, submissionKey: testXWingKey("34") }),
    ),
  ).toThrow(/Conflicting/);
});

it("uses configured service origins exactly without aliases", () => {
  for (const relayerUrl of [
    "https://intent.sealpool.app",
    "https://custom.example",
    "http://127.0.0.1:8787",
  ]) {
    expect(
      validateConfig({ ...sepolia, relayerUrl, relayerDiscoverKey: undefined })
        .relayerUrl,
    ).toBe(relayerUrl);
  }
});

it("keeps wallet access available without trusting a mismatched or malformed service", async () => {
  const config = validateConfig(sepolia);
  for (const value of [
    { chainId: "1", pool: config.pool, transport: "private-queue" },
    {
      chainId: String(config.chainId),
      pool: "0x" + "ab".repeat(20),
      transport: "private-queue",
    },
    {
      chainId: String(config.chainId),
      pool: config.pool,
      transport: "private-queue",
      submissionKey: "bad",
    },
  ]) {
    const result = await discoverAccountRelayer(
      config,
      new AbortController().signal,
      (async () => Response.json(value)) as typeof fetch,
    );
    expect(result.pool).toBe(config.pool);
    expect(result.tokens).toEqual(config.tokens);
    expect(result.relayerSubmissionKey).toBeUndefined();
    expect(result.relayerUrl).toBe(config.relayerUrl);
    expect(config.relayerSubmissionKey).toBe(sepolia.relayerSubmissionKey);
  }
  const abort = new AbortController();
  abort.abort(new Error("account closed"));
  await expect(
    discoverAccountRelayer(config, abort.signal, (async () => {
      throw new Error("offline");
    }) as typeof fetch),
  ).rejects.toThrow("account closed");
});

it("discovers the public key from the configured HTTPS origin and rejects a different deployment", async () => {
  const config = validateConfig(sepolia);
  const key = testXWingKey("ab");
  const info = {
    transport: "private-queue",
    chainId: String(config.chainId),
    pool: config.pool,
    submissionKey: key,
  };
  const fetchInfo = (async (
    url: string | URL | Request,
    options?: RequestInit,
  ) => {
    expect(url).toBe("https://intent.sealpool.app/relay/info");
    expect(options?.redirect).toBe("error");
    return Response.json(info);
  }) as typeof fetch;
  const result = await discoverRelayer(
    config,
    new AbortController().signal,
    fetchInfo,
  );
  expect(result.relayerSubmissionKey).toBe(key);
  expect(config.relayerSubmissionKey).toBe(sepolia.relayerSubmissionKey);
  await expect(
    discoverRelayer(config, new AbortController().signal, (async () =>
      Response.json({ ...info, chainId: "1" })) as typeof fetch),
  ).rejects.toThrow(/does not match/);
  await expect(
    discoverRelayer(config, new AbortController().signal, (async () =>
      Response.json({ ...info, submissionKey: "invalid" })) as typeof fetch),
  ).rejects.toThrow();
  expect(
    await discoverRelayer(config, new AbortController().signal, (async () => {
      throw new Error("offline");
    }) as typeof fetch),
  ).toBe(config);
});

it("uses the published HTTPS intent service without an environment override and rejects other transports", () => {
  const catalog = hostedRelayer(validateCatalog(sepolia));
  const config = catalog.deployments[0];
  expect(config.relayerUrl).toBe("https://intent.sealpool.app");
  expect(config.relayerTransport).toBe("private-queue");
  expect(config.relayerSubmissionKey).toMatch(/^0x[0-9a-f]{2432}$/);
  for (const change of [
    { relayerTransport: "insecure-neon-testnet-v1" },
    { relayerUrl: "postgresql://example.com/database" },
  ])
    expect(() => validateConfig({ ...config, ...change })).toThrow();
});

it("routes hosted Sepolia account reads through the same-origin proxy and keeps a broadcasting wallet RPC", () => {
  const catalog = validateCatalog(sepolia);
  const proxied = hostedRpcCatalog(
    catalog,
    "/api/sepolia-rpc",
    "https://app.sealpool.app",
  );
  expect(proxied.deployments[0].rpcUrl).toBe(
    "https://app.sealpool.app/api/sepolia-rpc",
  );
  expect(proxied.deployments[0].walletRpcUrl).toBe(sepolia.rpcUrl);
  expect(proxied.deployments[0].rpcFallbacks).toEqual([
    sepolia.rpcUrl,
    ...sepolia.rpcFallbacks,
  ]);
  expect(validateConfig(proxied.deployments[0]).rpcPolicy).toEqual(
    sepolia.rpcPolicy,
  );
  expect(catalog.deployments[0].rpcUrl).toBe(sepolia.rpcUrl);
  expect(() =>
    hostedRpcCatalog(
      catalog,
      "https://other.invalid",
      "https://app.sealpool.app",
    ),
  ).toThrow();
  const local = {
    ...catalog,
    deployments: [{ ...catalog.deployments[0], local: true }],
  };
  expect(
    hostedRpcCatalog(local, "/api/sepolia-rpc", "https://app.sealpool.app")
      .deployments[0].rpcUrl,
  ).toBe(sepolia.rpcUrl);
});

it("routes a fresh Sepolia deployment by chain, not by a fixed deployment identity", () => {
  const catalog = validateCatalog(sepolia);
  const [base] = catalog.deployments;
  const fresh = {
    ...base,
    deploymentId: "sepolia-testnet-v1-fresh",
    pool: `0x${"34".repeat(20)}`,
  };
  const others = [
    { ...base, chainId: 1, deploymentId: "ethereum" },
    { ...base, preview: true },
    { ...base, local: true },
  ];
  const routed = hostedRpcCatalog(
    { ...catalog, deployments: [fresh, ...others] },
    "/api/sepolia-rpc",
    "https://app.sealpool.app",
  ).deployments;
  expect(routed[0]).toMatchObject({
    deploymentId: fresh.deploymentId,
    pool: fresh.pool,
    rpcUrl: "https://app.sealpool.app/api/sepolia-rpc",
    walletRpcUrl: base.rpcUrl,
  });
  expect(routed.slice(1)).toEqual(others);
  // Without the hosted testnet gateway, every deployment keeps its own RPC.
  expect(
    hostedRpcCatalog({ ...catalog, deployments: [fresh] }).deployments,
  ).toEqual([fresh]);
});

function deployment(chainId = 1, id = "ethereum"): Config {
  return {
    ...preview,
    marketSwap: undefined,
    protocolFees: undefined,
    pool: sepolia.pool,
    sealPool: { ...sepolia.sealPool, chainId },
    preview: false,
    local: true,
    fork: { blockNumber: 100, blockHash: `0x${"a".repeat(64)}` },
    chainId,
    networkFees:
      chainId === 8453
        ? {
            model: "op-stack",
            gasPriceOracle: "0x420000000000000000000000000000000000000F",
          }
        : { model: "ethereum" },
    deploymentId: id,
    rpcUrl: "http://127.0.0.1:8546",
    archiveUrl: "http://127.0.0.1:8788",
    tokens: sepolia.tokens.map((token) => ({
      ...token,
      mode: token.mode,
      pool: sepolia.pool,
    })),
    accounts: ["0x0000000000000000000000000000000000000004"],
  } as Config;
}
it("discovers the Rust runtime only on an isolated loopback deployment and validates its key", async () => {
  const base = deployment(31337, "local-rust");
  const config = validateConfig({
    ...base,
    fork: undefined,
    recoveryMode: "local",
    archiveUrl: undefined,
    relayerUrl: "http://127.0.0.1:8787",
    relayerTransport: "private-queue",
    relayerDiscoverKey: true,
    transferDelivery: "relayer",
  });
  const info = {
    transport: "private-queue",
    chainId: "31337",
    pool: config.pool,
    submissionKey: testXWingKey("ab"),
  };
  const request = (async () => Response.json(info)) as typeof fetch;
  const discovered = await discoverRelayer(
    config,
    new AbortController().signal,
    request,
  );
  expect(discovered.relayerSubmissionKey).toBe(info.submissionKey);
  for (const relayerUrl of [
    "http://remote.example",
    "http://127.0.0.1:8787/path",
    "http://user:secret@127.0.0.1:8787",
  ])
    expect(() => validateConfig({ ...config, relayerUrl })).toThrow();
  for (const change of [
    { chainId: "1" },
    { pool: "0x" + "cd".repeat(20) },
    { submissionKey: "0x" + "ab".repeat(32) },
    { submissionKey: "bad" },
    { submissionKey: undefined },
  ])
    await expect(
      discoverRelayer(config, new AbortController().signal, (async () =>
        Response.json({ ...info, ...change })) as typeof fetch),
    ).rejects.toThrow();
  expect(() =>
    validateConfig({ ...config, relayerDiscoverKey: false }),
  ).toThrow();
});
it("allows capped sandbox scenarios but never accepts configured rates in a real account", () => {
  expect(() => validateConfig(preview)).not.toThrow();
  expect(() =>
    validateConfig({ ...deployment(), protocolFees: preview.protocolFees }),
  ).toThrow();
  expect(() =>
    validateConfig({
      ...preview,
      protocolFees: { stableSwapBps: 25, otherSwapBps: 25 },
    }),
  ).not.toThrow();
  for (const protocolFees of [
    // The pool has no yield fee, so the sandbox cannot show one.
    { ...preview.protocolFees, yieldBps: 0 },
    { ...preview.protocolFees, stableSwapBps: 26 },
    { ...preview.protocolFees, otherSwapBps: 26 },
    { ...preview.protocolFees, otherSwapBps: -1 },
  ])
    expect(() => validateConfig({ ...preview, protocolFees })).toThrow();
  expect(() => validateConfig({ ...preview, feePolicy: "unknown" })).toThrow();
});
it("requires a SealPool deployment for a live account", () => {
  expect(() => validateConfig({ ...sepolia, sealPool: undefined })).toThrow("SealPool deployment");
});
it("requires a transferpoint for fallback RPCs and bounds live freshness and local endpoints", () => {
  const config = deployment();
  const rpcPolicy = {
    checkpoint: { number: 100, hash: `0x${"a".repeat(64)}` },
    maxHeadAgeSeconds: 0,
    maxHeadLagBlocks: 2,
    requestTimeoutMs: 1000,
  };
  const fallback = {
    ...config,
    rpcPolicy,
    rpcFallbacks: ["http://127.0.0.1:8547"],
  };
  expect(validateConfig(fallback).rpcFallbacks).toEqual(fallback.rpcFallbacks);
  // Without a policy, fallbacks only serve history the RPC has pruned.
  expect(
    validateConfig({ ...fallback, rpcPolicy: undefined }).rpcFallbacks,
  ).toEqual(fallback.rpcFallbacks);
  for (const change of [
    { rpcFallbacks: [config.rpcUrl] },
    { rpcFallbacks: ["https://rpc.example"] },
    { rpcPolicy: { ...rpcPolicy, checkpoint: { number: 100, hash: "0x00" } } },
    { local: false, fork: undefined },
  ])
    expect(() => validateConfig({ ...fallback, ...change })).toThrow();
});
it("accepts pinned local native forks with Aave assets and maps a funded test account", () => {
  const config = validateConfig(deployment());
  expect(localAccount(config, 1)).toBe(config.accounts![0]);
  expect(() => localAccount(config, 0)).toThrow();
  expect(() => localAccount(config, 2)).toThrow();
  for (const change of [
    { fork: undefined },
    { rpcUrl: "https://rpc.example" },
    { fork: { blockNumber: 100, blockHash: "0x1" } },
    { archiveUrl: "https://archive.example" },
    { chainId: 42161 },
  ])
    expect(() => validateConfig({ ...config, ...change })).toThrow();
});
it("keeps localhost wallet IDs separate from their upstream fork identities", () => {
  for (const [source, chainId, name] of [
    [1, 31337, "Ethereum"],
    [1, 31339, "Ethereum"],
    [8453, 31338, "Base"],
  ] as const) {
    const original = deployment(source);
    const config = {
      ...original,
      chainId,
      sealPool: { ...original.sealPool!, chainId },
      fork: { ...original.fork!, chainId: source },
    };
    expect(validateConfig(config).chainId).toBe(config.chainId);
    expect(networkName(config)).toBe(`Localhost · ${name}`);
    for (const change of [
      { local: false },
      { rpcUrl: "https://rpc.example" },
      { fork: { ...config.fork, chainId: 42161 } },
      { chainId: 31340 },
    ])
      expect(() => validateConfig({ ...config, ...change })).toThrow();
  }
});
it("supports multiple deployments without silently replacing an explicit selection", () => {
  const current = deployment();
  const second = {
    ...deployment(1, "second"),
    pool: "0x0000000000000000000000000000000000000011",
  };
  second.sealPool = { ...second.sealPool!, pool: second.pool };
  second.tokens = second.tokens.map((t) => ({ ...t, pool: second.pool }));
  const catalog = validateCatalog({
    kind: "seal-deployments",
    version: 1,
    defaultDeploymentId: current.deploymentId,
    deployments: [current, deployment(8453, "base"), second],
  });
  expect(selectDeployment(catalog, "second").pool).toBe(second.pool);
  expect(selectDeployment(catalog, "base").chainId).toBe(8453);
  expect(() => selectDeployment(catalog, "old-restarted-fork")).toThrow(
    /no longer/,
  );
  expect(() =>
    validateCatalog({
      ...catalog,
      deployments: [...catalog.deployments, current],
    }),
  ).toThrow(/Duplicate/);
  expect(() =>
    validateCatalog({ ...catalog, defaultDeploymentId: "missing" }),
  ).toThrow(/default/);
});
it("rejects swap routes referencing another deployment's token or a duplicated pool", () => {
  const config = deployment();
  const route = {
    pool: "0x0000000000000000000000000000000000000012",
    tokenA: config.tokens[0].address,
    tokenB: config.tokens[1].address,
    fee: 100,
  };
  config.swap = {
    adapter: route.pool,
    factory: route.pool,
    quoter: route.pool,
    pools: [route],
  };
  expect(validateConfig(config).swap?.pools).toHaveLength(1);
  for (const mutation of [
    { tokenA: route.pool },
    { tokenB: route.tokenA },
    { fee: -1 },
    { pool: "0x0" },
  ])
    expect(() =>
      validateConfig({
        ...config,
        swap: { ...config.swap, pools: [{ ...route, ...mutation }] },
      }),
    ).toThrow();
  expect(() =>
    validateConfig({
      ...config,
      swap: { ...config.swap, pools: [route, route] },
    }),
  ).toThrow();
});

it("retains permit adapter discovery metadata when relay service is removed for recovery", () => {
  for (const recoveryMode of ["archive", "local"] as const) {
    const config = {
      ...deployment(),
      recoveryMode,
      relayerUrl: undefined,
      ...(recoveryMode === "local" ? { archiveUrl: undefined } : {}),
      depositAdapter: "0x0000000000000000000000000000000000000005",
    };
    config.tokens[0] = {
      ...config.tokens[0],
      permit: { name: "USD Coin", version: "2" },
    };
    expect(validateConfig(config).chainId).toBe(config.chainId);
    for (const depositAdapter of [
      "invalid",
      "0x0000000000000000000000000000000000000000",
    ])
      expect(() => validateConfig({ ...config, depositAdapter })).toThrow(
        /deposit adapter/,
      );
  }
});

it("allows read-only sandbox markets but cannot mistake them for an execution adapter", () => {
  expect(validateConfig(preview).marketSwap?.pools).toHaveLength(9);
  expect(() =>
    validateConfig({ ...deployment(), marketSwap: preview.marketSwap }),
  ).toThrow(/sandbox/);
  expect(() =>
    validateConfig({
      ...preview,
      marketSwap: {
        ...preview.marketSwap,
        pools: [
          { ...preview.marketSwap.pools[0], tokenA: "0x" + "99".repeat(20) },
        ],
      },
    }),
  ).toThrow(/route/);
});

it("fixed protocol requires its fee policy and excludes generic external execution", () => {
  const config = {
    ...deployment(),
    verifierPolicy: "fixed-v1" as const,
    feePolicy: "timelocked-v1" as const,
  };
  expect(() => validateConfig(config)).not.toThrow();
  expect(() => validateConfig({ ...config, feePolicy: undefined })).toThrow(
    /fee policy/,
  );
  expect(() =>
    validateConfig({ ...config, externalAdapter: preview.pool }),
  ).toThrow(/external actions/);
});

it("requires a pinned worker key for encrypted queues and permits local account recovery", () => {
  const base = {
    ...deployment(),
    recoveryMode: "local",
    archiveUrl: undefined,
    relayerUrl: "http://127.0.0.1:8789",
    relayerTransport: "private-queue",
    relayerSubmissionKey: testXWingKey("11"),
  };
  expect(() => validateConfig(base)).not.toThrow();
  for (const overrides of [
    { relayerSubmissionKey: undefined },
    { relayerTransport: undefined },
    { relayerUrl: "http://127.0.0.1:8789/prefix" },
    { relayerSubmissionKey: "0x" + "ab".repeat(32) },
  ])
    expect(() => validateConfig({ ...base, ...overrides })).toThrow();
});



it("bounds optional intent service discovery so an offline service cannot hold account startup", async () => {
  vi.useFakeTimers();
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), ms);
    return controller.signal;
  });
  try {
    const config = validateConfig(sepolia);
    const request: typeof fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new Error("offline")),
          { once: true },
        );
      });
    const result = discoverRelayer(
      config,
      new AbortController().signal,
      request,
    );
    await vi.advanceTimersByTimeAsync(3000);
    expect(await result).toBe(config);
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
});

it("binds every adapter and position to the selected pool", () => {
  const seal = sepolia.sealPool;
  const first = seal.positions[0];
  for (const change of [
    { depositAdapter: sepolia.pool }, { depositAdapter: seal.intentAdapter },
    { depositAdapter: "0x" + "00".repeat(20) },
    { positions: [first, first] }, { positions: [{ ...first, decimals: 19 }] },
    { positions: [{ ...first, token: "0x" + "00".repeat(20) }] },
  ]) expect(() => validateConfig({ ...sepolia, sealPool: { ...seal, ...change } })).toThrow();
  expect(validateConfig({ ...sepolia, sealPool: { ...seal, positions: [{ ...first, symbol: "CUSTOM" }] } }).tokens[0].symbol).toBe("CUSTOM");
});



it("accepts a hash-based pool deployment whose positions match their tokens and modes", () => {
  const eth = "0x0000000000000000000000000000000000000000";
  const token = sepolia.tokens[0].address;
  const id = (address: string, mode: number) =>
    `0x${(BigInt(address) | (BigInt(mode) << 160n)).toString(16)}`;
  const sealPool = {
    chainId: sepolia.chainId,
    pool: "0x02C56D8ee36Bd9011CA206182f2218ede899c1Eb",
    deploymentBlock: 12,
    convertAdapter: "0x1111111111111111111111111111111111111111",
    positions: [
      { id: id(eth, 0), token: eth, mode: "idle", symbol: "ETH", decimals: 18 },
      { id: id(token, 1), token, mode: "aave", symbol: "USDC", decimals: 6 },
    ],
  };
  expect(validateConfig({ ...sepolia, pool: sealPool.pool, sealPool }).sealPool).toEqual(sealPool);
  expect(() => validateConfig({ ...sepolia, sealPool: undefined })).toThrow();
  const broken = [
    { ...sealPool, chainId: 1 },
    { ...sealPool, pool: eth },
    { ...sealPool, positions: [] },
    { ...sealPool, convertAdapter: sealPool.pool },
    {
      ...sealPool,
      positions: [{ ...sealPool.positions[0], id: id(eth, 1) }],
    },
    {
      ...sealPool,
      positions: [sealPool.positions[0], sealPool.positions[0]],
    },
  ];
  for (const bad of broken)
    expect(() => validateConfig({ ...sepolia, pool: bad.pool, sealPool: bad })).toThrow(
      "Invalid hash-based pool deployment.",
    );
});

it("reads the fork's native ETH positions without a separate asset list", () => {
  const token = "0x0000000000000000000000000000000000000000";
  const pool = "0x0000000000000000000000000000000000000001";
  const position = {
    id: `0x${"0".repeat(64)}`,
    token,
    symbol: "ETH",
    decimals: 18,
    mode: "idle",
  };
  const raw = {
    version: 1,
    local: true,
    recoveryMode: "local",
    deploymentId: "fork",
    chainName: "Local fork",
    chainId: 31337,
    rpcUrl: "http://127.0.0.1:8545",
    pool,
    aavePool: pool,
    sealPool: {
      chainId: 31337,
      pool,
      deploymentBlock: 12,
      positions: [
        position,
        {
          ...position,
          id: `0x${(1n << 160n).toString(16).padStart(64, "0")}`,
          mode: "aave",
        },
      ],
    },
  };
  const config = validateConfig(raw);
  expect(config.tokens).toHaveLength(1);
  expect(config.tokens[0]).toMatchObject({
    symbol: "ETH",
    address: token,
    vault: position.id,
    deploymentBlock: 12,
  });
  expect(() => validateConfig({ ...raw, pool: token })).toThrow();
  const [idle, aave] = raw.sealPool.positions;
  expect(() =>
    validateConfig({
      ...raw,
      sealPool: {
        ...raw.sealPool,
        positions: [idle, { ...aave, decimals: 6 }],
      },
    }),
  ).toThrow();
});

it("offers the batch route where the deployment names its batch settlement, with its relayer", () => {
  const pool = "0x0000000000000000000000000000000000000001";
  const position = {
    id: `0x${"0".repeat(64)}`,
    token: "0x0000000000000000000000000000000000000000",
    symbol: "ETH",
    decimals: 18,
    mode: "idle",
  };
  const fork = {
    version: 1,
    local: true,
    recoveryMode: "local",
    deploymentId: "fork",
    chainName: "Local fork",
    chainId: 31337,
    rpcUrl: "http://127.0.0.1:8545",
    pool,
    aavePool: pool,
    relayerUrl: "http://127.0.0.1:8790",
    relayerTransport: "private-queue",
    relayerSubmissionKey: testXWingKey("49"),
    sealPool: {
      chainId: 31337,
      pool,
      deploymentBlock: 12,
      positions: [position],
    },
  };
  const settlement = "0x00000000000000000000000000000000000000b5";
  const settled = {
    ...fork,
    sealPool: { ...fork.sealPool, batchSettlement: settlement },
  };
  const read = validateConfig(settled);
  expect(read.sealPool?.batchSettlement).toBe(settlement);
  expect(batchRouteOffered(read)).toBe(true);
  expect(batchRouteOffered(validateConfig(fork))).toBe(false);
  expect(batchRouteOffered({ ...read, relayerUrl: undefined })).toBe(false);
  expect(batchRouteOffered({ ...read, preview: true })).toBe(false);
  for (const batchSettlement of ["0x12", `0x${"0".repeat(40)}`, pool, 7])
    expect(() =>
      validateConfig({
        ...fork,
        sealPool: { ...fork.sealPool, batchSettlement },
      }),
    ).toThrow("Invalid hash-based pool deployment.");
  // Sepolia's configuration names none until its pool is deployed again with it.
  expect(validateConfig(sepolia).sealPool?.batchSettlement).toBeUndefined();
  expect(batchRouteOffered(validateConfig(sepolia))).toBe(false);
});
