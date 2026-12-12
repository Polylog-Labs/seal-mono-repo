/**
 * Sponsored deposits through `DepositAdapter` (docs/hash-based/SPEC.md §4.8): the owner of public
 * tokens signs a `DepositRequest` (EIP-712, domain "Seal Deposit" version "1"), and a relayer
 * submits it, pays the gas, and takes a fee of at most `maxFee` in the deposited token. The note is
 * `noteCommitment(position, shares, precommitment)`; the request carries the deposit `hint`, so the
 * words find the note again (§4.13). ERC-20 positions only. The contract is the reference:
 * `depositDigest` here must equal its `depositDigest`.
 */
import { TypedDataEncoder, getAddress, type Signer } from "ethers";

export const DEPOSIT_FIELDS = [
  { name: "owner", type: "address" },
  { name: "position", type: "uint256" },
  { name: "amount", type: "uint256" },
  { name: "precommitment", type: "bytes32" },
  { name: "minShares", type: "uint256" },
  { name: "memoHash", type: "bytes32" },
  { name: "hint", type: "bytes32" },
  { name: "executor", type: "address" },
  { name: "maxFee", type: "uint256" },
  { name: "nonce", type: "uint256" },
  { name: "deadline", type: "uint256" },
];
export const PERMIT_FIELDS = [
  { name: "owner", type: "address" },
  { name: "spender", type: "address" },
  { name: "value", type: "uint256" },
  { name: "nonce", type: "uint256" },
  { name: "deadline", type: "uint256" },
];

/** What the owner signs. Integers are decimal strings: the form a relayer accepts. */
export interface DepositRequest {
  owner: string;
  /** `token | mode << 160`, 32 bytes of hex. */
  position: string;
  amount: string;
  precommitment: string;
  minShares: string;
  memoHash: string;
  hint: string;
  executor: string;
  maxFee: string;
  nonce: string;
  deadline: string;
}
/** The `name` and `version` of a token's ERC-2612 domain. */
export interface PermitMetadata {
  name: string;
  version: string;
}
type TypedDataSigner = Pick<Signer, "signTypedData">;

export function depositDomain(chainId: number | bigint, adapter: string) {
  return {
    name: "Seal Deposit",
    version: "1",
    chainId,
    verifyingContract: getAddress(adapter),
  };
}
export function permitDomain(
  chainId: number | bigint,
  token: string,
  metadata: PermitMetadata,
) {
  return { ...metadata, chainId, verifyingContract: getAddress(token) };
}
const TYPES = { DepositRequest: DEPOSIT_FIELDS };

/** The EIP-712 digest of a request, equal to the adapter's `depositDigest`. */
export function depositDigest(
  chainId: number | bigint,
  adapter: string,
  request: DepositRequest,
) {
  return TypedDataEncoder.hash(depositDomain(chainId, adapter), TYPES, request);
}
/** The owner's authorization of exactly this deposit by exactly this executor. */
export function signDeposit(
  signer: TypedDataSigner,
  chainId: number | bigint,
  adapter: string,
  request: DepositRequest,
) {
  return signer.signTypedData(depositDomain(chainId, adapter), TYPES, request);
}
/** The ABI value of a request for `DepositAdapter.deposit` / `depositDigest`. */
export function depositRequestTuple(r: DepositRequest) {
  return [
    getAddress(r.owner),
    BigInt(r.position),
    BigInt(r.amount),
    r.precommitment,
    BigInt(r.minShares),
    r.memoHash,
    r.hint,
    getAddress(r.executor),
    BigInt(r.maxFee),
    BigInt(r.nonce),
    BigInt(r.deadline),
  ];
}
/**
 * The ERC-2612 permit the adapter submits with a request: `amount` to the adapter, expiring with
 * the request. `permitNonce` is the token's `nonces(owner)`, not the adapter's.
 */
export function signDepositPermit(
  signer: TypedDataSigner,
  chainId: number | bigint,
  adapter: string,
  token: string,
  metadata: PermitMetadata,
  request: DepositRequest,
  permitNonce: bigint,
) {
  return signer.signTypedData(
    permitDomain(chainId, token, metadata),
    { Permit: PERMIT_FIELDS },
    {
      owner: request.owner,
      spender: getAddress(adapter),
      value: request.amount,
      nonce: permitNonce,
      deadline: request.deadline,
    },
  );
}
