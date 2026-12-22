import { describe, test } from "node:test";
import { createHash } from "node:crypto";
import { checkRelay, matchesDefaultProver } from "../../release/sepolia.ts";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { hexlify, toBeHex } from "ethers";
import { xwingPublicKey } from "@seal-pool/sdk";
import {
  SYNTHETIC_USDC,
  SYNTHETIC_WETH,
  syntheticDeployment,
} from "../support/testnet.ts";
import { relayerConfig } from "../../relayer/prepare-relayer.ts";
import { ethereumLaunchPositions } from "../../lib/ethereum-listings.ts";
import {
  type SealListing,
  type SealPosition,
  sealListings,
  sealPositions,
} from "../../lib/seal-deployment.ts";
import sepolia from "../../../seal-pool/packages/contracts/deployments/profiles/position-sepolia.json" with { type: "json" };

const keys = {
  executor: "0x" + "11".repeat(20),
  submissionKey: hexlify(xwingPublicKey(new Uint8Array(32), "submission")),
};
const weth = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
const usdc = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const zero = "0x" + "00".repeat(20);
const MARKET = [
  "intentAdapter",
  "depositAdapter",
  "depositAddressFactory",
  "depositSweeps",
  "solver",
  "rfq",
  "treasury",
];

test("service configuration names the pool, its positions and the operations' gas budgets", () => {
  const deployment = syntheticDeployment();
  const relay = relayerConfig(deployment, keys);
  assert.equal(relay.pool, deployment.sealPool.pool);
  assert.equal(relay.deploymentBlock, 7);
  assert.equal(relay.mode, "simulate");
  assert.deepEqual(relay.positions, deployment.sealPool.positions);
  // One asset per token: ETH leaves the pool as WETH and is priced as WETH.
  assert.deepEqual(relay.assets, {
    [zero]: {
      underlying: SYNTHETIC_WETH,
      symbol: "WETH",
      decimals: 18,
      nativeWrapped: true,
      usd: [],
      testFee: null,
    },
    [SYNTHETIC_USDC.toLowerCase()]: {
      underlying: SYNTHETIC_USDC,
      symbol: "USDC",
      decimals: 6,
      nativeWrapped: false,
      usd: [],
      testFee: null,
    },
  });
  // Sepolia's floors.
  assert.deepEqual(relay.actionGas, {
    transfer: 9_000_000,
    withdraw: 9_000_000,
    consolidate: 18_500_000,
  });
  assert.equal(relay.overrides.feeClaimGas, relay.actionGas.transfer);
  for (const key of [...MARKET, "scope", "feePrecommitment"])
    assert.ok(!(key in relay), key);
});

test("serves the market adapters of the selected SealPool", () => {
  const deployment = syntheticDeployment();
  const address = (n: number) => "0x" + n.toString(16).padStart(40, "0");
  const adapters = {
    intentAdapter: address(10),
    rfqAdapter: address(11),
    depositAdapter: address(12),
    depositAddressFactory: address(13),
  };
  const configured = {
    ...deployment,
    sealPool: { ...deployment.sealPool, ...adapters },
  };
  const relay = relayerConfig(configured, keys);
  assert.equal(relay.intentAdapter, adapters.intentAdapter);
  assert.deepEqual(relay.rfq, { adapter: adapters.rfqAdapter });
  assert.equal(relay.depositAdapter, adapters.depositAdapter);
  assert.equal(relay.depositAddressFactory, adapters.depositAddressFactory);
  for (const invalid of [
    zero,
    keys.executor,
    configured.sealPool.pool,
    adapters.depositAdapter,
    "invalid",
  ])
    assert.throws(
      () =>
        relayerConfig(
          {
            ...configured,
            sealPool: { ...configured.sealPool, intentAdapter: invalid },
          },
          keys,
        ),
      /market adapter/,
    );
});

test("Ethereum budgets cover the fork measurements of every relayed operation with headroom", () => {
  const convertAdapter = "0x" + "ce".repeat(20);
  const deployment = {
    ...syntheticDeployment(),
    chainId: 1,
    sealPool: {
      ...syntheticDeployment().sealPool,
      chainId: 1,
      weth,
      convertAdapter,
      codeHashes: { [convertAdapter]: "0x" + "ff".repeat(32) },
    },
  };
  const relay = relayerConfig(deployment, keys);
  const report = JSON.parse(
    readFileSync(
      new URL("../../../config/measured-gas.json", import.meta.url),
      "utf8",
    ),
  );
  for (const operation of [
    "transfer",
    "withdraw",
    "consolidate",
    "convert",
  ] as const) {
    const forms = report.measurements.filter(
      (m: { operation: string; relayed: boolean }) =>
        m.relayed && m.operation === operation,
    );
    assert.ok(forms.length, operation);
    if (operation === "convert") {
      const ids = [
        "convert-idle-aave-2-relayed",
        "convert-aave-idle-2-relayed",
      ];
      const plan = JSON.parse(
        readFileSync(
          new URL("../../../config/gas-estimates.json", import.meta.url),
          "utf8",
        ),
      );
      const catalog = JSON.parse(
        readFileSync(
          new URL("../../../config/action-gas.json", import.meta.url),
          "utf8",
        ),
      );
      assert.deepEqual(
        [...plan.basis.measurements.convert].sort(),
        [...ids].sort(),
      );
      const entry = catalog.entries.find(
        (item: { id: string }) => item.id === "1:convert:*:*",
      );
      assert.equal(entry?.gas, 6_000_000);
      assert.equal(entry.bytes, 98_304);
      assert.equal(
        entry.calldata.nonzero,
        Math.max(
          ...forms.map((form: { calldataBytes: number }) => form.calldataBytes),
        ),
      );
      for (const id of ids) {
        const row = forms.find((form: { id: string }) => form.id === id);
        assert.equal(row?.notes, 2, id);
        assert.equal(row.action, "convert");
        assert.equal(row.method, "ConvertAdapter.convert");
      }
    }
    const budget = relay.actionGas[operation];
    assert.ok(budget, operation);
    for (const form of forms)
      assert.ok(budget >= Math.ceil((form.gas * 12_500) / 10000), form.id);
  }
});

test("Ethereum prices only tokens with a fee policy, by their underlying", () => {
  const base = syntheticDeployment();
  const position = (token: string, symbol: string, decimals: number) => ({
    ...base.sealPool.positions[2],
    id: "0x" + BigInt(token).toString(16).padStart(64, "0"),
    token,
    symbol,
    decimals,
  });
  const deployment = {
    ...base,
    chainId: 1,
    sealPool: {
      ...base.sealPool,
      chainId: 1,
      weth,
      positions: [
        base.sealPool.positions[0],
        position(usdc, "USDC", 6),
        position(SYNTHETIC_USDC, "XYZ", 6),
      ],
    },
  };
  const relay = relayerConfig(deployment, keys);
  assert.deepEqual(Object.keys(relay.assets), [zero, usdc.toLowerCase()]);
  assert.equal(relay.assets[zero].symbol, "WETH");
  assert.equal(relay.assets[zero].underlying, weth);
  assert.equal(relay.assets[zero].nativeWrapped, true);
  assert.equal(relay.assets[usdc.toLowerCase()].symbol, "USDC");
  assert.ok(relay.nativeUsd.length);
  assert.throws(
    () =>
      relayerConfig(
        {
          ...deployment,
          sealPool: {
            ...deployment.sealPool,
            positions: [position(usdc, "USDC", 18)],
          },
        },
        keys,
      ),
    /decimals/,
  );
});

test("Base uses native USDC, canonical WETH and OP Stack fee inputs", () => {
  const sample = syntheticDeployment();
  const token = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  const wrapped = "0x4200000000000000000000000000000000000006";
  const deployment = {
    ...sample,
    chainId: 8453,
    sealPool: {
      ...sample.sealPool,
      chainId: 8453,
      weth: wrapped,
      positions: [
        sample.sealPool.positions[0],
        ...[token, usdc].map((address) => ({
          ...sample.sealPool.positions[2],
          id: "0x" + BigInt(address).toString(16).padStart(64, "0"),
          token: address,
        })),
      ],
    },
  };
  const relay = relayerConfig(deployment, keys);
  assert.equal(relay.mode, "simulate");
  assert.deepEqual(Object.keys(relay.assets), [zero, token.toLowerCase()]);
  assert.equal(relay.assets[zero].underlying, wrapped);
  assert.equal(
    relay.assets[token.toLowerCase()].usd[0].address,
    "0x7e860098F58bBFC8648a4311b374B1D669a2bc6B",
  );
  assert.equal(relay.nativeUsd[0].maxAgeSeconds, 1320);
  assert.equal(
    relay.gasPriceOracle,
    "0x420000000000000000000000000000000000000F",
  );
  assert.equal(
    relay.sequencerUptimeFeed,
    "0xBCF85224fc0756B9Fa45aA7892530B47e10b6433",
  );
  assert.throws(
    () =>
      relayerConfig(
        {
          ...deployment,
          sealPool: { ...deployment.sealPool, weth },
        },
        keys,
      ),
    /Base WETH/,
  );
});

test("a local deployment prices a test fee in every token", () => {
  const base = syntheticDeployment();
  const relay = relayerConfig(
    {
      ...base,
      chainId: 31337,
      sealPool: { ...base.sealPool, chainId: 31337 },
    },
    keys,
  );
  assert.deepEqual(
    Object.values(relay.assets).map((asset: any) => asset.testFee),
    ["10000000000000000", "10000"],
  );
  assert.deepEqual(relay.actionGas, {
    transfer: 6_000_000,
    withdraw: 6_000_000,
    consolidate: 12_000_000,
  });
});

test("the wallet and launcher mirror the Ethereum launch positions on Sepolia", () => {
  const deployment = JSON.parse(
    readFileSync(
      new URL("../../../config/sepolia/testnet-config.json", import.meta.url),
      "utf8",
    ),
  );
  const relay = relayerConfig(deployment, keys);
  assert.equal(relay.chainId, 11155111);
  const expected = sealPositions(
    sealListings(sepolia.assets as SealListing[], sepolia.weth),
  );
  const shape = ({ symbol, decimals, mode }: SealPosition) => ({
    symbol,
    decimals,
    mode,
  });
  assert.deepEqual(expected.map(shape), ethereumLaunchPositions().map(shape));
  assert.equal(sepolia.weth, sepolia.solver.wrappedNative);
  assert.equal(deployment.sealPool.weth, sepolia.weth);
  assert.deepEqual(deployment.sealPool.positions, expected);
  assert.deepEqual(relay.positions, expected);
  for (const position of relay.positions)
    assert.equal(
      relay.assets[position.token.toLowerCase()].decimals,
      position.decimals,
    );
});

test("the relayer accepts at most 128 distinct positions", () => {
  const deployment = syntheticDeployment();
  const build = (count: number) =>
    relayerConfig(
      {
        ...deployment,
        sealPool: {
          ...deployment.sealPool,
          positions: Array.from({ length: count }, (_, i) => ({
            ...deployment.sealPool.positions[2],
            id: toBeHex(0x1000 + i, 32),
            token: toBeHex(0x1000 + i, 20),
          })),
        },
      },
      keys,
    );
  assert.equal(build(128).positions.length, 128);
  assert.throws(() => build(129), /deployment identity/);
});

test("shared relay assets keep one identity across idle and Aave positions", () => {
  const deployment = syntheticDeployment();
  const seal = deployment.sealPool;
  const positions = seal.positions;
  const rejected = (items: typeof positions, reason: RegExp) =>
    assert.throws(
      () =>
        relayerConfig(
          { ...deployment, sealPool: { ...seal, positions: items } },
          keys,
        ),
      reason,
    );
  rejected([...positions, { ...positions[0] }], /position deployment/);
  rejected([{ ...positions[0], symbol: "é".repeat(9) }], /position deployment/);
  rejected([{ ...positions[0], decimals: 6 }], /decimals/);
  rejected([{ ...positions[2], decimals: 19 }], /decimals/);
  for (const change of [{ decimals: 18 }, { symbol: "DAI" }]) {
    const pair = [positions[2], { ...positions[3], ...change }];
    rejected(pair, /token metadata/);
    rejected([...pair].reverse(), /token metadata/);
  }
  assert.deepEqual(
    relayerConfig(
      {
        ...deployment,
        sealPool: { ...seal, positions: [...positions].reverse() },
      },
      keys,
    ).assets,
    relayerConfig(deployment, keys).assets,
  );
});

test("the Ethereum relayer requires the WETH address in the fee policy", () => {
  const deployment = syntheticDeployment();
  for (const weth of [SYNTHETIC_WETH, usdc]) {
    assert.throws(
      () =>
        relayerConfig(
          {
            ...deployment,
            chainId: 1,
            sealPool: { ...deployment.sealPool, chainId: 1, weth },
          },
          keys,
        ),
      /Ethereum WETH/,
    );
  }
});

test("service configuration rejects other pools, zero or malformed identities", () => {
  const deployment = syntheticDeployment();
  const seal = deployment.sealPool;
  const invalid = (change: object, expected: RegExp) =>
    assert.throws(
      () => relayerConfig({ ...deployment, ...change }, keys),
      expected,
    );
  invalid({ chainId: 5 }, /deployment identity/);
  invalid({ sealPool: undefined }, /deployment identity/);
  invalid({ sealPool: { ...seal, chainId: 1 } }, /deployment identity/);
  invalid({ sealPool: { ...seal, pool: zero } }, /deployment identity/);
  invalid(
    { sealPool: { ...seal, pool: keys.executor } },
    /deployment identity/,
  );
  invalid({ sealPool: { ...seal, weth: zero } }, /deployment identity/);
  invalid({ sealPool: { ...seal, positions: [] } }, /deployment identity/);
  for (const change of [
    { id: "0x1" },
    { mode: "loop" },
    { token: "0x1" },
    { decimals: 37 },
    { symbol: "" },
  ])
    invalid(
      {
        sealPool: {
          ...seal,
          positions: [{ ...seal.positions[2], ...change }],
        },
      },
      /position deployment/,
    );
  assert.throws(
    () => relayerConfig(deployment, { ...keys, executor: zero }),
    /deployment identity/,
  );
  assert.throws(
    () => relayerConfig(deployment, { ...keys, submissionKey: "0x00" }),
    /public key/,
  );
});

test("the deploy build verifies through the first public Sepolia RPC that serves the pool's deployment block", async () => {
  const { createServer } = await import("node:http");
  const { pickVerificationRpc } = await import(
    "../../build/pick-verification-rpc.ts"
  );
  const fromBlock = 100;
  // Each fake node answers eth_chainId and eth_getBlockByNumber the way one kind of provider does.
  // Only the block header is asked for: an ordinary full node qualifies, no archive state.
  const node = (chainId: string, block: object | null | Error) =>
    new Promise<{ url: string; close: () => void }>((resolve) => {
      const server = createServer((request, response) => {
        let body = "";
        request.on("data", (chunk) => (body += chunk));
        request.on("end", () => {
          const { method, params } = JSON.parse(body);
          const reply =
            method === "eth_chainId"
              ? { result: chainId }
              : (assert.equal(method, "eth_getBlockByNumber"),
                assert.deepEqual(params, ["0x64", false]),
                block instanceof Error
                  ? { error: { message: block.message } }
                  : { result: block });
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify({ jsonrpc: "2.0", id: 1, ...reply }));
        });
      });
      server.listen(0, "127.0.0.1", () => {
        const { port } = server.address() as { port: number };
        resolve({
          url: `http://127.0.0.1:${port}`,
          close: () => server.close(),
        });
      });
    });
  const header = { number: "0x64", hash: "0x" + "cd".repeat(32) };
  const wrongChain = await node("0x1", header);
  const missing = await node("0xaa36a7", null);
  const failing = await node("0xaa36a7", new Error("history unavailable"));
  const full = await node("0xaa36a7", header);
  try {
    const picked = await pickVerificationRpc({
      chainId: 11155111,
      rpcFallbacks: [wrongChain.url, missing.url, failing.url, full.url],
      rpcUrl: missing.url,
      sealPool: { deploymentBlock: fromBlock },
    });
    assert.equal(picked.url, full.url);
    assert.equal(picked.failures.length, 3);
    assert.match(picked.failures[0], /chain 1, not 11155111/);
    assert.match(picked.failures[1], /no pool deployment block/);
    assert.match(picked.failures[2], /history unavailable/);
    const none = await pickVerificationRpc({
      chainId: 11155111,
      rpcFallbacks: [missing.url],
      sealPool: { deploymentBlock: fromBlock },
    });
    assert.equal(none.url, undefined);
  } finally {
    for (const server of [wrongChain, missing, failing, full]) server.close();
  }
});

describe("Sepolia release", () => {
  const commit = "abc1234".padEnd(40, "0");
  const pool = "0xabc";
  const factory = "0xdEf";
  const target = { chainId: "11155111", pool: "0xAbC" };
  const health = {
    ...target,
    ok: true,
    signingPaused: false,
    commit,
  };
  const batch = {
    slots: 16,
    operations: ["transfer", "withdraw"],
    tiers: [4, 8, 16],
    defaultTier: 8,
    windows: [3600],
  };
  const info = { ...target, batch, depositAddresses: { factory: "0xDef" } };

  function replies(healthReply: unknown, infoReply: unknown): typeof fetch {
    return async (url, options) => {
      assert.equal(options?.redirect, "error");
      const body = String(url).endsWith("/health") ? healthReply : infoReply;
      if (body instanceof Error) throw body;
      return body instanceof Response ? body : Response.json(body);
    };
  }

  test("accept the wallet's longer waits when a host omits the shortest window", async () => {
    const longer = { ...batch, windows: [14400, 43200] };
    const result = await checkRelay(
      commit,
      pool,
      factory,
      replies(health, { ...info, batch: longer }),
    );
    assert.deepEqual(result.info, {
      url: "https://intent.sealpool.app/relay/info",
      status: 200,
      sameDeployment: true,
      sameFactory: true,
      matched: true,
      batch: longer,
    });
  });

  test("a matching short revision never qualifies the service for release", async () => {
    for (const revision of [
      commit.slice(0, 7),
      commit.slice(0, 39),
      commit.slice(0, 39) + "1",
    ]) {
      const result = await checkRelay(
        commit,
        pool,
        factory,
        replies({ ...health, commit: revision }, info),
      );
      assert.equal(result.health.status, 200);
      assert.equal(result.health.matched, false);
      assert.equal(result.info.matched, true);
      assert.ok("revision" in result.health);
      assert.equal(result.health.revision, revision);
    }
    const short = commit.slice(0, 7);
    const bothShort = await checkRelay(
      short,
      pool,
      factory,
      replies({ ...health, commit: short }, info),
    );
    assert.equal(bothShort.health.matched, false);
  });

  test("compare both public relayer responses to the same chain, pool and release", async () => {
    const valid = await checkRelay(
      commit,
      pool,
      factory,
      replies(health, info),
    );
    assert.ok(valid.health.matched && valid.info.matched);
    for (const changes of [
      { commit: "abc" },
      { commit: "def1234" },
      { pool: "0xdef" },
      { signingPaused: true },
      { ok: false },
    ]) {
      const result = await checkRelay(
        commit,
        pool,
        factory,
        replies({ ...health, ...changes }, info),
      );
      assert.ok(!result.health.matched && result.info.matched);
    }
    for (const changes of [
      { chainId: 1 },
      { depositAddresses: undefined },
      { depositAddresses: { factory: "0x111" } },
      { batch: null },
      { batch: { ...batch, windows: [] } },
      { batch: { ...batch, windows: [1800] } },
      { batch: { ...batch, windows: [14400, 3600] } },
      { batch: { ...batch, defaultTier: 2 } },
      { batch: { ...batch, operations: [...batch.operations, "convert"] } },
      { batch: { ...batch, tiers: [4, 16] } },
      { batch: { ...batch, operations: ["withdraw"] } },
    ]) {
      const result = await checkRelay(
        commit,
        pool,
        factory,
        replies(health, { ...info, ...changes }),
      );
      assert.ok(result.health.matched && !result.info.matched);
    }
  });

  test("preserve both HTTP outcomes without response bodies during a relayer outage", async () => {
    const both = await checkRelay(
      commit,
      pool,
      factory,
      replies(
        new Response("internal details", { status: 502 }),
        new Response("internal details", { status: 503 }),
      ),
    );
    assert.deepEqual([both.health.status, both.info.status], [502, 503]);
    assert.ok(!both.health.matched && !both.info.matched);
    assert.ok(!JSON.stringify(both).includes("internal details"));
    const one = await checkRelay(
      commit,
      pool,
      factory,
      replies(new Error("internal details"), info),
    );
    assert.ok(!one.health.matched && one.info.matched);
    assert.equal(one.health.status, null);
    assert.ok(!JSON.stringify(one).includes("internal details"));
  });
});

test("Default prover release checks require the finalized deployment and all three public files", () => {
  const inputs = Object.fromEntries(
    [
      "testnet-config.json",
      "relayer-pins.json",
      "deployment-receipts.json",
    ].map((name) => [name, readFileSync("config/sepolia/" + name)]),
  );
  const pool = JSON.parse(inputs["deployment-receipts.json"].toString()).pool;
  const report = {
    profile: "default",
    environment: "sepolia",
    finalized: true,
    pool,
    input_sha256: Object.fromEntries(
      Object.entries(inputs).map(([key, data]) => [
        key,
        createHash("sha256").update(data).digest("hex"),
      ]),
    ),
  };
  assert.equal(matchesDefaultProver(report, pool.toLowerCase(), inputs), true);
  for (const changes of [
    { profile: "legacy" },
    { environment: "sepolia-fork" },
    { finalized: false },
    { pool: weth },
    { input_sha256: {} },
  ])
    assert.equal(
      matchesDefaultProver({ ...report, ...changes }, pool, inputs),
      false,
    );
  for (const name of Object.keys(inputs)) {
    assert.equal(
      matchesDefaultProver(report, pool, {
        ...inputs,
        [name]: Buffer.from("{}"),
      }),
      false,
    );
  }
});
