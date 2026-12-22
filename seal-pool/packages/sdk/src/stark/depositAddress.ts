/**
 * Deposit addresses (`SealDepositAddressFactory`, docs/hash-based/SPEC.md §4.12): ordinary-looking
 * addresses of one owner. An exchange pays one like any address; anyone then sweeps it into a
 * private note for its owner, for a capped fee. The contract is the reference: `depositAddressOf`
 * here must equal its `addressOf`.
 *
 * Everything about an address derives from the 24 words (§1.2):
 * - its 128-bit deposit nonce `n = HKDF(D, "seal.deposit-address",
 *   "nonce|<chain>|<factory>|<position word>|<maxFee>|<maxFeeBps>|<index>", 16)`;
 * - its precommitment `out(TAG_PRE ‖ pk ‖ secret(deposit.rho, d:<hex n>, 0, 7))`, from the prover's
 *   helpers;
 * - its deposit hint, in the terms, so every sweep's `Deposit` event carries it and the words find
 *   the note (§4.13);
 * - its rescuer, a secp256k1 key `int(HKDF(D, "seal.deposit-address",
 *   "rescuer|<chain>|<factory>|d:<hex n>", 64)) mod (N − 1) + 1`, outside the pool and the proofs.
 *
 * `<chain>` is always the chain that issued the address. The address itself depends on no chain, so
 * a factory at the same address on another chain has the same one, and a newer factory's `rescue`
 * runs there too. That rescue is signed for the chain it runs on (`depositRescueDomain`) with the
 * rescuer key of the issuing chain.
 */
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import {
  AbiCoder,
  Signature,
  SigningKey,
  TypedDataEncoder,
  ZeroAddress,
  ZeroHash,
  computeAddress,
  concat,
  getAddress,
  getCreate2Address,
  getCreateAddress,
  keccak256,
} from "ethers";
import { DEPOSIT_ADDRESS_FACTORY } from "./abi.js";
import { depositHint } from "./memo.js";
import { positionHex, positionOf } from "./position.js";
import type { StarkHelpers } from "./types.js";

/** The factory's CREATE2 salt: the clone arguments already make every address unique. */
export const DEPOSIT_ADDRESS_SALT = ZeroHash;
/** The factory's `MAX_FEE_BPS`: no address allows more than 10% of a sweep as its fee. */
export const DEPOSIT_ADDRESS_MAX_FEE_BPS = 1000;
export const DEPOSIT_TERMS_TYPE =
  "tuple(uint256 position,bytes32 precommitment,bytes32 hint,uint128 maxFee,uint16 maxFeeBps,address rescuer)";

/** `DepositTerms`: fixed for the address's life. */
export interface DepositTerms {
  position: string;
  precommitment: string;
  hint: string;
  maxFee: bigint;
  maxFeeBps: number;
  rescuer: string;
}
export interface DepositAddressFees {
  maxFee: bigint;
  maxFeeBps: number;
}
/** `SealDepositAddress`'s `Rescue`. `token` is the zero address for ETH. */
export interface DepositRescue {
  token: string;
  to: string;
  fee: bigint;
  nonce: bigint;
  deadline: bigint;
}

const SALT = utf8ToBytes("seal.deposit-address");
const SECP256K1_ORDER =
  0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const coder = AbiCoder.defaultAbiCoder();
const lower = (address: string) => getAddress(address).toLowerCase();

function checkFees(fees: DepositAddressFees) {
  if (fees.maxFee < 0n || fees.maxFee >= 1n << 128n)
    throw new Error("Invalid deposit fee cap");
  if (
    !Number.isSafeInteger(fees.maxFeeBps) ||
    fees.maxFeeBps < 0 ||
    fees.maxFeeBps > DEPOSIT_ADDRESS_MAX_FEE_BPS
  )
    throw new Error("Invalid deposit fee rate");
}

/** The 128-bit deposit nonce of address `index` of `position` under one fee schedule. */
export function depositAddressNonce(
  key: Uint8Array,
  chainId: bigint,
  factory: string,
  position: string,
  fees: DepositAddressFees,
  index: number,
): Uint8Array {
  if (key.length !== 32)
    throw new RangeError("A deposit-address key is 32 bytes");
  if (!Number.isSafeInteger(index) || index < 0 || index >= 2 ** 31)
    throw new RangeError("Invalid deposit-address index");
  checkFees(fees);
  return hkdf(
    sha256,
    key,
    SALT,
    utf8ToBytes(
      `nonce|${chainId}|${lower(factory)}|${positionHex(position)}|${fees.maxFee}|${fees.maxFeeBps}|${index}`,
    ),
    16,
  );
}

/** The rescuer of the address whose deposit nonce is `nonce`. */
export function depositAddressRescuer(
  key: Uint8Array,
  chainId: bigint,
  factory: string,
  nonce: Uint8Array,
) {
  if (nonce.length !== 16) throw new RangeError("A deposit nonce is 16 bytes");
  const wide = BigInt(
    `0x${bytesToHex(
      hkdf(
        sha256,
        key,
        SALT,
        utf8ToBytes(
          `rescuer|${chainId}|${lower(factory)}|d:${bytesToHex(nonce)}`,
        ),
        64,
      ),
    )}`,
  );
  const privateKey = `0x${((wide % (SECP256K1_ORDER - 1n)) + 1n).toString(16).padStart(64, "0")}`;
  return { privateKey, address: computeAddress(privateKey) };
}

/** The implementation every address delegates to: the factory's first CREATE (nonce 1). */
export const depositAddressImplementation = (factory: string) =>
  getCreateAddress({ from: getAddress(factory), nonce: 1 });

function requireIdlePosition(position: string) {
  if (positionOf(position).mode !== "idle")
    throw new Error("A deposit address needs an idle position.");
}

/** Terms already issued by older factories can also name an Aave position. */
function validateStoredTerms(terms: DepositTerms) {
  positionOf(terms.position);
  if (
    !/^0x[\da-f]{64}$/i.test(terms.precommitment) ||
    BigInt(terms.precommitment) === 0n
  )
    throw new Error("Invalid deposit precommitment");
  if (!/^0x[\da-f]{64}$/i.test(terms.hint))
    throw new Error("Invalid deposit hint");
  checkFees(terms);
  if (getAddress(terms.rescuer) === ZeroAddress)
    throw new Error("Missing deposit rescuer");
}

/** Validate terms for a new address. The factory also checks the pool's registry. */
export function validateDepositTerms(terms: DepositTerms) {
  requireIdlePosition(terms.position);
  validateStoredTerms(terms);
}

export const depositTermsTuple = (terms: DepositTerms) => [
  BigInt(terms.position),
  terms.precommitment,
  terms.hint,
  terms.maxFee,
  terms.maxFeeBps,
  getAddress(terms.rescuer),
];

function encodeTerms(terms: DepositTerms) {
  return coder.encode([DEPOSIT_TERMS_TYPE], [depositTermsTuple(terms)]);
}

/** The clone arguments, `abi.encode(terms)` (192 bytes): the factory's `argsOf`. */
export function depositAddressArgs(terms: DepositTerms) {
  validateDepositTerms(terms);
  return encodeTerms(terms);
}

/** OpenZeppelin 5.2 `Clones` initcode with immutable arguments. */
function cloneInitCode(implementation: string, args: string) {
  const length = (args.length - 2) / 2;
  return concat([
    "0x61",
    `0x${(length + 45).toString(16).padStart(4, "0")}`,
    "0x3d81600a3d39f3363d3d373d3d3d363d73",
    getAddress(implementation),
    "0x5af43d82803e903d91602b57fd5bf3",
    args,
  ]);
}

function predictAddress(
  options: { factory: string; implementation?: string },
  args: string,
) {
  const implementation =
    options.implementation ?? depositAddressImplementation(options.factory);
  return getCreate2Address(
    getAddress(options.factory),
    DEPOSIT_ADDRESS_SALT,
    keccak256(cloneInitCode(implementation, args)),
  );
}

/**
 * The terms of a deployed deposit address, read from its runtime code: an OpenZeppelin 5.2 clone
 * of `implementation` whose immutable arguments are `abi.encode(terms)`. Undefined for any other
 * code, such as a clone of another implementation.
 */
export function depositAddressTermsOf(
  code: string,
  implementation: string,
): DepositTerms | undefined {
  const head = concat([
    "0x363d3d373d3d3d363d73",
    getAddress(implementation),
    "0x5af43d82803e903d91602b57fd5bf3",
  ]).toLowerCase();
  const runtime = code.toLowerCase();
  // The arguments are the six words of `DepositTerms`.
  if (!runtime.startsWith(head) || runtime.length !== head.length + 6 * 64)
    return undefined;
  try {
    const [[position, precommitment, hint, maxFee, maxFeeBps, rescuer]] =
      coder.decode([DEPOSIT_TERMS_TYPE], `0x${runtime.slice(head.length)}`);
    return {
      position: positionHex(position as bigint),
      precommitment: precommitment as string,
      hint: hint as string,
      maxFee: maxFee as bigint,
      maxFeeBps: Number(maxFeeBps),
      rescuer: getAddress(rescuer as string),
    };
  } catch {
    return undefined;
  }
}

/** The CREATE2 address with `terms`, deployed or not: the factory's `addressOf`. */
export function depositAddressOf(options: {
  factory: string;
  terms: DepositTerms;
  /** Defaults to the factory's first CREATE. */
  implementation?: string;
}) {
  return predictAddress(options, depositAddressArgs(options.terms));
}

/**
 * The address the factory's `rescue` acts on for `terms`: the CREATE2 address of `abi.encode(terms)`,
 * as `rescue` derives it. It equals `depositAddressOf` for the terms a factory issues now, and also
 * takes the Aave terms of older factories, which `depositAddressOf` refuses. It reads no registry and
 * names no chain, so it holds wherever the factory has this address.
 */
export function depositRescueAddressOf(options: {
  factory: string;
  terms: DepositTerms;
  /** Defaults to the factory's first CREATE. */
  implementation?: string;
}) {
  validateStoredTerms(options.terms);
  return predictAddress(options, encodeTerms(options.terms));
}

/** The largest fee one sweep of `amount` may pay. */
export function depositFeeCap(amount: bigint, fees: DepositAddressFees) {
  const rate = (amount * BigInt(fees.maxFeeBps)) / 10_000n;
  return rate < fees.maxFee ? rate : fees.maxFee;
}

export interface DepositAddress {
  address: string;
  /** The position's token: the only token the address turns into a note (zero for ETH). */
  token: string;
  index: number;
  /** The 128-bit deposit nonce, as 32 hex characters. */
  nonce: string;
  terms: DepositTerms;
  /** The rescuer's address and key. Keep the key on the device; it only signs rescues. */
  rescuer: { address: string; privateKey: string };
}

interface DepositAddressOptions {
  helpers: Pick<StarkHelpers, "accountPk" | "noteSecret" | "precommitment">;
  words: string;
  /** `D`, the deposit-address root key (`wordKeys(words).depositAddressKey`). */
  depositKey: Uint8Array;
  /** `R` (`wordKeys(words).recoveryKey`). */
  recoveryKey: Uint8Array;
  chainId: bigint;
  pool: string;
  factory: string;
  implementation?: string;
  position: string;
  index: number;
  fees: DepositAddressFees;
}

/** Derive a new address for a registered idle position on any chain. */
export function deriveDepositAddress(
  options: DepositAddressOptions,
): DepositAddress {
  requireIdlePosition(options.position);
  return recoverDepositAddress(options);
}

/**
 * Reconstruct an existing address, including one issued by an older factory for an
 * Aave position. Verify it with the original factory before sweeping or rescuing.
 * Use `deriveDepositAddress` for new deposits.
 */
export function recoverDepositAddress(
  options: DepositAddressOptions,
): DepositAddress {
  const { token } = positionOf(options.position);
  const nonce = depositAddressNonce(
    options.depositKey,
    options.chainId,
    options.factory,
    options.position,
    options.fees,
    options.index,
  );
  const n = `0x${bytesToHex(nonce)}`;
  const { helpers, words, chainId, pool } = options;
  const blind = helpers.noteSecret(words, chainId, pool, "deposit.rho", n, 0);
  const rescuer = depositAddressRescuer(
    options.depositKey,
    chainId,
    options.factory,
    nonce,
  );
  const terms: DepositTerms = {
    position: positionHex(options.position),
    precommitment: helpers.precommitment(helpers.accountPk(words), blind),
    hint: depositHint(options.recoveryKey, chainId, pool, nonce),
    maxFee: options.fees.maxFee,
    maxFeeBps: options.fees.maxFeeBps,
    rescuer: rescuer.address,
  };
  validateStoredTerms(terms);
  return {
    address: predictAddress(options, encodeTerms(terms)),
    token,
    index: options.index,
    nonce: bytesToHex(nonce),
    terms,
    rescuer,
  };
}

/** Calldata of `factory.sweep(terms, fee)`: anyone may send it; the fee goes to the sender. */
export function encodeDepositSweep(terms: DepositTerms, fee: bigint) {
  validateStoredTerms(terms);
  return DEPOSIT_ADDRESS_FACTORY.encodeFunctionData("sweep", [
    depositTermsTuple(terms),
    fee,
  ]);
}
export function encodeDepositQuote(terms: DepositTerms) {
  validateStoredTerms(terms);
  return DEPOSIT_ADDRESS_FACTORY.encodeFunctionData("quote", [
    depositTermsTuple(terms),
  ]);
}
export function decodeDepositQuote(data: string) {
  const [account, amount, cap] = DEPOSIT_ADDRESS_FACTORY.decodeFunctionResult(
    "quote",
    data,
  );
  return {
    account: getAddress(account),
    amount: BigInt(amount),
    cap: BigInt(cap),
  };
}

export const DEPOSIT_RESCUE_TYPES = {
  Rescue: [
    { name: "token", type: "address" },
    { name: "to", type: "address" },
    { name: "fee", type: "uint256" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
};
export const depositRescueDomain = (chainId: bigint, account: string) => ({
  name: "SEAL Deposit Address",
  version: "1",
  chainId,
  verifyingContract: getAddress(account),
});
export const depositRescueDigest = (
  chainId: bigint,
  account: string,
  request: DepositRescue,
) =>
  TypedDataEncoder.hash(
    depositRescueDomain(chainId, account),
    DEPOSIT_RESCUE_TYPES,
    request,
  );
/**
 * The rescuer's signature over `request`. `chainId` is the chain the rescue runs on, which may not be
 * the chain that issued the address; `privateKey` is still the rescuer the issuing chain derived.
 */
export function signDepositRescue(
  privateKey: string,
  chainId: bigint,
  account: string,
  request: DepositRescue,
) {
  return Signature.from(
    new SigningKey(privateKey).sign(
      depositRescueDigest(chainId, account, request),
    ),
  ).serialized;
}
export function encodeDepositRescue(
  terms: DepositTerms,
  request: DepositRescue,
  signature: string,
) {
  validateStoredTerms(terms);
  return DEPOSIT_ADDRESS_FACTORY.encodeFunctionData("rescue", [
    depositTermsTuple(terms),
    [
      getAddress(request.token),
      getAddress(request.to),
      request.fee,
      request.nonce,
      request.deadline,
    ],
    signature,
  ]);
}
