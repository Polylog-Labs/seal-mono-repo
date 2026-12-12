import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import type { startLocalIntentService } from "../../dev/local-intent-service.ts";
import { assertLocalRpc } from "../../lib/local-funding.ts";

/** The two endpoints share one Anvil chain, including the executor's confirmed history. */
export async function rehearseRpcFailover(
  service: Awaited<ReturnType<typeof startLocalIntentService>>,
) {
  const backup = service.config.rpcUrl;
  assertLocalRpc(backup);
  let offline = false;
  let outages = 0;
  const primary = createServer((incoming, outgoing) => {
    if (offline) {
      outages++;
      outgoing.writeHead(503).end();
      return;
    }
    const upstream = request(
      backup,
      { method: "POST", headers: { "content-type": "application/json" } },
      (reply) => {
        outgoing.writeHead(reply.statusCode ?? 502, reply.headers);
        reply.on("error", () => outgoing.destroy());
        reply.pipe(outgoing);
      },
    );
    upstream.on("error", () => outgoing.destroy());
    outgoing.on("close", () => upstream.destroy());
    incoming.pipe(upstream);
  });
  primary.listen(0, "127.0.0.1");
  await once(primary, "listening");
  try {
    const address = primary.address();
    assert(address && typeof address === "object");
    await service.restart({ rpcUrl: `http://127.0.0.1:${address.port}` });
    const health = async () => {
      const response = await fetch(`${service.url}/relay/health`, {
        signal: AbortSignal.timeout(30_000),
      });
      assert.equal(response.status, 200);
      return response.json();
    };
    const before = await health();
    assert(before.ok && Number.isSafeInteger(before.executor.nonce));
    offline = true;
    const deadline = Date.now() + 60_000;
    let failed = await health();
    while (failed.ok && Date.now() < deadline) {
      await delay(1_000);
      failed = await health();
    }
    assert(outages > 0 && !failed.ok && failed.head.number === null);
    await service.restart({ rpcUrl: backup });
    const after = await health();
    assert(after.ok && after.head.number >= before.head.number);
    assert.equal(after.chainId, before.chainId);
    assert.equal(after.pool, before.pool);
    assert.equal(after.executor.address, before.executor.address);
    assert(
      Number.isSafeInteger(after.executor.nonce) &&
        after.executor.nonce >= before.executor.nonce,
    );
    console.log(
      "The primary RPC returned 503 and the relayer reported a missing head. Restarting on the second endpoint recovered the same pool and executor.",
    );
  } finally {
    const closed = once(primary, "close");
    primary.close();
    primary.closeAllConnections();
    await closed;
  }
}
