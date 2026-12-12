import assert from "node:assert/strict";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import {
  Interface,
  Transaction,
  dataLength,
  getAddress,
  keccak256,
  verifyMessage,
} from "ethers";
import adapterAbi from "../../../seal-pool/packages/sdk/src/abi/RfqAdapter.json" with { type: "json" };
import { assertLocalRpc } from "../../lib/local-funding.ts";
import type { startForkEnvironment } from "../../lib/position-fork.ts";

const adapter = new Interface(adapterAbi);

/** The first builder acknowledges without including. The second misses the first
 * block, then includes the same trade on Anvil. Neither forwards data upstream. */
export async function rehearseBuilderFallback(
  env: Awaited<ReturnType<typeof startForkEnvironment>>,
  directory: string,
  runBrowser: () => Promise<number>,
) {
  const { config, rpc, service, stack } = env;
  assertLocalRpc(config.rpcUrl);
  assert.equal(BigInt(await rpc.send("eth_chainId", [])), 31337n);
  assert.match(await rpc.send("web3_clientVersion", []), /anvil/i);
  const executor = getAddress(service.runtime.executor);
  const target = getAddress(stack.rfqAdapter);
  const primary = new Set<number>();
  const backup = new Set<number>();
  let first:
    | {
        hash: string;
        block: number;
        ms: number;
        bytes: number;
        calldata: number;
        deadline: number;
      }
    | undefined;
  let included: number | undefined;
  let latencyMs: number | undefined;
  let invalid = false;

  const server = createServer(async (request, reply) => {
    try {
      assert.equal(request.method, "POST");
      assert.ok(request.url === "/primary" || request.url === "/backup");
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const raw = Buffer.concat(chunks);
      const auth = request.headers["x-flashbots-signature"];
      assert.equal(typeof auth, "string");
      const [address, signature] = String(auth).split(":");
      assert.equal(
        verifyMessage(keccak256(raw), signature),
        getAddress(address),
      );
      const { id, method, params } = JSON.parse(raw.toString("utf8"));
      assert.equal(method, "eth_sendBundle");
      assert.equal(params.length, 1);
      const [{ txs, blockNumber, maxTimestamp }] = params;
      assert.equal(txs.length, 1);
      const [signed] = txs;
      const tx = Transaction.from(signed);
      assert.equal(tx.chainId, 31337n);
      assert.equal(tx.from, executor);
      assert.equal(tx.to, target);
      assert.ok(tx.hash && dataLength(signed) > 131_072);
      const { terms } = adapter.decodeFunctionData("settle", tx.data);
      assert.equal(Number(terms.deadline), maxTimestamp);
      const block = Number(BigInt(blockNumber));
      assert.ok(Number.isSafeInteger(block));
      first ??= {
        hash: tx.hash,
        block,
        ms: Date.now(),
        bytes: dataLength(signed),
        calldata: dataLength(tx.data),
        deadline: maxTimestamp,
      };
      assert.equal(tx.hash, first.hash);
      const answer = (result: object) =>
        reply
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ jsonrpc: "2.0", id, ...result }));
      if (request.url === "/primary") primary.add(block);
      else {
        backup.add(block);
        if (block === first.block) {
          answer({ error: { code: -32000, message: "missed block" } });
          return;
        }
        assert.ok(block > first.block);
        assert.equal(included, undefined);
        assert.equal(await rpc.getTransactionReceipt(tx.hash), null);
        assert.equal(
          await rpc.send("eth_sendRawTransaction", [signed]),
          tx.hash,
        );
        included = block;
        latencyMs = Date.now() - first.ms;
      }
      answer({ result: { bundleHash: keccak256(raw) } });
    } catch {
      invalid = true;
      reply.writeHead(400).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const builders = ["primary", "backup"].map(
      (path) => `http://127.0.0.1:${address.port}/${path}`,
    );
    await writeFile(
      join(directory, "service/config.json"),
      JSON.stringify({
        ...service.runtime,
        submitter: { builders, bundleBlocks: 1 },
      }) + "\n",
      { mode: 0o600 },
    );
    await service.restart();
    const code = await runBrowser();
    assert.equal(
      invalid,
      false,
      "Malformed builder request or failed local submission",
    );
    if (code) return code;
    assert.ok(
      first && included && included > first.block && latencyMs && latencyMs > 0,
      "Expected a retry on a later block",
    );
    for (const builder of [primary, backup]) {
      assert.ok(builder.has(first.block) && builder.has(included));
    }
    const receipt = await rpc.getTransactionReceipt(first.hash);
    assert.ok(
      receipt && receipt.status === 1 && receipt.blockNumber === included,
    );
    const block = await receipt.getBlock();
    assert.ok(block.timestamp <= first.deadline);
    assert.equal(
      receipt.logs.filter(
        (log) =>
          log.address === target &&
          adapter.parseLog(log)?.name === "RfqSettled",
      ).length,
      1,
    );
    const evidence = {
      network: "Anvil",
      chainId: 31337,
      forkBlock: stack.forkBlock,
      forkHash: stack.forkHash,
      adapter: target,
      executor,
      hash: first.hash,
      calldataBytes: first.calldata,
      signedBytes: first.bytes,
      firstTarget: first.block,
      included,
      latencyMs,
      primaryTargets: [...primary],
      backupTargets: [...backup],
      signedDeadline: first.deadline,
      blockTimestamp: block.timestamp,
      gas: Number(receipt.gasUsed),
    };
    await writeFile(
      join(directory, "rfq-builder.json"),
      JSON.stringify(evidence, null, 2) + "\n",
    );
    console.log(
      `RFQ included on Anvil at block ${included} after missing ${first.block}, ${first.bytes} signed bytes, ${receipt.gasUsed} gas.`,
    );
    return 0;
  } finally {
    server.close();
  }
}
