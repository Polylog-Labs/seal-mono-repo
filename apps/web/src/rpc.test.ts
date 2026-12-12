import { expect, it, vi } from "vitest";
import type { Config } from "./types";
import { createServer } from "node:http";
import {
  accountRpc,
  assertWalletFork,
  prunedHistory,
  swapRpc,
  swapEstimateRpc,
  WalletForkMismatchError,
} from "./rpc";
import { errorText } from "./errors";

it("foreground prices do not wait for a saturated account RPC queue", async () => {
  let finishBackground!: () => void;
  const background = new Promise<void>((resolve) => {
    finishBackground = resolve;
  });
  let backgroundCount = 0;
  let saturated!: () => void;
  const started = new Promise<void>((resolve) => {
    saturated = resolve;
  });
  const hash = (number: number) => `0x${number.toString(16).padStart(64, "0")}`;
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const requests = Array.isArray(body) ? body : [body];
    const replies = await Promise.all(
      requests.map(async (query: any) => {
        let result: unknown;
        if (query.method === "eth_chainId") result = "0x1";
        else if (query.method === "eth_getBlockByNumber") {
          const number = query.params[0] === "latest" ? 2 : 1;
          result = {
            number: `0x${number}`,
            hash: hash(number),
            timestamp: `0x${Math.floor(Date.now() / 1000).toString(16)}`,
          };
        } else {
          if (query.params[0].data === "0xaaaa") {
            if (++backgroundCount === 8) saturated();
            await background;
          }
          result = "0x01";
        }
        return { jsonrpc: "2.0", id: query.id, result };
      }),
    );
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(Array.isArray(body) ? replies : replies[0]));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const config = {
    chainId: 1,
    rpcUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    rpcPolicy: {
      checkpoint: { number: 1, hash: hash(1) },
      maxHeadAgeSeconds: 120,
      maxHeadLagBlocks: 12,
      requestTimeoutMs: 2000,
    },
  } as Config;
  const account = swapRpc(config);
  const estimates = swapEstimateRpc(config);
  const pending = Array.from({ length: 8 }, (_, id) =>
    account.send("eth_call", [
      { data: "0xaaaa", to: `0x${id.toString(16).padStart(40, "0")}` },
      "latest",
    ]),
  );
  try {
    await started;
    expect(accountRpc(config)).toBe(account);
    expect(swapEstimateRpc(config)).toBe(estimates);
    expect(estimates).not.toBe(account);
    await expect(
      estimates.send("eth_call", [{ data: "0xbbbb" }, "latest"]),
    ).resolves.toBe("0x01");
    expect(backgroundCount).toBe(8);
  } finally {
    finishBackground();
    await Promise.allSettled(pending);
    account.destroy();
    estimates.destroy();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it("rejects a mainnet wallet even when its chain ID matches the local native fork", async () => {
  const config = {
    local: true,
    chainId: 1,
    rpcUrl: "http://127.0.0.1:8547",
    fork: { blockNumber: 100, blockHash: `0x${"a".repeat(64)}` },
  } as Config;
  const fork = {
    getBlock: vi.fn().mockResolvedValue({ hash: `0x${"b".repeat(64)}` }),
  };
  const wallet = {
    getBlock: vi.fn().mockResolvedValue({ hash: `0x${"c".repeat(64)}` }),
  };
  await expect(assertWalletFork(config, wallet, fork)).rejects.toThrow(
    WalletForkMismatchError,
  );
  expect(wallet.getBlock).toHaveBeenCalledWith(101);
  wallet.getBlock.mockResolvedValue({ hash: `0x${"b".repeat(64)}` });
  await expect(assertWalletFork(config, wallet, fork)).resolves.toBeUndefined();
  wallet.getBlock.mockResolvedValue(null);
  await expect(assertWalletFork(config, wallet, fork)).rejects.toThrow(
    WalletForkMismatchError,
  );
  await expect(assertWalletFork(config, undefined, fork)).rejects.toThrow(
    WalletForkMismatchError,
  );
});

it("does not require a local fork check for public deployments", async () => {
  const provider = { getBlock: vi.fn() };
  await expect(
    assertWalletFork({ local: false } as Config, provider, provider),
  ).resolves.toBeUndefined();
  expect(provider.getBlock).not.toHaveBeenCalled();
});

/** A JSON-RPC node on loopback: `reply` answers each request, or returns an `error` object. */
async function node(
  chainId: string,
  reply: (method: string) => { result?: unknown; error?: unknown },
) {
  const calls: string[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const query = JSON.parse(raw);
    calls.push(query.method);
    const answer =
      query.method === "eth_chainId"
        ? { result: chainId }
        : reply(query.method);
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ jsonrpc: "2.0", id: query.id, ...answer }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    calls,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
const pruned = { error: { code: 4444, message: "pruned history unavailable" } };
const filter = [
  { address: `0x${"1".repeat(40)}`, fromBlock: "0x1", toBlock: "0x2" },
];

it("reads history the RPC pruned from a full-history fallback, and nothing else", async () => {
  const primary = await node("0xaa36a7", (method) =>
    method === "eth_getLogs"
      ? pruned
      : method === "eth_sendRawTransaction"
        ? pruned
        : { result: "0x10" },
  );
  const wrongChain = await node("0x1", () => ({ result: [{ wrong: true }] }));
  const archive = await node("0xaa36a7", () => ({ result: [] }));
  const config = {
    chainId: 11155111,
    rpcUrl: primary.url,
    rpcFallbacks: [wrongChain.url, archive.url],
  } as Config;
  const provider = accountRpc(config);
  try {
    await expect(provider.send("eth_getLogs", filter)).resolves.toEqual([]);
    expect(wrongChain.calls).toEqual(["eth_chainId"]);
    expect(archive.calls).toEqual(["eth_chainId", "eth_getLogs"]);
    // Other reads and every write stay with the RPC.
    await expect(provider.send("eth_blockNumber", [])).resolves.toBe("0x10");
    await expect(
      provider.send("eth_sendRawTransaction", ["0x00"]),
    ).rejects.toThrow();
    expect(archive.calls).toEqual(["eth_chainId", "eth_getLogs"]);
    // Logs that old go straight to the fallback that answered; newer ones to the RPC.
    primary.calls.length = wrongChain.calls.length = archive.calls.length = 0;
    await provider.send("eth_getLogs", filter);
    expect([primary.calls, wrongChain.calls, archive.calls]).toEqual([
      [],
      [],
      ["eth_getLogs"],
    ]);
    await provider.send("eth_getLogs", [{ ...filter[0], fromBlock: "0x2" }]);
    expect(primary.calls).toEqual(["eth_getLogs"]);
  } finally {
    provider.destroy();
    await Promise.all([primary.close(), wrongChain.close(), archive.close()]);
  }
});

it("keeps the RPC's pruned-history error when no fallback has the history", async () => {
  const primary = await node("0xaa36a7", () => pruned);
  const alsoPruned = await node("0xaa36a7", () => pruned);
  const provider = accountRpc({
    chainId: 11155111,
    rpcUrl: primary.url,
    rpcFallbacks: [alsoPruned.url],
  } as Config);
  try {
    const failure = await provider.send("eth_getLogs", filter).catch((e) => e);
    expect(prunedHistory(failure)).toBe(true);
    expect(errorText(failure)).toMatch(
      /older history.*Settings → RPC connection/,
    );
  } finally {
    provider.destroy();
    await Promise.all([primary.close(), alsoPruned.close()]);
  }
});

it("waits for a fallback that limits requests", async () => {
  const primary = await node("0xaa36a7", () => pruned);
  let refusals = 1;
  const archive = await node("0xaa36a7", () =>
    refusals-- > 0
      ? { error: { code: -32005, message: "rate-limit exceeded" } }
      : { result: [] },
  );
  const provider = accountRpc({
    chainId: 11155111,
    rpcUrl: primary.url,
    rpcFallbacks: [archive.url],
  } as Config);
  try {
    await expect(provider.send("eth_getLogs", filter)).resolves.toEqual([]);
    expect(archive.calls.filter((c) => c === "eth_getLogs")).toHaveLength(2);
  } finally {
    provider.destroy();
    await Promise.all([primary.close(), archive.close()]);
  }
});

it("asks the RPC for its chain once, and reads nothing from another one", async () => {
  const good = await node("0xaa36a7", () => ({ result: "0x10" }));
  const other = await node("0x1", () => ({ result: "0x10" }));
  const config = { chainId: 11155111, rpcUrl: good.url } as Config;
  const provider = accountRpc(config);
  const wrong = accountRpc({ chainId: 11155111, rpcUrl: other.url } as Config);
  try {
    await Promise.all([1, 2, 3].map(() => provider.getBlockNumber()));
    await provider.getNetwork();
    expect(good.calls.filter((call) => call === "eth_chainId")).toHaveLength(1);
    await expect(wrong.getBlockNumber()).rejects.toThrow(
      "serves chain 1, not chain 11155111",
    );
    expect(new Set(other.calls)).toEqual(new Set(["eth_chainId"]));
  } finally {
    provider.destroy();
    wrong.destroy();
    await Promise.all([good.close(), other.close()]);
  }
});
