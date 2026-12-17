import assert from "node:assert/strict";
import { test } from "node:test";
import { Wallet } from "ethers";
import { sepoliaDeployer } from "../../lib/sepolia-deployer.ts";

const mode = { publicPreflight: true, broadcast: false, rehearse: false };
const noKey = (): never => assert.fail("A public check read the signer");

test("public preflight uses the pinned address without loading a signer", () => {
  assert.deepEqual(sepoliaDeployer(mode, noKey), {
    address: "0x04E7aD617B38D9FCd9A65C8A1b30255350faC8C6",
  });
});

test("public preflight excludes every broadcast and local rehearsal", () => {
  for (const extra of [
    { broadcast: true },
    { rehearse: true },
    { broadcast: true, rehearse: true },
  ])
    assert.throws(
      () => sepoliaDeployer({ ...mode, ...extra }, noKey),
      /--public-preflight cannot be combined/,
    );
});

test("the operator preflight and broadcast require the pinned signer", () => {
  const other = Wallet.createRandom();
  for (const broadcast of [false, true]) {
    const operator = { ...mode, publicPreflight: false, broadcast };
    assert.throws(
      () => sepoliaDeployer(operator, () => undefined),
      /Load SEAL_TESTNET_PRIVATE_KEY/,
    );
    assert.throws(
      () => sepoliaDeployer(operator, () => other.privateKey),
      /Unexpected Sepolia deployer/,
    );
  }
});

test("the local fork still loads its test signer with either key encoding", () => {
  const local = Wallet.createRandom();
  for (const key of [local.privateKey, local.privateKey.slice(2)]) {
    const signer = sepoliaDeployer(
      { publicPreflight: false, broadcast: true, rehearse: true },
      () => key,
    );
    assert.equal(signer.wallet?.address, local.address);
    assert.equal(signer.address, local.address);
  }
});
