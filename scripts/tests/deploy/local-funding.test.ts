import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { JsonRpcProvider, ZeroHash, keccak256, toBeHex, concat } from "ethers";
import { fundLocalToken, topUpLocalEth } from "../../lib/local-funding.ts";

const url = "http://127.0.0.1:8545";
const holder = toBeHex(100, 20);
const token = toBeHex(200, 20);

function local(t: TestContext) {
  const rpc = new JsonRpcProvider(url, 31337, { staticNetwork: true });
  t.after(() => rpc.destroy());
  return rpc;
}

test("rehearsal funding requires the selected Anvil instance", async (t) => {
  const rpc = local(t);
  rpc.send = async (method) => {
    assert.equal(method, "web3_clientVersion");
    return "geth";
  };
  await assert.rejects(
    topUpLocalEth(rpc, "http://localhost:8546", holder, 1),
    /does not match/,
  );
  await assert.rejects(topUpLocalEth(rpc, url, holder, 1), /requires Anvil/);
});

test("ETH funding preserves an existing surplus and verifies a top-up", async (t) => {
  const rpc = local(t);
  let balance = 20n;
  let writes = 0;
  rpc.getBalance = async (account) => {
    assert.equal(account, holder);
    return balance;
  };
  rpc.send = async (method, params) => {
    if (method === "web3_clientVersion") return "anvil";
    if (method === "anvil_nodeInfo") return {};
    assert.equal(method, "anvil_setBalance");
    assert.deepEqual(params, [holder, "0x1e"]);
    if (++writes === 1) balance = 30n;
  };
  await topUpLocalEth(rpc, url, holder, 10n);
  assert.equal(balance, 20n);
  assert.equal(writes, 0);
  await topUpLocalEth(rpc, url, holder, 30n);
  assert.equal(balance, 30n);
  assert.equal(writes, 1);
  balance = 0n;
  await assert.rejects(
    topUpLocalEth(rpc, url, holder, 30n),
    /could not be verified/,
  );
});

function fixture(t: TestContext) {
  const rpc = local(t);
  const location = (slot: number) =>
    keccak256(concat([toBeHex(holder, 32), toBeHex(slot, 32)]));
  const other = location(0);
  const balance = location(1);
  const storage = new Map([[other, toBeHex(42, 32)]]);
  rpc.getStorage = async (address, key) => {
    assert.equal(address, token);
    return storage.get(String(key)) ?? ZeroHash;
  };
  let writes = 0;
  rpc.send = async (method, params) => {
    if (method === "web3_clientVersion") return "anvil";
    if (method === "anvil_nodeInfo") return {};
    assert.equal(method, "anvil_setStorageAt");
    assert.ok(Array.isArray(params));
    const [address, key, value] = params;
    assert.equal(address, token);
    ++writes;
    if (value === ZeroHash) storage.delete(key);
    else storage.set(key, value);
  };
  return { rpc, storage, balance, other, writes: () => writes };
}

test("token funding restores unrelated local state and stops at the requested balance", async (t) => {
  const { rpc, storage, balance, other, writes } = fixture(t);
  rpc.call = async () => storage.get(balance) ?? ZeroHash;
  await fundLocalToken(rpc, url, token, holder, 15n);
  assert.deepEqual(
    storage,
    new Map([
      [other, toBeHex(42, 32)],
      [balance, toBeHex(15, 32)],
    ]),
  );
  const count = writes();
  await fundLocalToken(rpc, url, token, holder, 15n);
  assert.equal(writes(), count);
});

test("failed token funding leaves the previous values intact on a read error or a missing balance mapping", async (t) => {
  const { rpc, storage, other } = fixture(t);
  const before = new Map(storage);
  rpc.call = async () => {
    if (storage.get(other) !== before.get(other))
      throw new Error("read interrupted");
    return ZeroHash;
  };
  await assert.rejects(
    fundLocalToken(rpc, url, token, holder, 15n),
    /read interrupted/,
  );
  assert.deepEqual(storage, before);
  rpc.call = async () => ZeroHash;
  await assert.rejects(
    fundLocalToken(rpc, url, token, holder, 15n),
    /could not be identified/,
  );
  assert.deepEqual(storage, before);
});
