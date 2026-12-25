/** Rehearse the unsigned batch through the real Safe contracts on local Anvil only. */
import assert from "node:assert/strict";
import {
  Contract,
  Interface,
  JsonRpcSigner,
  ZeroAddress,
  ZeroHash,
  concat,
  dataLength,
  keccak256,
  parseEther,
  solidityPacked,
  zeroPadValue,
  toQuantity,
  type JsonRpcProvider,
  type Signer,
} from "ethers";
import { detectTarget } from "../../lib/deploy-chain.ts";
import type { BatchFile } from "../../lib/deploy-plan.ts";

// Multicall3 has the same address on Ethereum and Base.
const multicall3 = "0xcA11bde05977b3631167028862bE2a173976CA11";

/** With `relay`, the batch reaches the Safe through Multicall3, as it would
 * through an owner's contract wallet, a relay or an outsider's forwarder. */
export async function activateOnFork(
  url: string,
  rpc: JsonRpcProvider,
  signer: Signer,
  pool: Contract,
  batch: BatchFile,
  relay = false,
) {
  assert.equal(rpc._getConnection().url, url);
  assert.equal(signer.provider, rpc);
  const target = await detectTarget(rpc, url);
  assert.equal(target.kind, "fork");
  assert.equal(batch.chainId, String(target.chainId));
  const manager = batch.meta.createdFromSafeAddress;
  assert.equal(manager, await pool.POOL_MANAGER());
  const subcalls = batch.transactions.map(
    ({ to, value, contractMethod, contractInputsValues }) => {
      assert.equal(to, pool.target);
      assert.equal(value, "0");
      const data = pool.interface.encodeFunctionData(
        contractMethod.name,
        contractMethod.inputs.map(({ name }) => contractInputsValues[name]),
      );
      return solidityPacked(
        ["uint8", "address", "uint256", "uint256", "bytes"],
        [0, to, value, dataLength(data), data],
      );
    },
  );
  // Safe's canonical 1.5.0 MultiSendCallOnly, from safe-deployments/src/assets/v1.5.0.
  const multiSend = "0xA83c336B20401Af773B6219BA5027174338D1836";
  assert.equal(
    keccak256(await rpc.getCode(multiSend)),
    "0xcdbdcec38d2f1c7d961b0029ff8416b7e86e9974d6f0e9c9580c7d17fcfb6663",
  );
  const data = new Interface(["function multiSend(bytes)"]).encodeFunctionData(
    "multiSend",
    [concat(subcalls)],
  );
  const safe = new Contract(
    manager,
    [
      "function nonce() view returns (uint256)",
      "function getOwners() view returns (address[])",
      "function getThreshold() view returns (uint256)",
      "function getTransactionHash(address,uint256,bytes,uint8,uint256,uint256,uint256,address,address,uint256) view returns (bytes32)",
      "function approveHash(bytes32)",
      "function execTransaction(address,uint256,bytes,uint8,uint256,uint256,uint256,address,address,bytes) payable returns (bool)",
    ],
    signer,
  );
  const action = [multiSend, 0, data, 1, 0, 0, 0, ZeroAddress, ZeroAddress];
  const safeTxHash = await safe.getTransactionHash(
    ...action,
    await safe.nonce(),
  );
  const threshold = Number(await safe.getThreshold());
  const owners = Array.from<string>(await safe.getOwners())
    .slice(0, threshold)
    .sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
  for (const owner of owners) {
    await rpc.send("anvil_impersonateAccount", [owner]);
    try {
      await rpc.send("anvil_setBalance", [owner, toQuantity(parseEther("1"))]);
      const approver = safe.connect(new JsonRpcSigner(rpc, owner)) as Contract;
      assert.equal(
        (await (await approver.approveHash(safeTxHash)).wait()).status,
        1,
      );
    } finally {
      await rpc.send("anvil_stopImpersonatingAccount", [owner]);
    }
  }
  // Safe checks the onchain approvals for these owners in ascending address order.
  const approvals = concat(
    owners.map((owner) => concat([zeroPadValue(owner, 32), ZeroHash, "0x01"])),
  );
  const sent = relay
    ? await signer.sendTransaction({
        to: multicall3,
        data: new Interface([
          "function aggregate3((address target,bool allowFailure,bytes callData)[] calls) payable returns ((bool success,bytes returnData)[])",
        ]).encodeFunctionData("aggregate3", [
          [
            [
              manager,
              false,
              safe.interface.encodeFunctionData("execTransaction", [
                ...action,
                approvals,
              ]),
            ],
          ],
        ]),
      })
    : await safe.execTransaction(...action, approvals);
  const activation = (await sent.wait())!;
  assert.equal(activation.status, 1);
  assert.equal(activation.to, relay ? multicall3 : manager);
  return { activation, safeTxHash };
}
