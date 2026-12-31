import { test, type BrowserContext, type Page } from "@playwright/test";
import { SEAL_POOL } from "@seal-pool/sdk/stark";
import { AbiCoder, id, toQuantity, ZeroAddress } from "ethers";
import original from "../../test-support/fork-deployment.ts";

/**
 * An empty SealPool behind an intercepted RPC: the app can open an
 * account and sync without any network. Never reaches Sepolia.
 */
export type PoolConfig = typeof original;
export const rpcUrl = "https://position-rpc.example.test/";

/** Hold a mocked response until the test has checked the pending state. */
export function deferredResponse() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

const selector = (signature: string) => id(signature).slice(0, 10);
export type RpcRequest = { id: number; method: string; params: any[] };
type RpcResult = (request: RpcRequest) => string | undefined;
/** One call's whole JSON-RPC reply, or undefined to leave the call to the layers below. */
export type RpcLayer = (request: RpcRequest) => unknown;
const rpcLayers = new WeakMap<object, RpcLayer[]>();

/**
 * Answers calls to the pool's RPC ahead of `emptySealPool`, one call at a time. The app's RPC
 * transport sends concurrent reads as one JSON-RPC batch, and a Playwright route can only answer
 * or pass on a request whole, so a fixture that adds to the pool is a layer of the pool's own
 * route: each call of a batch goes to the newest layer that answers it, else to the empty pool.
 */
export function layerPoolRpc(page: Pick<Page, "route">, layer: RpcLayer) {
  const layers = rpcLayers.get(page);
  if (!layers)
    throw new Error("Install the pool (emptySealPool) on this page first");
  layers.push(layer);
}

const matchesAddress = (
  filter: string | string[] | undefined,
  address: string,
) => [filter].flat().some((a) => a?.toLowerCase() === address.toLowerCase());

/** The registry the wallet reconstructs from deployment events, as returned by eth_getLogs. */
export function registrationLogs(
  config: PoolConfig,
  filter: {
    address?: string | string[];
    fromBlock: string;
    toBlock: string;
    topics?: (string | string[] | null)[];
  },
) {
  const deployment = config.sealPool!;
  const height = deployment.deploymentBlock;
  if (
    !matchesAddress(filter.address, deployment.pool) ||
    Number(filter.fromBlock) > height ||
    Number(filter.toBlock) < height
  )
    return [];
  return deployment.positions.flatMap((position, index) => {
    const encoded = SEAL_POOL.encodeEventLog("PositionRegistered", [
      position.id,
      position.token,
      position.mode === "idle" ? 0 : 1,
    ]);
    if (
      filter.topics?.some(
        (wanted, i) => wanted && ![wanted].flat().includes(encoded.topics[i]),
      )
    )
      return [];
    return [
      {
        ...encoded,
        address: deployment.pool,
        blockHash: config.rpcPolicy?.checkpoint.hash ?? id("deployment block"),
        blockNumber: toQuantity(height),
        transactionHash: id("register " + position.id),
        transactionIndex: "0x0",
        logIndex: toQuantity(index),
        removed: false,
      },
    ];
  });
}

export async function emptySealPool(
  /** A page, or a whole context (every tab it opens). */
  page: Page | BrowserContext,
  config: typeof original,
  testTokenGuardian?: string,
  receipts: { data: string; topics: string[]; transactionHash: string }[] = [],
  resultFor?: RpcResult,
) {
  // Never the hosted relayer: a 404 for the whole context unless the spec routes it on the page
  // (page routes come before context routes, whenever they were added). See fixtures/test.ts.
  if (config.relayerUrl)
    await ("context" in page ? page.context() : page).route(
      `${new URL(config.relayerUrl).origin}/**`,
      (route) => route.fulfill({ status: 404, json: { error: "not_found" } }),
    );
  const height = config.walletDeployment.fromBlock + 1;
  const block = {
    number: toQuantity(height),
    hash: id("SealPool head"),
    parentHash: id("SealPool parent"),
    timestamp: toQuantity(Math.floor(Date.now() / 1000)),
    nonce: "0x0000000000000000",
    difficulty: "0x0",
    gasLimit: "0x1c9c380",
    gasUsed: "0x0",
    miner: ZeroAddress,
    extraData: "0x",
    transactions: [],
    baseFeePerGas: "0x1",
  };
  const decimals = new Map([
    ...config.walletDeployment.positions.map(
      (position) => [position.id.toLowerCase(), position.decimals] as const,
    ),
    ...config.walletDeployment.positions.map(
      (position) =>
        [position.underlying.toLowerCase(), position.decimals] as const,
    ),
  ]);
  const coder = AbiCoder.defaultAbiCoder();
  const words = new Map([
    [selector("totalShares(uint256)"), coder.encode(["uint256"], [10n ** 30n])],
    [selector("currentRoot()"), coder.encode(["bytes32"], [id("test root")])],
    [selector("allowance(address,address)"), coder.encode(["uint256"], [0n])],
    [selector("balanceOf(address)"), coder.encode(["uint256"], [1000_000000n])],
    // The Aave positions' aToken (vault-math.ts): its balanceOf is the line above.
    [
      selector("aTokenOf(address)"),
      coder.encode(["address"], ["0x00000000000000000000000000000000000a7043"]),
    ],
  ]);
  if (testTokenGuardian)
    words.set(
      selector("GUARDIAN()"),
      coder.encode(["address"], [testTokenGuardian]),
    );
  const answer = (q: RpcRequest) => {
    const supplied = resultFor?.(q);
    if (supplied !== undefined)
      return { jsonrpc: "2.0", id: q.id, result: supplied };
    let result;
    if (q.method === "eth_chainId") result = toQuantity(config.chainId);
    if (q.method === "eth_blockNumber") result = block.number;
    if (q.method === "eth_getBlockByNumber") {
      const requested = q.params[0];
      const checkpoint = config.rpcPolicy?.checkpoint;
      result =
        checkpoint && Number(requested) === checkpoint.number
          ? {
              ...block,
              number: toQuantity(checkpoint.number),
              hash: checkpoint.hash,
            }
          : block;
    }
    if (q.method === "eth_getLogs") {
      const filter = q.params[0];
      result = registrationLogs(config, filter);
      if (
        matchesAddress(filter.address, config.pool) &&
        Number(filter.fromBlock) <= height &&
        Number(filter.toBlock) >= height
      ) {
        for (const [index, receipt] of receipts.entries()) {
          if (
            filter.topics?.some(
              (wanted: string | string[] | null, i: number) =>
                wanted && ![wanted].flat().includes(receipt.topics[i]),
            )
          )
            continue;
          result.push({
            ...receipt,
            address: config.pool,
            blockHash: block.hash,
            blockNumber: block.number,
            transactionIndex: "0x0",
            logIndex: toQuantity(index),
            removed: false,
          });
        }
      }
    }
    if (q.method === "eth_call") {
      const call = q.params[0];
      const method = call.data.slice(0, 10);
      const inputs = "0x" + call.data.slice(10);
      if (method === selector("decimals()")) {
        result = coder.encode(["uint8"], [decimals.get(call.to.toLowerCase())]);
      } else if (
        method === selector("previewDeposit(address,uint256,uint256)")
      ) {
        const [, , amount] = coder.decode(
          ["address", "uint256", "uint256"],
          inputs,
        );
        result = coder.encode(["uint256"], [amount]);
      } else if (method === selector("previewRedeem(uint256,uint256)")) {
        const [, shares] = coder.decode(["uint256", "uint256"], inputs);
        result = coder.encode(["uint256"], [shares]);
      } else result = words.get(method);
    }
    return result !== undefined
      ? { jsonrpc: "2.0", id: q.id, result }
      : {
          jsonrpc: "2.0",
          id: q.id,
          error: {
            code: -32601,
            // Names the call, so a spec that needs it can see what to answer.
            message: `Unsupported fixture call: ${q.method}${q.method === "eth_call" ? ` ${q.params[0].data.slice(0, 10)} to ${q.params[0].to}` : ""}`,
          },
        };
  };
  const layers: RpcLayer[] = [];
  rpcLayers.set(page, layers);
  const reply = async (q: RpcRequest) => {
    for (const layer of [...layers].reverse()) {
      const answered = await layer(q);
      if (answered !== undefined) return answered;
    }
    return answer(q);
  };
  await page.route(rpcUrl, async (route) => {
    // The app's internet check: any answer means the network works.
    if (route.request().method() === "HEAD") return route.fulfill();
    const body = route.request().postDataJSON();
    return route.fulfill({
      json: Array.isArray(body)
        ? await Promise.all(body.map(reply))
        : await reply(body),
    });
  });
}

/**
 * The account catalog the app may load: the interaction suite's
 * VITE_CONFIG_URL (test-support), or a dev server's local/testnet file.
 * `/preview-config.json` is never replaced: it is also the sandbox catalog, so
 * a server whose account catalog *is* the preview (VITE_CONFIG_URL=
 * /preview-config.json) opens the sandbox. Run these specs with
 * `--config playwright.interactions.config.ts`, or SEAL_TEST_URL pointing at a
 * server started with the test-support VITE_CONFIG_URL.
 */
export const accountCatalog = (url: URL) =>
  // The committed deployment is a module the testnet dispenser imports, not a catalog.
  !url.pathname.endsWith("/config/sepolia/testnet-config.json") &&
  /\/(test-support\/sepolia-config|local-config|testnet-config)\.json$/.test(
    url.pathname,
  );

/** Serves `config` as the app configuration, with its RPC intercepted, and opens the app. */
export async function servePool(
  page: Page,
  config: PoolConfig,
  testTokenGuardian?: string,
  resultFor?: RpcResult,
) {
  const live =
    config.chainId === 11155111 &&
    process.env.SEAL_POSITION_UNLOCK_LIVE === "1";
  if (live) test.setTimeout(150_000);
  await page.route(accountCatalog, (route) =>
    route.fulfill({
      json: live ? config : { ...config, rpcUrl, rpcFallbacks: [] },
    }),
  );
  if (!live)
    await emptySealPool(page, config, testTokenGuardian, [], resultFor);
}

export async function installPool(
  page: Page,
  config: PoolConfig,
  testTokenGuardian?: string,
  resultFor?: RpcResult,
) {
  await servePool(page, config, testTokenGuardian, resultFor);
  await page.goto("/");
}
