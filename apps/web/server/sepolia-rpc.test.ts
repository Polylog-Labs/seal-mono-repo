import { expect, it, vi } from "vitest";
import * as utils from "ethers";
import {
  default as handler,
  createRpcGateway,
  parseRpcPolicy,
  validRpcQuery as validate,
  type RpcPolicy,
} from "./sepolia-rpc";
import type { IncomingMessage, ServerResponse } from "node:http";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

it("starts both deployed API entrypoints as native Node ESM", async () => {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  await mkdir(resolve(root, ".local"), { recursive: true });
  const output = await mkdtemp(resolve(root, ".local/rpc-runtime-"));
  try {
    execFileSync(
      process.execPath,
      [
        resolve(root, "node_modules/typescript/bin/tsc"),
        "--ignoreConfig",
        "--module",
        "nodenext",
        "--moduleResolution",
        "nodenext",
        "--target",
        "es2022",
        "--resolveJsonModule",
        "--esModuleInterop",
        "--skipLibCheck",
        "--outDir",
        output,
        "api/sepolia-rpc.ts",
        "apps/web/api/sepolia-rpc.ts",
      ],
      { cwd: root },
    );
    for (const entry of ["api/sepolia-rpc.js", "apps/web/api/sepolia-rpc.js"]) {
      execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
        import assert from 'node:assert/strict';
        const { default: handler } = await import(${JSON.stringify(pathToFileURL(resolve(output, entry)).href)});
        let body;
        const response = { statusCode: 200, setHeader() {}, end(value) { body = JSON.parse(value); } };
        await handler({ method: 'GET' }, response);
        assert.equal(response.statusCode, 405);
        assert.equal(body.error.message, 'POST required');
      `,
        ],
        { cwd: root },
      );
    }
  } finally {
    await rm(output, { recursive: true, force: true });
  }
});

const query = (method: string, params: unknown[] = []) => ({
  jsonrpc: "2.0",
  id: 1,
  method,
  params,
});
const pins: RpcPolicy = {
  version: 1,
  chainId: 11155111,
  pool: "0x" + "22".repeat(20),
  poolCodeHash: utils.keccak256("0x6000"),
  deploymentBlock: 100,
  checkpoint: 101,
  checkpointHash: "0x" + "33".repeat(32),
  targets: ["0x" + "22".repeat(20)],
};
const validRpcQuery = (value: unknown) => validate(value, pins);
it("serves the selected deployment without server environment setup and still refuses writes", async () => {
  vi.stubEnv("SEAL_TESTNET_RPC_POLICY", "");
  vi.stubEnv("SEAL_TESTNET_RPC_URL", "");
  const fetcher = upstream();
  vi.stubGlobal("fetch", fetcher);
  const selected = {
    policy: JSON.stringify(pins),
    rpcUrl: "https://selected.invalid",
  };
  async function send(body: unknown, selection?: typeof selected) {
    let result = "";
    const response = {
      statusCode: 200,
      setHeader() {},
      end(value: string) {
        result = value;
      },
    };
    await handler(
      { method: "POST", headers: {}, body } as IncomingMessage & {
        body: unknown;
      },
      response as unknown as ServerResponse,
      selection,
    );
    return { status: response.statusCode, body: JSON.parse(result) };
  }
  try {
    expect((await send(query("eth_chainId"))).status).toBe(503);
    expect(await send(query("eth_chainId"), selected)).toEqual({
      status: 200,
      body: { jsonrpc: "2.0", id: 1, result: "0xaa36a7" },
    });
    expect(fetcher.mock.calls.every(([url]) => url === selected.rpcUrl)).toBe(
      true,
    );
    fetcher.mockClear();
    expect(
      (await send(query("eth_sendRawTransaction", ["0x1234"]), selected))
        .status,
    ).toBe(400);
    expect(fetcher).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});
it("rejects unselected and obsolete RPC policies", () => {
  for (const change of [
    { version: 2 },
    { chainId: 1 },
    { targets: [] },
    { checkpoint: 99 },
  ])
    expect(() =>
      parseRpcPolicy(JSON.stringify({ ...pins, ...change })),
    ).toThrow();
});
function upstream(overrides: Record<string, unknown> = {}) {
  return vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const q = JSON.parse(String(init?.body));
    const results: Record<string, unknown> = {
      eth_chainId: "0xaa36a7",
      eth_getBlockByNumber: { hash: pins.checkpointHash },
      eth_getCode: "0x6000",
      eth_blockNumber: "0xb40000",
      ...overrides,
    };
    const result = results[q.method];
    return Response.json({ jsonrpc: "2.0", id: q.id, result });
  });
}

it("permits bounded pool reads and receipt recovery, while excluding arbitrary targets, writes and state overrides", () => {
  expect(
    validRpcQuery(
      query("eth_call", [{ to: pins.pool, data: "0x12345678" }, "latest"]),
    ),
  ).toBe(true);
  expect(validRpcQuery(query("eth_getBlockByNumber", ["latest", true]))).toBe(
    true,
  );
  expect(
    validRpcQuery(
      query("eth_getLogs", [
        {
          address: pins.pool,
          fromBlock: utils.toQuantity(pins.checkpoint),
          toBlock: utils.toQuantity(pins.checkpoint + 9999),
        },
      ]),
    ),
  ).toBe(true);
  for (const invalid of [
    query("eth_sendRawTransaction", ["0x1234"]),
    query("personal_sign", ["secret"]),
    query("debug_traceCall", []),
    query("eth_call", [{ to: "0x" + "11".repeat(20), data: "0x" }, "latest"]),
    query("eth_call", [{ to: pins.pool }, "latest", {}]),
    query("eth_call", [{ to: pins.pool, gas: "0xffffffff" }, "latest"]),
    query("eth_getLogs", [
      { address: pins.pool, fromBlock: "0x0", toBlock: "latest" },
    ]),
    query("eth_getLogs", [
      {
        address: pins.pool,
        fromBlock: utils.toQuantity(pins.checkpoint),
        toBlock: utils.toQuantity(pins.checkpoint + 10000),
      },
    ]),
  ])
    expect(validRpcQuery(invalid)).toBe(false);
});

it("qualifies chain, checkpoint and pool code once for concurrent requests", async () => {
  const fetcher = upstream();
  const send = createRpcGateway(
    ["https://primary.invalid/private-key"],
    fetcher,
    pins,
  );
  const replies = await Promise.all([
    send(query("eth_blockNumber")),
    send(query("eth_blockNumber")),
  ]);
  expect(replies.map((reply) => reply.result)).toEqual([
    "0xb40000",
    "0xb40000",
  ]);
  expect(
    fetcher.mock.calls.filter(
      ([, init]) => JSON.parse(String(init?.body)).method === "eth_getCode",
    ),
  ).toHaveLength(1);
});

it.each([
  { eth_chainId: "0x1" },
  { eth_getBlockByNumber: { hash: "0x" + "ff".repeat(32) } },
  { eth_getCode: "0x6001" },
])(
  "refuses to forward account requests when deployment qualification fails: %j",
  async (change) => {
    const fetcher = upstream(change);
    const send = createRpcGateway(
      ["https://primary.invalid/private-key"],
      fetcher,
      pins,
    );
    const result = await send(query("eth_blockNumber"));
    expect(result.error).toBeDefined();
    expect(JSON.stringify(result)).not.toContain("private-key");
    expect(
      fetcher.mock.calls.some(
        ([, init]) =>
          JSON.parse(String(init?.body)).method === "eth_blockNumber",
      ),
    ).toBe(false);
  },
);

it("independently verifies the fallback and preserves contract revert bytes without leaking credentials", async () => {
  const healthy = upstream();
  const fetcher = vi.fn(
    async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes("primary"))
        throw new Error("secret provider URL");
      const q = JSON.parse(String(init?.body));
      if (q.method === "eth_call")
        return Response.json({
          jsonrpc: "2.0",
          id: q.id,
          error: {
            code: 3,
            message: "secret provider URL",
            data: "0x12345678",
          },
        });
      return healthy(url, init);
    },
  );
  const send = createRpcGateway(
    ["https://primary.invalid/key", "https://fallback.invalid"],
    fetcher,
    pins,
  );
  const reply = await send(
    query("eth_call", [{ to: pins.pool, data: "0x12345678" }, "latest"]),
  );
  expect(reply.error).toEqual({
    code: 3,
    message: "RPC request rejected",
    data: "0x12345678",
  });
  expect(JSON.stringify(reply)).not.toContain("secret");
  expect(healthy.mock.calls).toHaveLength(3);
});

it("rejects disallowed methods before contacting any provider", async () => {
  const fetcher = upstream();
  const send = createRpcGateway(["https://primary.invalid"], fetcher, pins);
  expect((await send(query("eth_sendTransaction", []))).error).toBeDefined();
  expect(fetcher).not.toHaveBeenCalled();
});

it.each([
  { code: 4444, message: "pruned history unavailable" },
  { code: 4444, message: "RPC request rejected" },
  { code: -32000, message: "pruned history unavailable" },
])(
  "retries unavailable history only through a verified fallback: %j",
  async (error) => {
    const healthy = upstream({ eth_getLogs: [] });
    const wrongChain = upstream({ eth_chainId: "0x1" });
    const fetcher = vi.fn(
      async (url: string | URL | Request, init?: RequestInit) => {
        const q = JSON.parse(String(init?.body));
        if (url === "https://wrong-chain.invalid") return wrongChain(url, init);
        if (url === "https://primary.invalid" && q.method === "eth_getLogs")
          return Response.json({ jsonrpc: "2.0", id: q.id, error });
        return healthy(url, init);
      },
    );
    const send = createRpcGateway(
      [
        "https://primary.invalid",
        "https://wrong-chain.invalid",
        "https://fallback.invalid",
      ],
      fetcher,
      pins,
    );
    const q = query("eth_getLogs", [
      { address: pins.pool, fromBlock: "0x64", toBlock: "0x65" },
    ]);
    expect(await send(q)).toEqual({ jsonrpc: "2.0", id: 1, result: [] });
    expect(await send(q)).toEqual({ jsonrpc: "2.0", id: 1, result: [] });
    expect(
      wrongChain.mock.calls.some(
        ([, init]) => JSON.parse(String(init?.body)).method === "eth_getLogs",
      ),
    ).toBe(false);
    const logCalls = fetcher.mock.calls.filter(
      ([, init]) => JSON.parse(String(init?.body)).method === "eth_getLogs",
    );
    expect(logCalls.map(([url]) => url)).toEqual([
      "https://primary.invalid",
      "https://fallback.invalid",
      "https://fallback.invalid",
    ]);
    expect(
      logCalls.every(
        ([, init]) =>
          JSON.stringify(JSON.parse(String(init?.body))) === JSON.stringify(q),
      ),
    ).toBe(true);
  },
);

it("reports unavailable history safely after all verified providers fail", async () => {
  const healthy = upstream();
  const fetcher = vi.fn(
    async (url: string | URL | Request, init?: RequestInit) => {
      const q = JSON.parse(String(init?.body));
      if (q.method === "eth_getLogs")
        return Response.json({
          jsonrpc: "2.0",
          id: q.id,
          error: {
            code: 4444,
            message: `pruned history unavailable at ${url}`,
          },
        });
      return healthy(url, init);
    },
  );
  const send = createRpcGateway(
    ["https://primary.invalid/secret", "https://fallback.invalid/secret"],
    fetcher,
    pins,
  );
  expect(
    await send(
      query("eth_getLogs", [
        { address: pins.pool, fromBlock: "0x64", toBlock: "0x65" },
      ]),
    ),
  ).toEqual({
    jsonrpc: "2.0",
    id: 1,
    error: {
      code: -32001,
      message: "Account network temporarily unavailable. Retry shortly.",
    },
  });
});

it("retries the exact log range when an upstream log reader is one block behind", async () => {
  const healthy = upstream({ eth_getLogs: [{ blockNumber: "0x65" }] });
  let attempts = 0;
  const fetcher = vi.fn(
    async (url: string | URL | Request, init?: RequestInit) => {
      const q = JSON.parse(String(init?.body));
      if (q.method === "eth_getLogs" && ++attempts < 3)
        return Response.json({
          jsonrpc: "2.0",
          id: q.id,
          error: {
            code: -32000,
            message:
              "block range extends beyond current head block: requested 101, head 100",
          },
        });
      return healthy(url, init);
    },
  );
  const send = createRpcGateway(["https://primary.invalid"], fetcher, pins);
  const q = query("eth_getLogs", [
    { address: pins.pool, fromBlock: "0x64", toBlock: "0x65" },
  ]);
  expect(await send(q)).toEqual({
    jsonrpc: "2.0",
    id: 1,
    result: [{ blockNumber: "0x65" }],
  });
  const logCalls = fetcher.mock.calls.filter(
    ([, init]) => JSON.parse(String(init?.body)).method === "eth_getLogs",
  );
  expect(logCalls).toHaveLength(3);
  expect(logCalls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
    q,
    q,
    q,
  ]);
});

it("qualifies a fallback after bounded head-lag retries without exposing upstream URLs", async () => {
  const healthy = upstream({ eth_getLogs: [] });
  const wrongChain = upstream({ eth_chainId: "0x1" });
  const fetcher = vi.fn(
    async (url: string | URL | Request, init?: RequestInit) => {
      const q = JSON.parse(String(init?.body));
      if (url === "https://wrong-chain.invalid") return wrongChain(url, init);
      if (
        url === "https://primary.invalid/secret" &&
        q.method === "eth_getLogs"
      )
        return Response.json({
          jsonrpc: "2.0",
          id: q.id,
          error: {
            code: -32000,
            message: `block range extends beyond current head block: requested 101, head 100 at ${url}`,
          },
        });
      return healthy(url, init);
    },
  );
  const send = createRpcGateway(
    [
      "https://primary.invalid/secret",
      "https://wrong-chain.invalid",
      "https://fallback.invalid",
    ],
    fetcher,
    pins,
  );
  const q = query("eth_getLogs", [
    { address: pins.pool, fromBlock: "0x64", toBlock: "0x65" },
  ]);
  expect(await send(q)).toEqual({ jsonrpc: "2.0", id: 1, result: [] });
  const logCalls = fetcher.mock.calls.filter(
    ([, init]) => JSON.parse(String(init?.body)).method === "eth_getLogs",
  );
  expect(logCalls.map(([url]) => url)).toEqual([
    "https://primary.invalid/secret",
    "https://primary.invalid/secret",
    "https://primary.invalid/secret",
    "https://fallback.invalid",
  ]);
  expect(logCalls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
    q,
    q,
    q,
    q,
  ]);
});

it("reports persistent head lag without silently lowering the requested block or caching success", async () => {
  const healthy = upstream({ eth_getLogs: [] });
  let lagging = true;
  const fetcher = vi.fn(
    async (url: string | URL | Request, init?: RequestInit) => {
      const q = JSON.parse(String(init?.body));
      if (q.method === "eth_getLogs" && lagging)
        return Response.json({
          jsonrpc: "2.0",
          id: q.id,
          error: {
            code: -32000,
            message: `block range extends beyond current head block: requested 101, head 100 at ${url}`,
          },
        });
      return healthy(url, init);
    },
  );
  const send = createRpcGateway(
    ["https://primary.invalid/secret"],
    fetcher,
    pins,
  );
  const q = query("eth_getLogs", [
    { address: pins.pool, fromBlock: "0x64", toBlock: "0x65" },
  ]);
  expect(await send(q)).toEqual({
    jsonrpc: "2.0",
    id: 1,
    error: {
      code: -32001,
      message: "Account network temporarily unavailable. Retry shortly.",
    },
  });
  lagging = false;
  expect(await send(q)).toEqual({ jsonrpc: "2.0", id: 1, result: [] });
  const logCalls = fetcher.mock.calls.filter(
    ([, init]) => JSON.parse(String(init?.body)).method === "eth_getLogs",
  );
  expect(logCalls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
    q,
    q,
    q,
    q,
  ]);
});

it("keeps the working fallback selected so every account read does not repeat a failed primary", async () => {
  const healthy = upstream();
  const fetcher = vi.fn(
    async (url: string | URL | Request, init?: RequestInit) => {
      if (url === "https://primary.invalid") throw new Error("offline");
      return healthy(url, init);
    },
  );
  const send = createRpcGateway(
    ["https://primary.invalid", "https://fallback.invalid"],
    fetcher,
    pins,
  );
  expect((await send(query("eth_blockNumber"))).result).toBe("0xb40000");
  expect((await send(query("eth_blockNumber"))).result).toBe("0xb40000");
  expect(
    fetcher.mock.calls.filter(([url]) => url === "https://primary.invalid"),
  ).toHaveLength(3);
  expect(healthy.mock.calls).toHaveLength(5);
});

it("does not forward calls to an address outside the pinned targets", async () => {
  const account = "0x" + "66".repeat(20);
  const fetcher = upstream({ eth_call: utils.zeroPadValue("0x00", 32) });
  const send = createRpcGateway(["https://primary.invalid"], fetcher, pins);
  const tx = { to: account, data: utils.id("controller()").slice(0, 10) };
  for (const q of [
    query("eth_call", [tx, "latest"]),
    query("eth_estimateGas", [tx]),
  ])
    expect((await send(q)).error).toBeDefined();
  expect(
    fetcher.mock.calls.some(
      ([, init]) => JSON.parse(String(init?.body)).params?.[0]?.to === account,
    ),
  ).toBe(false);
});
