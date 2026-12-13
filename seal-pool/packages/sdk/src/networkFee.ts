import * as utils from "ethers";
import type { BlockHeader } from "./finality.js";

import {
  validateNetworkFeeProfile,
  type NetworkFeeProfile,
} from "./configValidation.js";
export {
  validateNetworkFeeProfile,
  type NetworkFeeProfile,
} from "./configValidation.js";

export interface NetworkFeeRequest {
  gasLimit: bigint;
  maxFeePerGas: bigint;
  /** Fully RLP-encoded unsigned transaction. The OP oracle adds signature overhead. */
  unsignedTransaction?: string;
  /** Pre-proof budgeting can use an unsigned serialized byte ceiling instead. */
  unsignedTransactionSize?: number;
  /** Arbitrum eth_estimateGas already contains the L1 component. */
  gasIncludesL1?: boolean;
}
export interface NetworkFeeRpc {
  send(method: string, params: unknown[]): Promise<unknown>;
  call(transaction: {
    to: string;
    data: string;
    from?: string;
    blockTag: number;
  }): Promise<string>;
  getBlock(blockTag: "latest" | number): Promise<BlockHeader | null>;
}
export interface NetworkFeeQuote {
  block: BlockHeader;
  executionWei: bigint;
  l1DataWei: bigint;
  operatorWei: bigint;
  totalWei: bigint;
  dataEstimate: "serialized" | "size-bound" | "included-in-gas" | "none";
}
const ORACLE = new utils.Interface([
  "function getL1Fee(bytes) view returns (uint256)",
  "function getL1FeeUpperBound(uint256) view returns (uint256)",
  "function getOperatorFee(uint256) view returns (uint256)",
]);
const uint = (value: bigint) =>
  typeof value === "bigint" && value >= 0n && value < 1n << 256n;

/** A current fee estimate, not a cap on future network charges. Never silently omit an L2 fee component. */
export async function quoteNetworkFee(
  rpc: NetworkFeeRpc,
  profile: NetworkFeeProfile,
  request: NetworkFeeRequest,
): Promise<NetworkFeeQuote> {
  // A caller can update its network or budget while the first RPC is in flight.
  validateNetworkFeeProfile(profile);
  const { chainId, model, gasPriceOracle: oracle } = profile;
  const {
    gasLimit,
    maxFeePerGas,
    gasIncludesL1,
    unsignedTransaction: serialized,
    unsignedTransactionSize: size,
  } = request;
  if (
    !uint(gasLimit) ||
    gasLimit === 0n ||
    !uint(maxFeePerGas) ||
    maxFeePerGas === 0n
  )
    throw new Error("Invalid network fee request");
  if (BigInt((await rpc.send("eth_chainId", [])) as string) !== chainId)
    throw new Error("Wrong fee network");
  if (model === "arbitrum" && gasIncludesL1 !== true)
    throw new Error("Arbitrum fee estimate must include L1 gas");
  if (model !== "arbitrum" && gasIncludesL1)
    throw new Error("Unexpected bundled L1 gas estimate");
  const head = await rpc.getBlock("latest");
  if (
    typeof head?.hash !== "string" ||
    !/^0x[0-9a-f]{64}$/i.test(head.hash) ||
    !Number.isSafeInteger(head.number) ||
    head.number < 0 ||
    !Number.isSafeInteger(head.timestamp) ||
    head.timestamp < 0
  )
    throw new Error("Fee block unavailable");
  const { number, hash, timestamp } = head;
  const executionWei = gasLimit * maxFeePerGas;
  let l1DataWei = 0n,
    operatorWei = 0n;
  let dataEstimate: NetworkFeeQuote["dataEstimate"] =
    model === "arbitrum" ? "included-in-gas" : "none";
  if (model === "op-stack") {
    if ((serialized === undefined) === (size === undefined))
      throw new Error(
        "Provide serialized transaction bytes or their size, exclusively",
      );
    if (
      serialized !== undefined &&
      (!utils.isHexString(serialized) ||
        utils.getBytes(serialized).length === 0)
    )
      throw new Error("Invalid serialized transaction");
    if (size !== undefined && (!Number.isSafeInteger(size) || size <= 0))
      throw new Error("Invalid transaction byte budget");
    const read = async (method: string, value: unknown) =>
      BigInt(
        ORACLE.decodeFunctionResult(
          method,
          await rpc.call({
            to: oracle,
            data: ORACLE.encodeFunctionData(method, [value]),
            blockTag: number,
          }),
        )[0].toString(),
      );
    [l1DataWei, operatorWei] = await Promise.all([
      read(
        serialized === undefined ? "getL1FeeUpperBound" : "getL1Fee",
        serialized ?? size,
      ),
      read("getOperatorFee", gasLimit),
    ]);
    dataEstimate = serialized === undefined ? "size-bound" : "serialized";
  }
  const confirmed = await rpc.getBlock(number);
  if (
    confirmed?.number !== number ||
    confirmed.hash?.toLowerCase() !== hash.toLowerCase()
  )
    throw new Error("Fee block changed");
  return {
    block: { number, hash, timestamp },
    executionWei,
    l1DataWei,
    operatorWei,
    totalWei: executionWei + l1DataWei + operatorWei,
    dataEstimate,
  };
}
