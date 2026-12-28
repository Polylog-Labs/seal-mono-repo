import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { JsonRpcProvider, parseUnits } from "ethers";
import {
  deploymentCosts,
  deploymentPrice,
  estimateSpend,
} from "../../deploy/estimate.ts";
import { mainnetCommit } from "../../deploy/make-tools.ts";
import samples from "../../deploy/rehearsal-gas.json" with { type: "json" };
import { marginPins } from "../../lib/margin-deployment.ts";
import { productionProfile } from "../../lib/production-profile.ts";
import { deploymentGasLimit, waitForGas } from "../../lib/production-fees.ts";

test("calibration covers each reviewed creation once, in driver order", () => {
  assert.equal(samples.commit, mainnetCommit);
  for (const network of ["ethereum", "base"] as const) {
    const target = productionProfile(network);
    const { forkBlock, core, margin } = samples[network];
    assert.ok(forkBlock >= target.profile.forkBlock);
    assert.deepEqual(Object.keys(core), Object.keys(target.creationCodeHashes));
    assert.deepEqual(Object.keys(margin), Object.keys(marginPins));
    for (const gas of Object.values({ ...core, ...margin }))
      assert.ok(Number.isSafeInteger(gas) && gas > 0);
  }
});

test("quote uses the same priority and maximum fees as the signer, even when spot is over the cap", async () => {
  for (const network of ["ethereum", "base"] as const) {
    const limit = parseUnits(productionProfile(network).maxGwei, "gwei");
    for (const tip of [0n, 1n, limit / 20n, limit * 2n]) {
      const bid = await waitForGas(limit, async () => ({ base: 0n, tip }));
      const price = deploymentPrice(limit, tip, limit);
      assert.equal(price.maximum, bid.maxFeePerGas);
      assert.equal(price.tip, bid.maxPriorityFeePerGas);
      assert.equal(price.price, limit + bid.maxPriorityFeePerGas);
      assert.ok(price.price > price.maximum);
    }
  }
  assert.throws(() => deploymentPrice(1n, -1n, 100n));
});

test("spend uses measured gas and oracle fees while the reserve uses padded limits and doubled Base bounds", () => {
  const rows = [101n, 13n].map((gas) => ({
    name: "Creation" + gas,
    gas,
    limit: deploymentGasLimit(gas, 500, 1000n),
  }));
  const bid = deploymentPrice(12n, 3n, 100n);
  const execution = 114n * 15n;
  const reserve = (122n + 16n) * 99n;
  assert.deepEqual(deploymentCosts(rows, bid), {
    execution,
    reserve,
    spend: execution,
    dataFee: 0n,
    operatorFee: 0n,
  });
  const fees = [
    { data: 42n, operator: 8n, upper: 80n, operatorLimit: 10n },
    { data: 11n, operator: 2n, upper: 20n, operatorLimit: 3n },
  ];
  assert.deepEqual(deploymentCosts(rows, bid, fees), {
    execution,
    reserve: reserve + 2n * 113n,
    spend: execution + 63n,
    dataFee: 53n,
    operatorFee: 10n,
  });
  assert.throws(() => deploymentCosts(rows, bid, fees.slice(1)));
});

test("a read-only estimate checks the chain and block, reports a fee wait and shows low balance", async (t) => {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const quote = () => estimateSpend(root, "ethereum", "http://127.0.0.1:1");
  let chain = "0x1",
    hash = "sample";
  t.mock.method(JsonRpcProvider.prototype, "send", async (method: string) => {
    if (method === "eth_chainId") return chain;
    assert.equal(method, "eth_maxPriorityFeePerGas");
    return "0x0";
  });
  t.mock.method(
    JsonRpcProvider.prototype,
    "getBlock",
    async (tag: number | string) => ({
      number: 123,
      hash: tag === "latest" ? "sample" : hash,
      gasLimit: 60_000_000n,
      baseFeePerGas: parseUnits("0.3", "gwei"),
    }),
  );
  t.mock.method(
    JsonRpcProvider.prototype,
    "getBalance",
    async (address: string, at: number) => {
      assert.equal(address, productionProfile("ethereum").deployer);
      assert.equal(at, 123);
      return 1n;
    },
  );
  const text = await quote();
  assert.match(text, /18 creations at block 123/);
  assert.match(text, /Deployment would wait/);
  assert.match(text, /Balance is below/);
  assert.doesNotMatch(text, /L1 data/);
  hash = "replaced";
  await assert.rejects(quote);
  hash = "sample";
  chain = "0x2105";
  await assert.rejects(quote);
});
