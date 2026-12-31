import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { createServer, type Server } from "node:http";
import { Wallet } from "ethers";
import * as utils from "ethers";
import {
  GuardedRpcProvider,
  validateRpcPolicy,
  type RpcSafetyPolicy,
} from "../src/rpc.js";
import { RpcResponseError } from "../src/rpcBatch.js";

const digest = (n: number) => utils.toBeHex(utils.toBeHex(n), 32);
const policy: RpcSafetyPolicy = {
  checkpoint: { number: 10, hash: digest(10) },
  maxHeadAgeSeconds: 60,
  maxHeadLagBlocks: 2,
  requestTimeoutMs: 500,
};
interface Endpoint {
  offline?: boolean;
  chain?: number;
  head?: number;
  age?: number;
  finalized?: number;
  divergent?: number;
  revert?: boolean;
  unavailable?: boolean;
  logError?: { code: number; message: string; data?: string };
  logFailures?: number;
  throttledLogs?: number;
  calls: { method: string; params: any[] }[];
}
const servers: Server[] = [];
it.each([false, true])(
  "bounds a full account refresh and shares concurrent checks with primary outage: %s",
  async (outage) => {
    let active = 0,
      peak = 0,
      chainChecks = 0,
      calls = 0;
    let failedCalls = 0;
    const request = async (url: string, method: string, params: unknown[]) => {
      active++;
      peak = Math.max(peak, active);
      try {
        await new Promise((resolve) => setTimeout(resolve, 2));
        if (method === "eth_chainId") {
          chainChecks++;
          return "0x1";
        }
        if (method === "eth_getBlockByNumber") {
          const number =
            params[0] === "latest"
              ? 20
              : params[0] === "finalized"
                ? 15
                : Number(params[0]);
          return {
            number: utils.toQuantity(number),
            hash: digest(number),
            timestamp: utils.toQuantity(Math.floor(Date.now() / 1000)),
          };
        }
        if (outage && url === "https://rpc.invalid") {
          failedCalls++;
          throw new Error("Network timed out");
        }
        calls++;
        return "0x42";
      } finally {
        active--;
      }
    };
    const rpc = new GuardedRpcProvider(
      ["https://rpc.invalid", "https://fallback.invalid"],
      1,
      policy,
      request,
    );
    try {
      await Promise.all(
        Array.from({ length: 100 }, (_, i) =>
          rpc.send("eth_call", [{ data: utils.toBeHex(i) }, "latest"]),
        ),
      );
      // Eight reads, plus the one chain check they share.
      expect(peak).toBeLessThanOrEqual(9);
      expect(calls).toBe(100);
      // One in qualification, then one shared by the 100 simultaneous reads.
      if (!outage) expect(chainChecks).toBe(2);
      expect(failedCalls).toBeLessThanOrEqual(8);
      const previousChecks = chainChecks;
      await rpc.send("eth_call", [{ data: "0x00" }, "latest"]);
      expect(chainChecks).toBe(previousChecks + 1);
      expect(calls).toBe(101);
    } finally {
      rpc.destroy();
    }
  },
);
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    servers
      .splice(0)
      .map(
        (server) =>
          new Promise<void>((resolve) => server.close(() => resolve())),
      ),
  );
});

it("rechecks the head on a chain ID read after 30 seconds with the age limit disabled", async () => {
  let clock = 100;
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  const state: Endpoint = { calls: [], age: 3600 };
  const rpc = new GuardedRpcProvider(await endpoints([state]), 1, {
    ...policy,
    maxHeadAgeSeconds: 0,
  });
  onTestFinished(() => rpc.destroy());
  const latest = () =>
    state.calls.filter((call) => call.params[0] === "latest");
  expect(await rpc.send("eth_chainId", [])).toBe("0x1");
  expect(latest()).toHaveLength(1);
  clock += 29_999;
  expect(await rpc.send("eth_chainId", [])).toBe("0x1");
  expect(latest()).toHaveLength(1);
  clock++;
  expect(await rpc.send("eth_chainId", [])).toBe("0x1");
  expect(latest()).toHaveLength(2);
});

it("expires warm qualification, shares concurrent refreshes and retries a recovered endpoint", async () => {
  let clock = 100;
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  const states: Endpoint[] = [{ calls: [] }, { calls: [] }];
  const rpc = new GuardedRpcProvider(await endpoints(states), 1, policy);
  await rpc.send("eth_call", [{}, "latest"]);
  states[0].age = 3600;
  states.forEach((state) => {
    state.calls = [];
  });
  clock += 60_001;
  await Promise.all(
    Array.from({ length: 8 }, () => rpc.send("eth_call", [{}, "latest"])),
  );
  expect(states[0].calls.some((call) => call.method === "eth_call")).toBe(
    false,
  );
  expect(
    states[1].calls.filter(
      (call) =>
        call.method === "eth_getBlockByNumber" && call.params[0] === "latest",
    ),
  ).toHaveLength(1);
  states[1].offline = true;
  states[0].age = 0;
  expect(await rpc.send("eth_call", [{}, "latest"])).toBe("0x42");
});

it("rejects warm stale block-number reads and rechecks accepted history on expiry", async () => {
  let clock = 100;
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  const states: Endpoint[] = [{ calls: [] }];
  const rpc = new GuardedRpcProvider(await endpoints(states), 1, policy);
  await rpc.send("eth_call", [{}, "latest"]);
  states[0].age = 120;
  clock += 60_001;
  await expect(rpc.send("eth_blockNumber", [])).rejects.toThrow(
    "No configured RPC",
  );
  states[0].age = 0;
  states[0].divergent = 15;
  await expect(rpc.send("eth_call", [{}, "latest"])).rejects.toThrow(
    "No configured RPC",
  );
});

it("caps cache lifetime at the checked head's remaining freshness", async () => {
  const epoch = 1_700_000_000_000;
  let clock = 100;
  vi.spyOn(Date, "now").mockImplementation(() => epoch + clock);
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  const states: Endpoint[] = [{ calls: [], age: 59 }];
  const rpc = new GuardedRpcProvider(await endpoints(states), 1, policy);
  await rpc.send("eth_call", [{}, "latest"]);
  states[0].age = 61;
  clock += 1_001;
  await expect(rpc.send("eth_call", [{}, "latest"])).rejects.toThrow(
    "No configured RPC",
  );
});

it("requalifies every signed broadcast even before cache expiry without changing its bytes", async () => {
  const states: Endpoint[] = [{ calls: [] }, { calls: [] }];
  const rpc = new GuardedRpcProvider(await endpoints(states), 1, policy);
  await rpc.send("eth_call", [{}, "latest"]);
  states[0].age = 3600;
  const signer = Wallet.createRandom();
  const signed = await signer.signTransaction({
    chainId: 1,
    nonce: 0,
    gasLimit: 21000,
    gasPrice: 1,
    to: signer.address,
  });
  expect(await rpc.send("eth_sendRawTransaction", [signed])).toBe(
    utils.keccak256(signed),
  );
  expect(
    states[0].calls.some((call) => call.method === "eth_sendRawTransaction"),
  ).toBe(false);
  expect(
    states[1].calls.find((call) => call.method === "eth_sendRawTransaction")
      ?.params,
  ).toEqual([signed]);
});
async function endpoints(states: Endpoint[]) {
  const server = createServer(async (request, response) => {
    const endpoint = states[Number(request.url!.slice(1))];
    let body = "";
    for await (const chunk of request) body += chunk;
    const parsed = JSON.parse(body);
    const queries: { method: string; params: any[]; id: number }[] =
      Array.isArray(parsed) ? parsed : [parsed];
    for (const { method, params } of queries)
      endpoint.calls.push({ method, params });
    if (endpoint.offline) {
      response.writeHead(503);
      response.end();
      return;
    }
    if (
      endpoint.throttledLogs &&
      queries.some((q) => q.method === "eth_getLogs")
    ) {
      endpoint.throttledLogs--;
      response.writeHead(429).end();
      return;
    }
    // A JSON-RPC batch gets an array of answers, as real nodes give.
    const replies = queries.map((query) => answer(endpoint, query));
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(Array.isArray(parsed) ? replies : replies[0]));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const port = (server.address() as { port: number }).port;
  return states.map((_, i) => `http://127.0.0.1:${port}/${i}`);
}

function answer(
  endpoint: Endpoint,
  { method, params, id }: { method: string; params: any[]; id: number },
) {
  let result: any;
  if (method === "eth_chainId") result = utils.toQuantity(endpoint.chain ?? 1);
  else if (method === "eth_getBlockByNumber") {
    const number =
      params[0] === "latest"
        ? (endpoint.head ?? 20)
        : params[0] === "finalized"
          ? (endpoint.finalized ?? 15)
          : Number(params[0]);
    result = {
      number: utils.toQuantity(number),
      hash: digest(number === endpoint.divergent ? 1000 + number : number),
      timestamp: utils.toQuantity(
        Math.floor(Date.now() / 1000) - (endpoint.age ?? 0),
      ),
    };
  } else if (method === "eth_sendRawTransaction")
    result = utils.keccak256(params[0]);
  else if (method === "eth_getLogs") result = [];
  else if (method === "eth_blockNumber")
    result = utils.toQuantity(endpoint.head ?? 20);
  else result = "0x42";
  return {
    jsonrpc: "2.0",
    id,
    ...(endpoint.logError &&
    method === "eth_getLogs" &&
    (endpoint.logFailures === undefined || endpoint.logFailures-- > 0)
      ? { error: endpoint.logError }
      : endpoint.unavailable && method === "eth_call"
        ? {
            error: {
              code: -32001,
              message:
                "Account network temporarily unavailable. Retry shortly.",
            },
          }
        : endpoint.revert && method === "eth_call"
          ? {
              error: {
                code: 3,
                message: "execution reverted",
                data: "0xdead",
              },
            }
          : { result }),
  };
}

it("fails over a read only after rejecting a wrong chain and inconsistent finalized history", async () => {
  const states: Endpoint[] = Array.from({ length: 4 }, () => ({ calls: [] }));
  const rpc = new GuardedRpcProvider(await endpoints(states), 1, policy);
  expect(await rpc.send("eth_call", [{}, "latest"])).toBe("0x42");
  states[0].offline = true;
  states[1].chain = 8453;
  states[2].divergent = 15;
  expect(await rpc.send("eth_call", [{}, "latest"])).toBe("0x42");
  expect(states[1].calls.some((call) => call.method === "eth_call")).toBe(
    false,
  );
  expect(states[2].calls.some((call) => call.method === "eth_call")).toBe(
    false,
  );
  expect(states[3].calls.some((call) => call.method === "eth_call")).toBe(true);
});

it("fails over a temporarily unavailable gateway and requalifies after inconsistent history", async () => {
  const states: Endpoint[] = [
    { calls: [], unavailable: true },
    { calls: [] },
    { calls: [], chain: 8453 },
  ];
  const rpc = new GuardedRpcProvider(await endpoints(states), 1, policy);
  expect(await rpc.send("eth_call", [{}, "latest"])).toBe("0x42");
  states[0].unavailable = false;
  rpc.retryWithNextEndpoint();
  expect(await rpc.send("eth_call", [{}, "latest"])).toBe("0x42");
  expect(states[2].calls.some((call) => call.method === "eth_call")).toBe(
    false,
  );
  expect(
    states[0].calls.filter((call) => call.method === "eth_call"),
  ).toHaveLength(2);
});

it("rejects stale or lagging fallback heads and accepts an unfinalized reorg", async () => {
  const states: Endpoint[] = [
    { calls: [] },
    { calls: [], age: 120 },
    { calls: [], head: 16 },
    { calls: [], divergent: 20 },
  ];
  const rpc = new GuardedRpcProvider(await endpoints(states), 1, policy);
  await rpc.send("eth_call", [{}, "latest"]);
  states[0].offline = true;
  expect(
    await rpc.send("eth_getBlockByNumber", ["latest", false]),
  ).toMatchObject({ hash: digest(1020) });
  expect(states[1].calls.some((call) => call.method === "eth_call")).toBe(
    false,
  );
  expect(states[2].calls.some((call) => call.method === "eth_call")).toBe(
    false,
  );
});

it("does not retry a contract revert on a more permissive endpoint", async () => {
  const states: Endpoint[] = [{ calls: [], revert: true }, { calls: [] }];
  const rpc = new GuardedRpcProvider(await endpoints(states), 1, policy);
  await expect(rpc.send("eth_call", [{}, "latest"])).rejects.toThrow(
    "execution reverted",
  );
  expect(states[1].calls).toEqual([]);
});

it.each([
  { code: 4444, message: "pruned history unavailable" },
  { code: 4444, message: "RPC request rejected" },
  { code: -32000, message: "pruned history unavailable" },
  {
    code: -32602,
    message:
      "Archive requests require a personal token. Get one at: https://example.org",
  },
])(
  "retries unavailable history through a qualified fallback: %j",
  async (logError) => {
    const states: Endpoint[] = [
      { calls: [], logError },
      { calls: [], chain: 8453 },
      { calls: [], divergent: 15 },
      { calls: [] },
    ];
    const rpc = new GuardedRpcProvider(await endpoints(states), 1, policy);
    const params = [{ fromBlock: "0xa", toBlock: "0x14" }];
    try {
      expect(await rpc.send("eth_getLogs", params)).toEqual([]);
      expect(await rpc.send("eth_getLogs", params)).toEqual([]);
      expect(
        states[0].calls.filter((call) => call.method === "eth_getLogs"),
      ).toHaveLength(1);
      for (const state of states.slice(1, 3))
        expect(state.calls.some((call) => call.method === "eth_getLogs")).toBe(
          false,
        );
      expect(
        states[3].calls
          .filter((call) => call.method === "eth_getLogs")
          .map((call) => call.params),
      ).toEqual([params, params]);
    } finally {
      rpc.destroy();
    }
  },
);

it("requalifies a throttled archive node after trying the other endpoints", async () => {
  const states: Endpoint[] = [
    { calls: [], throttledLogs: 1 },
    {
      calls: [],
      logError: { code: 4444, message: "pruned history unavailable" },
    },
  ];
  const rpc = new GuardedRpcProvider(await endpoints(states), 1, policy);
  onTestFinished(() => rpc.destroy());
  const params = [{ fromBlock: "0xa", toBlock: "0x14" }];
  expect(await rpc.send("eth_getLogs", params)).toEqual([]);
  expect(states[0].calls.filter((q) => q.params[0] === "latest")).toHaveLength(
    2,
  );
  expect(
    states.map((state) =>
      state.calls
        .filter((q) => q.method === "eth_getLogs")
        .map((q) => q.params),
    ),
  ).toEqual([[params, params], [params]]);
});

it("bounds retries for persistent log throttling", async () => {
  const state: Endpoint = {
    calls: [],
    logError: { code: -32005, message: "rate limit exceeded" },
  };
  const rpc = new GuardedRpcProvider(await endpoints([state]), 1, policy);
  onTestFinished(() => rpc.destroy());
  await expect(rpc.send("eth_getLogs", [{}])).rejects.toThrow(
    "No configured RPC",
  );
  expect(state.calls.filter((q) => q.method === "eth_getLogs")).toHaveLength(3);
});

it.each([
  "block range extends beyond current head block: requested 20, head 19",
  "block not found: 0x14",
])("recovers a pinned log read on the same RPC after %s", async (message) => {
  const states: Endpoint[] = [
    {
      calls: [],
      logFailures: 2,
      logError: { code: -32000, message },
    },
  ];
  const rpc = new GuardedRpcProvider(await endpoints(states), 1, policy);
  const params = [{ fromBlock: "0xa", toBlock: "0x14", topics: [digest(42)] }];
  try {
    expect(await rpc.send("eth_blockNumber", [])).toBe("0x14");
    expect(await rpc.send("eth_getLogs", params)).toEqual([]);
    expect(
      states[0].calls
        .filter((c) => c.method === "eth_getLogs")
        .map((c) => c.params),
    ).toEqual([params, params, params]);
  } finally {
    rpc.destroy();
  }
});

it("fails over persistent log-head lag only after qualifying the fallback", async () => {
  const states: Endpoint[] = [
    {
      calls: [],
      logError: {
        code: -32000,
        message:
          "block range extends beyond current head block: requested 20, head 19",
      },
    },
    { calls: [], chain: 8453 },
    { calls: [], divergent: 15 },
    { calls: [] },
  ];
  const rpc = new GuardedRpcProvider(await endpoints(states), 1, policy);
  const params = [{ fromBlock: "0xa", toBlock: "0x14" }];
  try {
    expect(await rpc.send("eth_getLogs", params)).toEqual([]);
    expect(
      states[0].calls.filter((c) => c.method === "eth_getLogs"),
    ).toHaveLength(3);
    for (const state of states.slice(1, 3))
      expect(state.calls.some((c) => c.method === "eth_getLogs")).toBe(false);
    expect(
      states[3].calls
        .filter((c) => c.method === "eth_getLogs")
        .map((c) => c.params),
    ).toEqual([params]);
  } finally {
    rpc.destroy();
  }
});

it.each([
  { code: -32602, message: "Invalid filter" },
  {
    code: -32602,
    message: "Archive requests require a personal token.",
    data: "0xdead",
  },
  { code: 3, message: "pruned history unavailable", data: "0xdead" },
  { code: -32000, message: "pruned history unavailable", data: "0xdead" },
])(
  "does not retry invalid requests or reverts as unavailable history: %j",
  async (logError) => {
    const states: Endpoint[] = [{ calls: [], logError }, { calls: [] }];
    const rpc = new GuardedRpcProvider(await endpoints(states), 1, policy);
    try {
      await expect(rpc.send("eth_getLogs", [{}])).rejects.toThrow(
        logError.message,
      );
      expect(states[1].calls).toEqual([]);
    } finally {
      rpc.destroy();
    }
  },
);

it("only retries the identical signed bytes on the expected chain", async () => {
  const states: Endpoint[] = [{ calls: [], offline: true }, { calls: [] }];
  const rpc = new GuardedRpcProvider(await endpoints(states), 1, policy);
  const signer = Wallet.createRandom();
  const tx = {
    chainId: 1,
    nonce: 0,
    gasLimit: 21000,
    gasPrice: 1,
    to: signer.address,
    value: 0,
  };
  const signed = await signer.signTransaction(tx);
  expect(await rpc.send("eth_sendRawTransaction", [signed])).toBe(
    utils.keccak256(signed),
  );
  expect(
    states[1].calls.find((call) => call.method === "eth_sendRawTransaction")
      ?.params,
  ).toEqual([signed]);
  await expect(
    rpc.send("eth_sendRawTransaction", [
      await signer.signTransaction({ ...tx, chainId: 8453 }),
    ]),
  ).rejects.toThrow("another chain");
});

it("never retries an unsigned transaction request after an ambiguous failure", async () => {
  const states: Endpoint[] = [{ calls: [], offline: true }, { calls: [] }];
  const rpc = new GuardedRpcProvider(await endpoints(states), 1, policy);
  await expect(rpc.send("eth_sendTransaction", [{}])).rejects.toThrow(
    "No configured RPC",
  );
  expect(states[1].calls).toEqual([]);
});

it("checks the chain alongside a read, first before a broadcast, and qualifies in two round trips", async () => {
  // Each round trip takes a tick; requests sent in the same round share it.
  let round = 0;
  const log: { method: string; params: unknown[]; round: number }[] = [];
  const request = async (_url: string, method: string, params: unknown[]) => {
    log.push({ method, params, round });
    await new Promise((resolve) => setTimeout(resolve, 5));
    round = Math.max(round, log[log.length - 1].round + 1);
    if (method === "eth_chainId") return "0x1";
    if (method === "eth_getBlockByNumber") {
      const number =
        params[0] === "latest"
          ? 20
          : params[0] === "finalized"
            ? 15
            : Number(params[0]);
      return {
        number: utils.toQuantity(number),
        hash: digest(number),
        timestamp: utils.toQuantity(Math.floor(Date.now() / 1000)),
      };
    }
    if (method === "eth_sendRawTransaction") return digest(1);
    return "0x42";
  };
  const rpc = new GuardedRpcProvider(
    ["https://rpc.invalid"],
    1,
    policy,
    request,
  );
  try {
    expect(await rpc.send("eth_call", [{}, "latest"])).toBe("0x42");
    const blocks = log.filter(
      (entry) => entry.method === "eth_getBlockByNumber",
    );
    // Checkpoint, latest and finalized together, then the finalized block by number.
    expect(blocks.map((entry) => entry.params[0])).toEqual([
      utils.toQuantity(10),
      "latest",
      "finalized",
      utils.toQuantity(15),
    ]);
    expect(new Set(blocks.slice(0, 3).map((entry) => entry.round)).size).toBe(
      1,
    );
    const call = log.find((entry) => entry.method === "eth_call")!;
    const chain = log.filter((entry) => entry.method === "eth_chainId").at(-1)!;
    expect(chain.round).toBe(call.round);

    // A wrong chain still fails the read, even though its answer arrived.
    log.length = 0;
    const wrong = new GuardedRpcProvider(
      ["https://rpc.invalid"],
      1,
      policy,
      async (url, method, params) =>
        method === "eth_chainId" ? "0x2" : request(url, method, params),
    );
    await expect(wrong.send("eth_call", [{}, "latest"])).rejects.toThrow(
      /No configured RPC passed/,
    );
    wrong.destroy();

    // A broadcast is sent only after its chain check has answered.
    log.length = 0;
    const signer = Wallet.createRandom();
    const raw = await signer.signTransaction({
      chainId: 1,
      to: signer.address,
      gasLimit: 21_000,
      maxFeePerGas: 1,
      maxPriorityFeePerGas: 1,
      nonce: 0,
    });
    await rpc.send("eth_sendRawTransaction", [raw]);
    const first = log.find((entry) => entry.method === "eth_chainId")!;
    const sent = log.find(
      (entry) => entry.method === "eth_sendRawTransaction",
    )!;
    expect(sent.round).toBeGreaterThan(first.round);
  } finally {
    rpc.destroy();
  }
});

it("rejects duplicate endpoints and endpoints with a fragment", () => {
  const url = "https://rpc.invalid";
  expect(() => new GuardedRpcProvider([url, url], 1, policy)).toThrow(
    "Invalid RPC endpoint set",
  );
  expect(() => new GuardedRpcProvider([url + "#block"], 1, policy)).toThrow(
    "Invalid RPC endpoint",
  );
});

it("checks the checkpoint and policy bounds before making a request", () => {
  const checkpoint = { number: 0, hash: digest(0) };
  const minimum = {
    checkpoint,
    maxHeadAgeSeconds: 0,
    maxHeadLagBlocks: 0,
    requestTimeoutMs: 1,
  };
  expect(() => validateRpcPolicy(minimum)).not.toThrow();
  const invalid = [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1];
  for (const change of [
    ...invalid.flatMap((n) => [
      { checkpoint: { ...checkpoint, number: n } },
      { maxHeadAgeSeconds: n },
      { maxHeadLagBlocks: n },
      { requestTimeoutMs: n },
    ]),
    { requestTimeoutMs: 0 },
    { checkpoint: { ...checkpoint, hash: "0x01" } },
  ])
    expect(() => validateRpcPolicy({ ...minimum, ...change })).toThrow(
      "Invalid RPC continuity policy",
    );
});

// Keep finality tests independent of the timing of the HTTP fixtures.
type BlockReply = { number: string; hash: string; timestamp: string };
function finalityRpc(
  edit: (
    tag: unknown,
    reply: BlockReply,
  ) => BlockReply | Promise<BlockReply> = (_, reply) => reply,
) {
  const state: Endpoint = { head: 20, finalized: 15, calls: [] };
  const rpc = new GuardedRpcProvider(
    ["https://rpc.invalid"],
    1,
    policy,
    async (_, method, params) => {
      state.calls.push({ method, params });
      const reply = answer(state, { method, params, id: 1 });
      if (!("result" in reply)) throw new Error("Unexpected fixture request");
      return method === "eth_getBlockByNumber"
        ? edit(params[0], reply.result)
        : reply.result;
    },
  );
  onTestFinished(() => rpc.destroy());
  const finalize = () => rpc.send("eth_getBlockByNumber", ["finalized", false]);
  return { rpc, state, finalize };
}

it("retains the highest accepted finalized checkpoint through older replies", async () => {
  const { rpc, state, finalize } = finalityRpc();
  expect(await finalize()).toMatchObject({ hash: digest(15) });
  state.finalized = 17;
  expect(await finalize()).toMatchObject({ hash: digest(17) });
  state.finalized = 16;
  await finalize();
  state.calls.length = 0;
  rpc.retryWithNextEndpoint();
  expect(await rpc.send("eth_blockNumber", [])).toBe("0x14");
  expect(state.calls).toContainEqual({
    method: "eth_getBlockByNumber",
    params: ["0x11", false],
  });
});

it("refuses a finalized height beyond the latest block and a lagging height on a warm endpoint", async () => {
  const { rpc, state, finalize } = finalityRpc();
  await finalize();
  state.head = 17;
  await expect(rpc.send("eth_blockNumber", [])).rejects.toMatchObject({
    cause: { message: "RPC returned an invalid or lagging head" },
  });
  state.head = 20;
  state.finalized = 21;
  await expect(finalize()).rejects.toMatchObject({
    cause: { message: "Finalized head exceeds chain head" },
  });
});

it("checks the numbered block again before accepting a new finalized head", async () => {
  const { state, finalize } = finalityRpc((tag, reply) =>
    tag === "0x10" ? { ...reply, hash: digest(999) } : reply,
  );
  await finalize();
  state.finalized = 16;
  await expect(finalize()).rejects.toMatchObject({
    cause: { message: "Noncanonical finalized head" },
  });
});

it("distinguishes an unsupported finalized tag from a failed connection", async () => {
  const { rpc } = finalityRpc((tag, reply) => {
    if (tag === "finalized")
      throw new RpcResponseError({ code: -32602, message: "Unsupported tag" });
    return reply;
  });
  expect(await rpc.send("eth_blockNumber", [])).toBe("0x14");
  const { rpc: unavailable } = finalityRpc((tag, reply) => {
    if (tag === "finalized") throw new Error("Connection interrupted");
    return reply;
  });
  await expect(unavailable.send("eth_blockNumber", [])).rejects.toMatchObject({
    cause: { message: "Connection interrupted" },
  });
});

it("discards a header with an incomplete block hash", async () => {
  const { rpc } = finalityRpc((tag, reply) =>
    tag === "latest" ? { ...reply, hash: "0x1" } : reply,
  );
  await expect(rpc.send("eth_blockNumber", [])).rejects.toMatchObject({
    cause: { message: "RPC returned an invalid block" },
  });
});

it.each([
  ["0xa", "RPC disagrees with the accepted chain checkpoint"],
  ["0xf", "Noncanonical finalized head"],
])(
  "checks the number on the header requested at %s",
  async (number, message) => {
    const { rpc } = finalityRpc((tag, reply) =>
      tag === number ? { ...reply, number: "0xb" } : reply,
    );
    await expect(rpc.send("eth_blockNumber", [])).rejects.toMatchObject({
      cause: { message },
    });
  },
);

it("compares finalized hashes by their bytes", async () => {
  const { finalize } = finalityRpc((tag, reply) =>
    tag === "finalized"
      ? { ...reply, hash: "0x" + reply.hash.slice(2).toUpperCase() }
      : reply,
  );
  expect((await finalize()).hash.toLowerCase()).toBe(digest(15));
});

it("refuses two different finalized hashes at the same height", async () => {
  const { state, finalize } = finalityRpc();
  await finalize();
  state.divergent = state.finalized;
  await expect(finalize()).rejects.toMatchObject({
    cause: { message: "Conflicting finalized history" },
  });
});

function signal() {
  let resume!: () => void;
  const wait = new Promise<void>((resolve) => {
    resume = resolve;
  });
  return { resume, wait };
}

it.each([false, true])(
  "rechecks a checkpoint accepted during a slower numbered read (conflict %s)",
  async (conflict) => {
    const paused = signal();
    const ready = signal();
    const { rpc, state, finalize } = finalityRpc(async (tag, reply) => {
      if (tag === "0x11") {
        paused.resume();
        await ready.wait;
      }
      return reply;
    });
    await finalize();
    state.finalized = 17;
    const slow = finalize();
    await paused.wait;
    try {
      state.finalized = 16;
      expect(await finalize()).toMatchObject({ hash: digest(16) });
      state.calls.length = 0;
      if (conflict) state.divergent = 16;
    } finally {
      ready.resume();
    }
    if (conflict) {
      await expect(slow).rejects.toMatchObject({
        cause: { message: "RPC disagrees with the accepted chain checkpoint" },
      });
    } else {
      expect(await slow).toMatchObject({ hash: digest(17) });
    }
    expect(state.calls).toContainEqual({
      method: "eth_getBlockByNumber",
      params: ["0x10", false],
    });
    state.divergent = undefined;
    state.calls.length = 0;
    rpc.retryWithNextEndpoint();
    await rpc.send("eth_blockNumber", []);
    expect(
      state.calls.find((call) => call.method === "eth_getBlockByNumber"),
    ).toEqual({
      method: "eth_getBlockByNumber",
      params: [conflict ? "0x10" : "0x11", false],
    });
  },
);

it("keeps a newer checkpoint when an older finalized lookup finishes last", async () => {
  const paused = signal();
  const release = signal();
  const { rpc, state, finalize } = finalityRpc(async (tag, reply) => {
    if (tag === "0x10") {
      paused.resume();
      await release.wait;
    }
    return reply;
  });
  await finalize();
  state.finalized = 16;
  const older = finalize();
  try {
    await paused.wait;
    state.finalized = 17;
    expect(await finalize()).toMatchObject({ hash: digest(17) });
  } finally {
    release.resume();
  }
  await older;
  state.calls.length = 0;
  rpc.retryWithNextEndpoint();
  await rpc.send("eth_blockNumber", []);
  expect(
    state.calls.find((call) => call.method === "eth_getBlockByNumber"),
  ).toEqual({ method: "eth_getBlockByNumber", params: ["0x11", false] });
});

it("keeps the accepted checkpoint separate from the caller's block object", async () => {
  const { rpc, state, finalize } = finalityRpc();
  await finalize();
  state.finalized = 16;
  const returned = await finalize();
  returned.number = "0x12";
  returned.hash = digest(999);
  state.calls.length = 0;
  rpc.retryWithNextEndpoint();
  expect(await rpc.send("eth_blockNumber", [])).toBe("0x14");
  expect(state.calls).toContainEqual({
    method: "eth_getBlockByNumber",
    params: ["0x10", false],
  });
});

it("falls back if history advances twice while a provider catches up", async () => {
  const a: Endpoint = { calls: [], finalized: 15 };
  const b: Endpoint = { calls: [], finalized: 16 };
  const primary = "https://first.invalid";
  const paused = signal();
  const release = signal();
  const checking = signal();
  const resume = signal();
  const rpc = new GuardedRpcProvider(
    [primary, "https://second.invalid"],
    1,
    policy,
    async (url, method, params) => {
      const endpoint = url === primary ? a : b;
      endpoint.calls.push({ method, params });
      const reply = answer(endpoint, { method, params, id: 1 });
      if (!("result" in reply)) throw new Error("Unexpected fixture request");
      if (endpoint === a && method === "eth_getBlockByNumber") {
        if (params[0] === "0x12") {
          paused.resume();
          await release.wait;
        } else if (params[0] === "0x10") {
          checking.resume();
          await resume.wait;
        }
      }
      return reply.result;
    },
  );
  onTestFinished(() => rpc.destroy());
  const finalize = () => rpc.send("eth_getBlockByNumber", ["finalized", false]);
  await finalize();
  a.finalized = 18;
  const slow = finalize();
  try {
    await paused.wait;
    rpc.retryWithNextEndpoint();
    expect(await finalize()).toMatchObject({ hash: digest(16) });
    release.resume();
    // The new check of block 16 is itself still in flight when 17 arrives.
    await Promise.race([checking.wait, slow]);
    b.finalized = 17;
    expect(await finalize()).toMatchObject({ hash: digest(17) });
    a.divergent = 17;
  } finally {
    release.resume();
    resume.resume();
  }
  expect(await slow).toMatchObject({ hash: digest(17) });
  expect(a.calls).toContainEqual({
    method: "eth_getBlockByNumber",
    params: ["0x11", false],
  });
  a.calls.length = 0;
  expect(await rpc.send("eth_blockNumber", [])).toBe("0x14");
  expect(a.calls).toEqual([]);
});
