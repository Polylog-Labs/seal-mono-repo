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
import { forkGas, signedForkCall } from "../support/fork-gas.ts";
import adapterAbi from "../../../seal-pool/packages/sdk/src/abi/RfqAdapter.json" with { type: "json" };
import { assertLocalRpc } from "../../lib/local-funding.ts";
import type { startForkEnvironment } from "../../lib/position-fork.ts";

const adapter = new Interface(adapterAbi);

/** Both builders stay on loopback. The primary never includes. The backup misses
 * the first block and either includes a retry on Anvil or misses every block. */
export async function rehearseBuilderFallback(
  env: Awaited<ReturnType<typeof startForkEnvironment>>,
  directory: string,
  runBrowser: () => Promise<number>,
  mode: "fallback" | "restart" | "expiry",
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
        nonce: number;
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
  let restart: Promise<void> | undefined;
  let restarted = false;
  const miss = { error: { code: -32000, message: "missed block" } };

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
        nonce: tx.nonce,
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
      const isBackup = request.url === "/backup";
      (isBackup ? backup : primary).add(block);
      const accepted = { result: { bundleHash: keccak256(raw) } };
      if (block === first.block) {
        answer(isBackup ? miss : accepted);
        // Answer both requests before stopping the only signer. Its journal must
        // reproduce the signed bytes after restart, before we allow inclusion.
        if (
          mode === "restart" &&
          !restart &&
          primary.has(block) &&
          backup.has(block)
        ) {
          restart = service.restart().then(
            () => {
              restarted = true;
            },
            () => {
              invalid = true;
            },
          );
        }
        return;
      }
      assert.ok(block > first.block);
      if (isBackup) {
        if (mode === "expiry" || (mode === "restart" && !restarted)) {
          answer(miss);
          return;
        }
        assert.equal(included, undefined);
        assert.equal(await rpc.getTransactionReceipt(tx.hash), null);
        assert.equal(
          await rpc.send("eth_sendRawTransaction", [signed]),
          tx.hash,
        );
        included = block;
        latencyMs = Date.now() - first.ms;
      }
      answer(accepted);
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
    await restart;
    assert.equal(
      invalid,
      false,
      "Builder request, local submission or restart failed",
    );
    if (code) return code;
    assert.ok(first, "No signed RFQ reached a builder");
    assert.equal(restarted, mode === "restart");
    for (const builder of [primary, backup]) {
      assert.ok(builder.has(first.block) && builder.size > 1);
    }
    const receipt = await rpc.getTransactionReceipt(first.hash);
    let outcome;
    if (mode === "expiry") {
      assert.equal(included, undefined);
      assert.equal(receipt, null);
      // Admission without inclusion must leave exactly one self-transfer
      // consuming the reserved nonce and no adapter call.
      const head = await rpc.getBlock("latest");
      assert.ok(head && head.timestamp > first.deadline);
      const sent = [];
      for (let n = first.block; n <= head.number; n++) {
        const block = await rpc.getBlock(n, true);
        assert.ok(block);
        sent.push(
          ...block.prefetchedTransactions.filter((tx) => tx.from === executor),
        );
      }
      assert.equal(sent.length, 1);
      const [repair] = sent;
      assert.equal(repair.nonce, first.nonce);
      assert.equal(repair.to, executor);
      assert.equal(repair.value, 0n);
      assert.equal(repair.data, "0x");
      const mined = await rpc.getTransactionReceipt(repair.hash);
      assert.ok(mined && mined.status === 1 && mined.gasUsed === 21_000n);
      outcome = {
        repairBlock: mined.blockNumber,
        repairGas: Number(mined.gasUsed),
      };
    } else {
      assert.ok(
        included && included > first.block && latencyMs && latencyMs > 0,
      );
      assert.ok(primary.has(included) && backup.has(included));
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
      const signed = await signedForkCall(rpc, first.hash, executor, target);
      outcome = {
        included,
        latencyMs,
        blockTimestamp: block.timestamp,
        ...(await forkGas(rpc, block, signed, receipt)),
      };
    }
    assert.equal(await rpc.getTransactionCount(executor), first.nonce + 1);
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
      mode,
      restarted,
      nonce: first.nonce,
      ...outcome,
      primaryTargets: [...primary],
      backupTargets: [...backup],
      signedDeadline: first.deadline,
    };
    await writeFile(
      join(directory, "rfq-builder.json"),
      JSON.stringify(evidence, null, 2) + "\n",
    );
    console.log(
      receipt
        ? `RFQ included on Anvil at block ${included} after missing ${first.block}, ${first.bytes} signed bytes, ${receipt.gasUsed} gas.`
        : `RFQ expired on Anvil after missing ${first.block}. Nonce ${first.nonce} repaired.`,
    );
    return 0;
  } finally {
    await restart;
    server.close();
  }
}
