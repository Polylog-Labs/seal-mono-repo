import assert from "node:assert/strict";
import { test } from "node:test";
import { ZeroAddress, ZeroHash, id } from "ethers";
import { marginController } from "../../lib/pool-margin.ts";

test("margin controller recovery is stable and scoped to one chain, adapter and position", () => {
  const key = new Uint8Array(32).fill(42);
  const address = marginController(key, 1n, ZeroAddress, ZeroHash).address;
  assert.equal(address, "0x5426F34eB204E453AD9bb123D3Fa157B0942eEa4");
  assert.notEqual(
    marginController(key, 2n, ZeroAddress, ZeroHash).address,
    address,
  );
  assert.notEqual(
    marginController(key, 1n, address, ZeroHash).address,
    address,
  );
  assert.notEqual(
    marginController(key, 1n, ZeroAddress, id("other")).address,
    address,
  );
  assert.throws(
    () => marginController(key.slice(1), 1n, ZeroAddress, ZeroHash),
    /32-byte/,
  );
});
