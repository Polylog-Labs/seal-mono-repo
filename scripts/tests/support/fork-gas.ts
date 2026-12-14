import assert from "node:assert/strict";
import {
  toQuantity,
  Transaction,
  type Block,
  type TransactionReceipt,
  type JsonRpcProvider,
} from "ethers";
import { EIP7825_TX_GAS_CAP as cap } from "../../lib/deploy-gas.ts";
import { settlementPrice } from "../../lib/settlement-cost.ts";

type Inclusion = Pick<
  Block,
  "number" | "hash" | "parentHash" | "baseFeePerGas" | "transactions"
>;
type Receipt = Pick<
  TransactionReceipt,
  | "hash"
  | "blockNumber"
  | "blockHash"
  | "index"
  | "to"
  | "from"
  | "status"
  | "gasPrice"
  | "gasUsed"
>;

/** Recreate the signed call from the bytes Anvil mined. */
export async function signedForkCall(
  rpc: Pick<JsonRpcProvider, "send">,
  hash: string,
  signer: string,
  target: string,
) {
  const raw = await rpc.send("eth_getRawTransactionByHash", [hash]);
  const tx = Transaction.from(raw);
  assert.ok(
    tx.isSigned() &&
      tx.serialized === raw &&
      tx.hash === hash &&
      tx.from === signer &&
      tx.to === target,
    "Inconsistent signed fork transaction",
  );
  return tx;
}

/** Anvil mines these transactions immediately. Require the parent state to
 * be the pre-state of this call. Repeat the relayer's estimate at that height
 * without changing the signed limit or treating the estimate as the charge. */
export async function forkGas(
  rpc: { send(method: string, args: unknown[]): Promise<unknown> },
  block: Inclusion,
  tx: Transaction,
  receipt: Receipt,
) {
  const price = settlementPrice(tx, block.baseFeePerGas);
  assert.ok(
    tx.chainId === 31337n &&
      tx.isSigned() &&
      tx.to &&
      tx.gasLimit <= cap &&
      tx.accessList?.length === 0 &&
      price !== undefined,
    "Expected a signed zero-value Osaka fork transaction",
  );
  assert.ok(
    block.hash &&
      block.number > 0 &&
      receipt.hash === tx.hash &&
      receipt.blockHash === block.hash &&
      receipt.blockNumber === block.number &&
      receipt.index === 0 &&
      block.transactions[0] === tx.hash &&
      receipt.from === tx.from &&
      receipt.to === tx.to &&
      receipt.status === 1 &&
      receipt.gasUsed > 0n &&
      receipt.gasUsed <= tx.gasLimit,
    "Expected a successful receipt at the start of the block",
  );
  assert.equal(receipt.gasPrice, price, "Inconsistent gas price");
  const raw = await rpc.send("eth_estimateGas", [
    {
      from: tx.from,
      to: tx.to,
      data: tx.data,
      gas: toQuantity(cap),
      value: "0x0",
    },
    toQuantity(block.number - 1),
  ]);
  assert.ok(
    typeof raw === "string" &&
      /^0x[1-9a-f][0-9a-f]{0,6}$/i.test(raw) &&
      BigInt(raw) <= cap,
    "Invalid fork gas estimate",
  );
  return {
    parentBlockHash: block.parentHash,
    parentEstimate: Number(BigInt(raw)),
    gasLimit: Number(tx.gasLimit),
    gas: Number(receipt.gasUsed),
    gasPriceWei: price.toString(),
    feeWei: (receipt.gasUsed * price).toString(),
  };
}
