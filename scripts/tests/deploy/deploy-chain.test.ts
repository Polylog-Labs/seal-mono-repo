import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { FetchRequest, JsonRpcProvider, isError } from "ethers";
import {
  assertPreflightBlock,
  chainRuleProblems,
  isTransient,
  readAtOrAfter,
  readChainRules,
  retry,
} from "../../lib/deploy-chain.ts";

const block = { number: 123, hash: "0x" + "ab".repeat(32) };

test("a preflight is current through the last permitted block", async () => {
  const rpc = {
    async getBlockNumber() {
      return block.number + 12;
    },
    async getBlock(height: number) {
      assert.equal(height, block.number);
      return block;
    },
  };
  await assertPreflightBlock(rpc, block, 12);
  await assert.rejects(assertPreflightBlock(rpc, block, 11), /12 blocks old/);
  await assert.rejects(
    assertPreflightBlock({ ...rpc, getBlock: async () => null }, block, 12),
    /missing or has a different canonical hash/,
  );
  await assert.rejects(
    assertPreflightBlock(
      { ...rpc, getBlockNumber: async () => 122 },
      block,
      12,
    ),
    /behind preflight block/,
  );
});

test("a lagging replica catches up before code is read at the receipt height", async () => {
  const heads = [122, 123, 125];
  const rpc = new JsonRpcProvider();
  rpc.getBlockNumber = async () => heads.shift()!;
  const heights: number[] = [];
  const code = await readAtOrAfter(
    rpc,
    block.number,
    async (height) => {
      heights.push(height);
      return heights.length === 1 ? "0x" : "0x1234";
    },
    (value) => value !== "0x",
    "Pool",
    { delayMs: 0, attempts: 3 },
  );
  assert.equal(code, "0x1234");
  assert.deepEqual(heights, [123, 123]);
});

test("the rehearsal is allowed exactly 48 hours before a fork and held one second later", async () => {
  const now = 1_800_000_000;
  const activationTime = now + 48 * 3600;
  const current = { forkId: "0x12345678", activationTime: now - 86400 };
  const expected = { hardfork: "osaka", forkId: current.forkId };
  const rpc = new JsonRpcProvider();
  rpc.send = async (method, params) => {
    if (method === "eth_config") {
      assert.deepEqual(params, []);
      return { current, next: { activationTime, forkId: "0x23456789" } };
    }
    assert.equal(method, "eth_getBlockByNumber");
    assert.deepEqual(params, ["latest", false]);
    return {
      number: "0x7b",
      hash: block.hash,
      gasLimit: "0x3938700",
      baseFeePerGas: "0x3b9aca00",
    };
  };
  const rules = await readChainRules(rpc);
  assert.deepEqual(rules.block, {
    ...block,
    gasLimit: 60_000_000n,
    baseFee: 1_000_000_000n,
  });
  assert.equal(rules.activationTime, current.activationTime);
  assert.deepEqual(chainRuleProblems(rules, expected, 48, now), []);
  const problems = chainRuleProblems(rules, expected, 48, now + 1);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /within 48 hours/);
  const changed = { ...rules, forkId: rules.next!.forkId, next: undefined };
  assert.match(chainRuleProblems(changed, expected)[0], /changed rules/);
});

test("header changes remain visible when the endpoint lacks eth_config", async () => {
  const rpc = new JsonRpcProvider();
  let fields: Record<string, string | null> = { slotNumber: "0x1" };
  rpc.send = async (method) => {
    if (method === "eth_config") throw new Error("Method unavailable");
    assert.equal(method, "eth_getBlockByNumber");
    return { ...block, gasLimit: "0x3938700", ...fields };
  };
  const expected = { hardfork: "osaka", forkId: "0x12345678" };
  const rules = await readChainRules(rpc);
  assert.equal(rules.next, undefined);
  assert.equal(rules.amsterdamHeader, true);
  const problems = chainRuleProblems(rules, expected);
  assert.equal(problems.length, 2);
  assert.match(problems[0], /does not answer eth_config/);
  assert.match(problems[1], /Amsterdam/);
  // A client may return the new fields as null before the fork.
  fields = { blockAccessListHash: null, slotNumber: null };
  const before = await readChainRules(rpc);
  assert.equal(before.amsterdamHeader, false);
  assert.deepEqual(chainRuleProblems(before, expected), problems.slice(0, 1));
});

test("a temporary rate limit retries the read, while an unsupported method stops immediately", async () => {
  const options = { attempts: 2, delayMs: 0 };
  let attempts = 0;
  const height = await retry(async () => {
    if (++attempts === 1) throw new Error("rate limit");
    return block.number;
  }, options);
  assert.equal(height, block.number);
  attempts = 0;
  await assert.rejects(
    retry(async () => {
      ++attempts;
      throw new Error("Method unavailable");
    }, options),
    /Method unavailable/,
  );
  assert.equal(attempts, 1);
});

test("an endpoint that keeps answering 429 stays temporary after ethers stops retrying", async (t) => {
  let requests = 0;
  const server = createServer((_, response) => {
    requests++;
    response.writeHead(429, { "content-type": "text/plain" });
    response.end("Too Many Requests");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const request = new FetchRequest(
    `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  );
  request.setThrottleParams({ maxAttempts: 2, slotInterval: 1 });
  const rpc = new JsonRpcProvider(request, 1, {
    staticNetwork: true,
    batchMaxCount: 1,
    cacheTimeout: -1,
  });
  t.after(() => rpc.destroy());
  const error = await retry(() => rpc.getBlockNumber(), {
    attempts: 3,
    delayMs: 0,
  }).then(
    () => assert.fail("a throttled endpoint answered"),
    (error: unknown) => error,
  );
  assert.ok(isError(error, "SERVER_ERROR"));
  assert.match(error.shortMessage, /exceeded maximum retry limit/);
  assert.equal(isTransient(error), true);
  assert.equal(requests, 6);
});

test("a failed canonical block lookup preserves the cause for the operator", async () => {
  const cause = new Error("replica offline");
  await assert.rejects(
    assertPreflightBlock(
      {
        getBlockNumber: async () => block.number,
        async getBlock() {
          throw cause;
        },
      },
      block,
      0,
    ),
    { message: /Cannot confirm the preflight block/, cause },
  );
});

test("receipt reads distinguish replica lag from a permanent error", async (t) => {
  const rpc = new JsonRpcProvider();
  t.after(() => rpc.destroy());
  rpc.getBlockNumber = async () => block.number + 2;
  const check = (read: (height: number) => Promise<string>) =>
    readAtOrAfter(rpc, block.number, read, (v) => v === "ready", "Pool", {
      attempts: 2,
      delayMs: 0,
    });
  const heights: number[] = [];
  assert.equal(
    await check(async (height) => {
      heights.push(height);
      if (heights.length === 1) throw new Error("header not found");
      return "ready";
    }),
    "ready",
  );
  assert.deepEqual(heights, [123, 123]);
  await assert.rejects(
    check(async () => "pending"),
    /Pool: no acceptable result at block 123 after 2 attempts .*pending/,
  );
  const permanent = new Error("invalid contract");
  let attempts = 0;
  await assert.rejects(
    check(async () => {
      ++attempts;
      throw permanent;
    }),
    (error) => error === permanent,
  );
  assert.equal(attempts, 1);
});
