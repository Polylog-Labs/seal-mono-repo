import {
  AbiCoder,
  Interface,
  TypedDataEncoder,
  Wallet,
  ZeroAddress,
  ZeroHash,
  computeHmac,
  getAddress,
  getCreate2Address,
  keccak256,
  concat,
  id,
  type TypedDataField,
} from "ethers";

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

/** Mirror SealPoolMarginAdapter.DisableCollateral. */
const disableCollateralFields: TypedDataField[] = [
  { name: "account", type: "address" },
  { name: "controller", type: "address" },
  { name: "salt", type: "bytes32" },
  { name: "asset", type: "address" },
  { name: "deadline", type: "uint256" },
];

/** Mirror MarginTypes.ACTION_TYPE locally. Never sign an opaque digest from RPC. */
export function marginSigningData(
  chainId: bigint,
  adapter: string,
  funding: "wallet" | "seal" = "seal",
) {
  return {
    domain: {
      name: funding === "wallet" ? "SEAL Public Margin" : "SEAL Pool Margin",
      version: "1",
      chainId,
      verifyingContract: adapter,
    },
    types: { MarginAction: fields.map((field) => ({ ...field })) },
  };
}

/** Both adapters use OpenZeppelin Clones.cloneDeterministic (EIP-1167). */
export function marginAccount(
  adapter: string,
  implementation: string,
  controller: string,
  salt: string,
) {
  const initCode = concat([
    "0x3d602d80600a3d3981f3363d3d373d3d3d363d73",
    getAddress(implementation),
    "0x5af43d82803e903d91602b57fd5bf3",
  ]);
  const accountSalt = keccak256(
    AbiCoder.defaultAbiCoder().encode(
      ["address", "bytes32"],
      [controller, salt],
    ),
  );
  return getCreate2Address(adapter, accountSalt, keccak256(initCode));
}

/** The adapter encodes this same struct in calldata and in EIP-712. */
const tuple =
  "(" + fields.map(({ type, name }) => type + " " + name).join(",") + ")";
const disableCollateralTuple =
  "(" +
  disableCollateralFields.map(({ type, name }) => type + " " + name).join(",") +
  ")";
const common = [
  "function POOL() view returns (address)",
  "function FEES() view returns (address)",
  "function IMPLEMENTATION() view returns (address)",
  "function accountFor(address controller,bytes32 salt) view returns (address)",
];

export const POOL_MARGIN = new Interface([
  ...common,
  "event PositionOpened(address indexed account,address indexed controller,bytes32 indexed salt)",
  `function fund(${tuple} action,bytes signature,(bytes proof,uint256[76] pv,bytes32 memoHash,bytes32 hint) spend) returns (bytes32)`,
  `function settle(${tuple} action,bytes signature) returns (bytes32)`,
  `function disableCollateral(${disableCollateralTuple} request,bytes signature)`,
  "event CollateralDisabled(address indexed account,address indexed asset)",
]);

export const PUBLIC_MARGIN = new Interface([
  ...common,
  "event PositionOpened(address indexed account,address indexed controller,bytes32 salt)",
  `function execute(${tuple} action,bytes signature,bytes permitSignature) returns (uint256)`,
  "event MarginExecuted(address indexed account,uint8 operation,uint256 nonce,uint256 proceeds)",
  "function disableCollateral(address account,address asset)",
  "event CollateralDisabled(address indexed account,address indexed asset)",
]);

/** One isolated pair per account. All amounts are in the token's smallest unit. */
interface MarginTrade {
  collateral: string;
  debt: string;
  poolFee: number;
  deadline: number;
  maxDebt: bigint;
  maxSwapInput: bigint;
  maxFlashFee: bigint;
  minAssetsOut: bigint;
}
/** A gas sponsor can submit only the signed opening. USDC is paid separately
 * from the connected wallet, never by changing the margin or the proof fee. */
export interface MarginSponsor {
  address: string;
  /** Prepare the fee and obtain consent. Only the returned function may broadcast. */
  prepare(call: {
    to: string;
    data: string;
  }): Promise<() => Promise<{ transactionHash: string }>>;
}

export interface MarginOpen extends MarginTrade {
  /** OPEN buys collateral on Uniswap. LOOP stakes WETH directly on Lido. */
  operation: 0 | 7;
  margin: bigint;
  flashAmount: bigint;
  minHealthFactor: bigint;
  /** Optional Aave efficiency mode for the new isolated account. */
  eModeCategory?: number;
}
export interface MarginClose extends MarginTrade {
  /** CLOSE or UNLOOP. Repay the entire debt and withdraw all collateral. */
  operation: 4 | 8;
  account: string;
  nonce: bigint;
  salt: string;
  maxProtocolFee: bigint;
}

interface Credit {
  token: string;
  precommitment: string;
  hint: string;
}

/** Construct only full opens and exits. No relayer fees, delegated payees or pending funds. */
export function marginAction(
  order: MarginOpen | MarginClose,
  controller: string,
  account: string,
  salt: string,
  credit?: Credit,
  sponsor?: string,
) {
  const opening = "margin" in order;
  if (opening) {
    if (
      (order.operation !== 0 && order.operation !== 7) ||
      order.margin <= 0n ||
      order.flashAmount <= 0n ||
      order.maxDebt <= 0n ||
      order.minHealthFactor <= 10n ** 18n ||
      !Number.isInteger(order.eModeCategory ?? 0) ||
      (order.eModeCategory ?? 0) < 0 ||
      (order.eModeCategory ?? 0) > 255 ||
      (order.operation === 0
        ? order.maxSwapInput <= 0n || order.maxSwapInput > order.maxDebt
        : order.minAssetsOut <= 0n)
    )
      throw new Error("Invalid margin opening limits.");
  } else if (
    (order.operation !== 4 && order.operation !== 8) ||
    order.minAssetsOut <= 0n ||
    getAddress(order.account) !== getAddress(account) ||
    order.salt !== salt
  )
    throw new Error("Invalid margin closing terms.");
  if (credit && (!BigInt(credit.precommitment) || !BigInt(credit.hint)))
    throw new Error("Missing SEAL deposit information.");
  return {
    operation: order.operation,
    account: getAddress(account),
    controller: getAddress(controller),
    collateral: getAddress(order.collateral),
    debt: getAddress(order.debt),
    salt,
    poolFee: order.poolFee,
    nonce: opening ? 0n : order.nonce,
    deadline: order.deadline,
    margin: opening ? order.margin : 0n,
    flashAmount: opening ? order.flashAmount : 0n,
    maxDebt: order.maxDebt,
    withdrawAmount: 0n,
    maxProtocolFee: opening ? 0n : order.maxProtocolFee,
    maxSwapInput: order.maxSwapInput,
    maxFlashFee: order.maxFlashFee,
    sqrtPriceLimitX96: 0n,
    outputPrecommitment: !opening && credit ? BigInt(credit.precommitment) : 0n,
    refundPrecommitment: opening && credit ? BigInt(credit.precommitment) : 0n,
    minAssetsOut: order.minAssetsOut,
    minSharesOut: !opening && credit ? order.minAssetsOut : 0n,
    minRefundShares: 0n,
    relayer: opening && sponsor ? getAddress(sponsor) : ZeroAddress,
    relayerFee: 0n,
    recoveryHash: credit?.hint ?? ZeroHash,
    payoutRecipient: ZeroAddress,
    pendingShield: false,
    minHealthFactor: opening ? order.minHealthFactor : 0n,
    eModeCategory: opening ? (order.eModeCategory ?? 0) : 0,
    settlementPosition: credit?.token ?? ZeroAddress,
  };
}

/** Bind the exact action, including the wallet's own refund or exit note. */
export async function signPoolMargin(
  chainId: bigint,
  adapter: string,
  controller: Wallet,
  action: ReturnType<typeof marginAction>,
) {
  const { domain, types } = marginSigningData(chainId, adapter);
  return {
    action,
    actionHash: TypedDataEncoder.hash(domain, types, action),
    signature: await controller.signTypedData(domain, types, action),
  };
}

/** Stop counting an Aave asset that someone else supplied for a SEAL-funded account.
 * Anyone may submit the signed request. It moves no funds, and the account keeps its own
 * collateral counted. A wallet-funded account's controller calls disableCollateral itself. */
export async function signDisableCollateral(
  chainId: bigint,
  adapter: string,
  controller: Wallet,
  request: { account: string; salt: string; asset: string; deadline: number },
) {
  const { domain } = marginSigningData(chainId, adapter);
  const types = {
    DisableCollateral: disableCollateralFields.map((field) => ({ ...field })),
  };
  const value = {
    account: getAddress(request.account),
    controller: getAddress(controller.address),
    salt: request.salt,
    asset: getAddress(request.asset),
    deadline: request.deadline,
  };
  return {
    request: value,
    requestHash: TypedDataEncoder.hash(domain, types, value),
    signature: await controller.signTypedData(domain, types, value),
  };
}
