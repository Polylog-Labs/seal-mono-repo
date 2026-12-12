import type { Page } from "@playwright/test";
import * as utils from "ethers";
import config from "../../test-support/sepolia-config.json" with { type: "json" };

/** The deployment's RPC answers as an empty chain at its checkpoint: no live network. */
export async function serveSepoliaRpc(context: Pick<Page, "route">) {
  const height = config.rpcPolicy.checkpoint.number + 10;
  const hash = (n: number) =>
    n === config.rpcPolicy.checkpoint.number
      ? config.rpcPolicy.checkpoint.hash
      : utils.toBeHex(n, 32);
  const zero = utils.toBeHex(0, 32);
  await context.route(
    (url) =>
      [config.rpcUrl, ...config.rpcFallbacks].some(
        (rpc) => url.href === new URL(rpc).href,
      ) || url.pathname === "/api/sepolia-rpc",
    async (route) => {
      const reply = (q: { id: number; method: string; params: any[] }) => {
        const ok = (result: unknown) => ({ jsonrpc: "2.0", id: q.id, result });
        if (q.method === "eth_chainId") return ok("0xaa36a7");
        if (q.method === "net_version") return ok("11155111");
        if (q.method === "eth_blockNumber") return ok(utils.toQuantity(height));
        if (q.method === "eth_getBlockByNumber") {
          const n = ["latest", "safe", "pending"].includes(q.params[0])
            ? height
            : q.params[0] === "finalized"
              ? config.rpcPolicy.checkpoint.number
              : Number(q.params[0]);
          return ok({
            number: utils.toQuantity(n),
            hash: hash(n),
            parentHash: hash(n - 1),
            timestamp: utils.toQuantity(Math.floor(Date.now() / 1000)),
            nonce: "0x0000000000000000",
            difficulty: "0x0",
            gasLimit: "0x1c9c380",
            gasUsed: "0x0",
            miner: config.pool,
            extraData: "0x",
            transactions: [],
            baseFeePerGas: "0x1",
          });
        }
        if (q.method === "eth_getLogs") return ok([]);
        if (q.method === "eth_call") return ok(zero);
        if (q.method === "eth_gasPrice") return ok("0x1");
        return {
          jsonrpc: "2.0",
          id: q.id,
          error: { code: -32601, message: "Not served by this fixture" },
        };
      };
      const body = route.request().postDataJSON();
      await route.fulfill({
        headers: { "access-control-allow-origin": "*" },
        json: Array.isArray(body) ? body.map(reply) : reply(body),
      });
    },
  );
}

export async function serveOfflineRelayer(context: Pick<Page, "route">) {
  await context.route(`${config.relayerUrl}/**`, (route) =>
    route.fulfill({
      status: 503,
      headers: { "access-control-allow-origin": "*" },
      json: { error: "Service unavailable" },
    }),
  );
}
