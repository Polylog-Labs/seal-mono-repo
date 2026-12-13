import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  Interface,
  JsonRpcProvider,
  ZeroAddress,
  ZeroHash,
  id,
  keccak256,
  toBeHex,
  zeroPadValue,
} from "ethers";
import {
  connect,
  dependencyProblems,
  detectTarget,
  mapLimit,
  redactUrl,
  safeProblems,
} from "../../lib/deploy-chain.ts";

const height = 17814234;
const local = "http://127.0.0.1:8545";
const remote = "https://rpc.example.org";

test("RPC log labels keep the origin and omit provider paths and parameters", (t) => {
  assert.equal(redactUrl(remote + "/chain/1?network=mainnet"), remote + "/…");
  assert.equal(redactUrl(local + "/"), local);
  const fork = connect(local, 1);
  const live = connect(remote);
  t.after(() => {
    fork.destroy();
    live.destroy();
  });
  assert.ok(fork.pollingInterval < live.pollingInterval);
  assert.throws(() => connect("http://rpc.example.org"), /must use https/);
  assert.throws(() => connect("ws://localhost:8545"), /http\(s\)/);
});

test("only a loopback Anvil fork qualifies as a rehearsal, including on chain 1", async (t) => {
  const provider = connect(local, 1);
  t.after(() => provider.destroy());
  let client = "Geth";
  let forked = false;
  provider.send = async (method) => {
    if (method === "eth_chainId") return "0x1";
    if (method === "web3_clientVersion") return client;
    assert.equal(method, "anvil_nodeInfo");
    return {
      forkConfig: forked ? { forkUrl: remote, forkBlockNumber: height } : {},
      hardFork: "Osaka",
    };
  };
  assert.deepEqual(await detectTarget(provider, local), {
    kind: "live",
    chainId: 1,
    client,
  });
  client = "anvil";
  assert.deepEqual(await detectTarget(provider, remote), {
    kind: "live",
    chainId: 1,
    client,
  });
  await assert.rejects(detectTarget(provider, local), /not a fork/);
  forked = true;
  const hash = id("rehearsal-block");
  t.mock.method(provider, "getBlock", async (tag: number) => {
    assert.equal(tag, height);
    return { hash };
  });
  assert.deepEqual(await detectTarget(provider, local), {
    kind: "fork",
    chainId: 1,
    client,
    hardfork: "Osaka",
    forkBlock: height,
    forkBlockHash: hash,
  });
});

test("bounded parallel reads retain input order as workers finish out of order", async () => {
  let running = 0;
  let peak = 0;
  const done: number[] = [];
  const results = await mapLimit([4, 5, 6], 2, async (item, index) => {
    peak = Math.max(peak, ++running);
    if (index === 0) await setImmediate();
    --running;
    done.push(item);
    return item + index;
  });
  assert.equal(peak, 2);
  assert.deepEqual(done, [5, 6, 4]);
  assert.deepEqual(results, [4, 6, 8]);
});

const proxy = toBeHex(100, 20);
const singleton = toBeHex(101, 20);
const proxyCode = "0x6000";
const implementationCode = "0x6001";
const slot = id("example.implementation");
const dependency = {
  address: proxy,
  name: "Asset",
  codeHash: keccak256(proxyCode),
  implementation: {
    address: singleton,
    codeHash: keccak256(implementationCode),
    slot,
  },
  requiredZeroGetters: ["paused()"],
};

function contractsAtHeight() {
  const provider = new JsonRpcProvider();
  provider.getCode = async (address, blockTag) => {
    assert.equal(blockTag, height);
    if (address === proxy) return proxyCode;
    assert.equal(address, singleton);
    return implementationCode;
  };
  return provider;
}

test("a listing depends on the proxy, its implementation and its state at the same block", async (t) => {
  const provider = contractsAtHeight();
  t.after(() => provider.destroy());
  provider.getStorage = async (address, position, blockTag) => {
    assert.equal(blockTag, height);
    assert.equal(address, proxy);
    assert.equal(position, slot);
    return zeroPadValue(singleton, 32);
  };
  let paused = false;
  provider.call = async (tx) => {
    assert.deepEqual(tx, {
      to: proxy,
      data: id("paused()").slice(0, 10),
      blockTag: height,
    });
    return paused ? toBeHex(1, 32) : ZeroHash;
  };
  const check = (pin = dependency) =>
    dependencyProblems(provider, [pin], height);
  assert.deepEqual(await check(), []);
  paused = true;
  const changed = await check({
    ...dependency,
    codeHash: ZeroHash,
    implementation: { ...dependency.implementation, codeHash: ZeroHash },
  });
  assert.equal(changed.length, 3);
  assert.match(changed.join("\n"), /has code/);
  assert.match(changed.join("\n"), /paused\(\) to return zero/);
  assert.match(changed.join("\n"), /unexpected runtime/);
  paused = false;
  provider.getStorage = async () => ZeroHash;
  assert.deepEqual(await check(), [
    "Asset " + proxy + " implementation differs from " + singleton,
  ]);
  provider.getCode = async () => "0x";
  assert.deepEqual(
    await dependencyProblems(
      provider,
      [{ name: "Asset", address: proxy }],
      height,
    ),
    ["Asset " + proxy + " has no code"],
  );
});

const safe = new Interface([
  "function VERSION() view returns (string)",
  "function getThreshold() view returns (uint256)",
  "function getOwners() view returns (address[])",
  "function getModulesPaginated(address, uint256) view returns (address[],address)",
]);

test("the manager read checks the complete Safe policy at a single block", async (t) => {
  const provider = contractsAtHeight();
  t.after(() => provider.destroy());
  const pins = {
    version: "1.4.1",
    singleton,
    proxyCodeHash: keccak256(proxyCode),
    singletonCodeHash: keccak256(implementationCode),
    fallbackHandlers: [ZeroAddress],
    minThreshold: 2,
  };
  const sentinel = toBeHex(1, 20);
  const owners = [2, 3, 4].map((n) => toBeHex(n, 20));
  const storage = new Map<string, string>([["0", singleton]]);
  provider.getStorage = async (address, key, blockTag) => {
    assert.equal(blockTag, height);
    assert.equal(address, proxy);
    return zeroPadValue(storage.get(String(key)) ?? ZeroAddress, 32);
  };
  let modules: string[] = [];
  provider.call = async (tx) => {
    assert.equal(tx.to, proxy);
    assert.equal(tx.blockTag, height);
    const { name, args } = safe.parseTransaction({ data: tx.data! })!;
    switch (name) {
      case "VERSION":
        return safe.encodeFunctionResult(name, ["1.4.1"]);
      case "getThreshold":
        return safe.encodeFunctionResult(name, [2]);
      case "getOwners":
        return safe.encodeFunctionResult(name, [owners]);
      case "getModulesPaginated":
        assert.deepEqual(Array.from(args), [sentinel, 10n]);
        return safe.encodeFunctionResult(name, [modules, sentinel]);
      default:
        assert.fail(name);
    }
  };
  assert.deepEqual(await safeProblems(provider, proxy, pins, height), []);
  const handler = toBeHex(110, 20);
  storage.set(id("fallback_manager.handler.address"), handler);
  assert.deepEqual(
    await safeProblems(
      provider,
      proxy,
      { ...pins, fallbackHandlers: [handler] },
      height,
    ),
    [],
  );
  storage.set(id("guard_manager.guard.address"), handler);
  storage.set(id("module_manager.module_guard.address"), handler);
  modules = [handler];
  const problems = await safeProblems(
    provider,
    proxy,
    {
      ...pins,
      version: "1.3.0",
      proxyCodeHash: ZeroHash,
      singleton: ZeroAddress,
      singletonCodeHash: ZeroHash,
      minThreshold: 3,
    },
    height,
  );
  const expected = [
    /canonical Safe proxy/,
    /singleton is/,
    /unexpected code/,
    /version 1.4.1/,
    /threshold 2 of 3/,
    /has modules/,
    /transaction guard/,
    /module guard/,
    /fallback handler/,
  ];
  assert.equal(problems.length, expected.length);
  for (const reason of expected)
    assert.ok(
      problems.some((problem) => reason.test(problem)),
      String(reason),
    );
  assert.match(
    (await safeProblems(provider, proxy, undefined, height))[0],
    /pins no Safe/,
  );
  provider.getCode = async () => "0x";
  assert.match(
    (await safeProblems(provider, proxy, pins, height))[0],
    /has no code/,
  );
});
