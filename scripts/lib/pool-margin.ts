import { AbiCoder, Wallet, computeHmac, id, type TypedDataField } from "ethers";

/**
 * Derive locally from rootKey(seed, ROOT_LABELS.margin). Scan PositionOpened events
 * by salt and compare the result's address locally. Never send this key to a relayer.
 */
export function marginController(
  marginKey: Uint8Array,
  chainId: bigint,
  adapter: string,
  salt: string,
): Wallet {
  if (marginKey.length !== 32) throw new Error("Expected a 32-byte margin key");
  const context = AbiCoder.defaultAbiCoder().encode(
    ["bytes32", "uint256", "address", "bytes32"],
    [id("seal.margin.controller.v1"), chainId, adapter, salt],
  );
  return new Wallet(computeHmac("sha256", marginKey, context));
}

/** Mirror MarginTypes.ACTION_TYPE locally. Never sign an opaque digest from RPC. */
export function marginSigningData(chainId: bigint, adapter: string) {
  const fields: TypedDataField[] = [
    { name: "operation", type: "uint8" },
    { name: "account", type: "address" },
    { name: "controller", type: "address" },
    { name: "collateral", type: "address" },
    { name: "debt", type: "address" },
    { name: "salt", type: "bytes32" },
    { name: "poolFee", type: "uint24" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
    { name: "margin", type: "uint256" },
    { name: "flashAmount", type: "uint256" },
    { name: "maxDebt", type: "uint256" },
    { name: "withdrawAmount", type: "uint256" },
    { name: "maxProtocolFee", type: "uint256" },
    { name: "maxSwapInput", type: "uint256" },
    { name: "maxFlashFee", type: "uint256" },
    { name: "sqrtPriceLimitX96", type: "uint160" },
    { name: "outputPrecommitment", type: "uint256" },
    { name: "refundPrecommitment", type: "uint256" },
    { name: "minAssetsOut", type: "uint256" },
    { name: "minSharesOut", type: "uint256" },
    { name: "minRefundShares", type: "uint256" },
    { name: "relayer", type: "address" },
    { name: "relayerFee", type: "uint256" },
    { name: "recoveryHash", type: "bytes32" },
    { name: "payoutRecipient", type: "address" },
    { name: "pendingShield", type: "bool" },
    { name: "minHealthFactor", type: "uint256" },
    { name: "eModeCategory", type: "uint8" },
    { name: "settlementPosition", type: "address" },
  ];
  return {
    domain: {
      name: "SEAL Pool Margin",
      version: "1",
      chainId,
      verifyingContract: adapter,
    },
    types: { MarginAction: fields },
  };
}
