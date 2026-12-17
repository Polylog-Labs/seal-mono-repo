import { afterEach, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { boundedRpcTransport } from "../src/rpcBatch.js";
const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});
async function endpoint(reply: (requests: any[]) => unknown, bodies: any[]) {
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    bodies.push(body);
    const items = Array.isArray(body) ? body : [body];
    res.setHeader("Content-Type", "application/json");
    const result = reply(items);
    res.end(
      JSON.stringify(
        Array.isArray(body)
          ? result
          : Array.isArray(result)
            ? result[0]
            : result,
      ),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}
it("a short read deadline leaves history queries and submissions their full timeout", async () => {
  const seen: string[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const { id, method } = JSON.parse(raw);
    seen.push(method);
    setTimeout(
      () => res.end(JSON.stringify({ id, jsonrpc: "2.0", result: method })),
      250,
    );
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const rpc = boundedRpcTransport(2000, 100);
  await expect(rpc(url, "eth_call", [])).rejects.toThrow(/timed? out|timeout/i);
  await expect(rpc(url, "eth_getLogs", [{}])).resolves.toBe("eth_getLogs");
  await expect(rpc(url, "eth_sendRawTransaction", ["signed"])).resolves.toBe(
    "eth_sendRawTransaction",
  );
  expect(seen).toEqual(["eth_call", "eth_getLogs", "eth_sendRawTransaction"]);
  expect(() => boundedRpcTransport(1000, -1)).toThrow(/read timeout/);
});

it("bounds a batch even when a node sends headers but stalls the body", async () => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.write("[");
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const rpc = boundedRpcTransport(200);
  const results = await Promise.allSettled([
    rpc(url, "eth_getLogs", [{}]),
    rpc(url, "eth_chainId", []),
  ]);
  expect(results.map((result) => result.status)).toEqual([
    "rejected",
    "rejected",
  ]);
});

it("hands throttled reads back to the provider without repeating them", async () => {
  let hits = 0;
  const server = createServer((_req, res) => {
    ++hits;
    res.writeHead(429, { "Retry-After": "1" }).end();
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  await expect(
    boundedRpcTransport(1500)(url, "eth_blockNumber", []),
  ).rejects.toThrow();
  expect(hits).toBe(1);
});

it("batches at most eight reads and matches reversed replies by ID", async () => {
  const bodies: any[] = [];
  const url = await endpoint(
    (items) =>
      items.reverse().map((item) => ({
        jsonrpc: "2.0",
        id: item.id,
        result: item.params[0],
      })),
    bodies,
  );
  const rpc = boundedRpcTransport(1000);
  expect(
    await Promise.all(
      Array.from({ length: 19 }, (_, i) => rpc(url, "eth_call", [i])),
    ),
  ).toEqual(Array.from({ length: 19 }, (_, i) => i));
  expect(bodies.map((body) => body.length)).toEqual([8, 8, 3]);
});
it("keeps broadcasts separate and preserves each read's revert", async () => {
  const bodies: any[] = [];
  const url = await endpoint(
    (items) =>
      items.map((item) => ({
        jsonrpc: "2.0",
        id: item.id,
        ...(item.params[0] === "bad"
          ? {
              error: { code: 3, message: "execution reverted", data: "0xdead" },
            }
          : { result: item.params[0] }),
      })),
    bodies,
  );
  const rpc = boundedRpcTransport(1000);
  const results = await Promise.allSettled([
    rpc(url, "eth_call", ["good"]),
    rpc(url, "eth_call", ["bad"]),
    rpc(url, "eth_sendRawTransaction", ["signed"]),
  ]);
  expect(results[0]).toEqual({ status: "fulfilled", value: "good" });
  expect(results[1].status).toBe("rejected");
  if (results[1].status === "rejected")
    expect(results[1].reason).toMatchObject({ code: 3, data: "0xdead" });
  expect(bodies.find((body) => !Array.isArray(body))).toMatchObject({
    method: "eth_sendRawTransaction",
  });
});
it.each(["duplicate", "missing", "foreign"])(
  "rejects every result from a malformed %s reply",
  async (kind) => {
    const bodies: any[] = [];
    const url = await endpoint((items) => {
      const replies = items.map((item) => ({
        jsonrpc: "2.0",
        id: item.id,
        result: "0x01",
      }));
      if (kind === "duplicate") replies[1].id = replies[0].id;
      if (kind === "missing") replies.pop();
      if (kind === "foreign") replies[1].id += 100;
      return replies;
    }, bodies);
    const rpc = boundedRpcTransport(1000);
    const results = await Promise.allSettled([
      rpc(url, "eth_call", [1]),
      rpc(url, "eth_call", [2]),
    ]);
    expect(results.every((result) => result.status === "rejected")).toBe(true);
  },
);
