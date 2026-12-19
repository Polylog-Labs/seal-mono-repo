import { en } from "../../shared/i18n/core";
import * as utils from "ethers";

/** Custom errors of the pool, its account state, and the applications the app calls. */
const CONTRACT_ERRORS = [
  "error AccountStateAlreadySpent(uint256 nullifier)",
  "error InvalidAddress()",
  "error InvalidAsset()",
  "error TooManyAssets()",
  "error InvalidTransfer()",
  "error InvalidProof()",
  "error InvalidPayload()",
  "error InvalidRecoveryHash()",
  "error Expired()",
  "error UnknownRoot(uint256 root)",
  "error InvalidDepth(uint256 root, uint256 depth)",
  "error AlreadySpent(uint256 nullifier)",
  "error DuplicateCommitment()",
  "error RefundUnavailable(uint256 nullifier, uint256 availableAt)",
  "error InvalidInput(uint256 index)",
  "error DuplicateWithdrawalAsset(address asset)",
  "error UnregisteredWithdrawalAsset(address asset)",
  "error InvalidWithdrawalShares(address asset,uint256 shares,uint256 available)",
  "error AssetRedemptionFailed(address asset, bytes reason)",
  "error AssetPayoutFailed(address asset, bytes reason)",
  "error MinimumOutputNotMet(address asset, uint256 received, uint256 minimum)",
  "error InsufficientAllowance()",
  "error InvalidSignature()",
  "error CloneArgumentsTooLong()",
  "error Create2EmptyBytecode()",
  "error FailedDeployment()",
  "error InsufficientBalance(uint256 balance,uint256 needed)",
  "error NoReserve(address token)",
  "error NotPool(address caller)",
  "error ReserveInactive(address token)",
  "error ReserveMismatch(address token,address aToken)",
  "error VaultExists(address vault)",
  "error BatchTooLarge(uint256 count)",
  "error BindingMismatch(uint256 expected,uint256 actual)",
  "error CheckpointBindingMismatch(uint256 subject,uint256 ownerTag)",
  "error CheckpointReusedAsInput(uint256 nullifier)",
  "error CollectionCheckpointMismatch(uint256 root)",
  "error CollectionInProgress(bytes32 jobId)",
  "error CollectionStepNotInManifest(uint32 index)",
  "error CollectionStepOutOfOrder(uint32 expected,uint32 first)",
  "error ContextMismatch(uint256 expected,uint256 actual)",
  "error DebitMismatch(uint256 slot)",
  "error DisabledInputNotEmpty(uint256 slot)",
  "error ExecutorMismatch(address executor,address caller)",
  "error FeeAssetNotWithdrawn(address feeAsset)",
  "error InvalidCheckpointFlags(uint256 initialization,uint256 kind)",
  "error InvalidCollectionTerms()",
  "error InvalidExpiration(uint256 expiration)",
  "error InvalidFeeTerms(address feeAsset,uint256 fee,address executor)",
  "error InvalidInputKind(uint256 slot,uint256 kind)",
  "error InvalidPoolManager()",
  "error InvalidRecipient(address recipient)",
  "error InvalidSponsorFee(uint256 shares,uint256 minAssets)",
  "error InvalidToken(address token)",
  "error InvalidWithdrawalSlot(uint256 slot)",
  "error MinimumOnEmptySlot(uint256 slot)",
  "error MinimumOutputNotMet()",
  "error MissingActionHash()",
  "error MissingPayloadHash()",
  "error MissingPendingNote()",
  "error MissingRecoveryHash()",
  "error NewChainHasRoot(uint256 root,uint256 depth)",
  "error NoCode(address target)",
  "error NoInputs()",
  "error NoWithdrawal()",
  "error NonCanonicalField(uint256 value)",
  "error NotPoolManager(address caller)",
  "error PayloadHashMismatch(uint256 expected,uint256 actual)",
  "error PositionMismatch(address source,address destination)",
  "error ScopeMismatch(uint256 expected,uint256 actual)",
  "error SharesOutOfRange(uint256 shares,uint256 limit)",
  "error UnexpectedFeeNote(uint256 feeCommitment)",
  "error UnexpectedPayment()",
  "error UnexpectedRefundPayload(uint256 refundPayloadHash)",
  "error UnexpectedWithdrawal(uint256 slot)",
  "error UnknownPosition(address position)",
  "error UnsupportedBinding(uint256 kind)",
  "error UnsupportedRoute(uint8 operation,uint64 profile)",
  "error ZeroAmount()",
  "error ZeroNode()",
  // Intents, sponsored deposits, ETH and RFQ settlement.
  "error Unauthorized()",
  "error ExtraWithdrawalSlot(uint256 slot)",
  "error InsufficientWithdrawal(uint256 received,uint256 required)",
  "error InvalidPrecommitment(uint256 precommitment)",
  "error IdlePositionRequired(uint256 position)",
  "error InvalidWithdrawalAsset(uint256 raw)",
  "error InexactPull(uint256 received)",
  "error InvalidPermitLength(uint256 length)",
  "error UnexpectedEth()",
  "error AuctionEndsBeforeStart()",
  "error AuctionOutlastsIntent()",
  "error CancelExpired()",
  "error IntentClosed(bytes32 id)",
  "error IntentExpired(bytes32 id)",
  "error InvalidCancelSignature()",
  "error ProofExpiresFirst()",
  "error RisingAuction()",
  "error SamePosition()",
  "error SellSlotMismatch()",
  "error ZeroCancelAuthority()",
  "error ZeroFloor()",
  "error ZeroSellShares()",
  "error DepositExpired()",
  "error FeeNotBelowAmount()",
  "error InexactFee(uint256 received)",
  "error InvalidNonce()",
  "error ResidualBalance()",
  "error InvalidExecutor()",
  "error InvalidExitRecipient(address recipient)",
  "error InvalidWithdrawalRecipient()",
  "error NotWeth(address position)",
  "error UnauthorizedSubmitter()",
  "error ZeroDeposit()",
  "error ZeroMinimum()",
  "error SameNote()",
  "error TradeExpired()",
  "error ZeroNote()",
];
const poolErrors = new utils.Interface(CONTRACT_ERRORS);
/** RPCs wrap revert bytes differently. Inspect only error fields, never calldata. */
export function contractError(
  error: unknown,
): ReturnType<typeof poolErrors.parseError> | undefined {
  const visited = new Set<unknown>();
  function read(
    value: unknown,
    depth: number,
  ): ReturnType<typeof poolErrors.parseError> | undefined {
    if (!value || depth > 6 || visited.has(value)) return;
    visited.add(value);
    if (typeof value === "string") {
      if (/^0x[\da-f]{8,4096}$/i.test(value)) {
        try {
          return poolErrors.parseError(value);
        } catch {
          return;
        }
      }
      if (value.length < 262144 && value.startsWith("{")) {
        try {
          return read(JSON.parse(value).error, depth + 1);
        } catch {
          return;
        }
      }
      return;
    }
    if (typeof value !== "object") return;
    const fields = value as Record<string, unknown>;
    for (const key of ["data", "error", "originalError", "cause", "body"]) {
      const parsed = read(fields[key], depth + 1);
      if (parsed) return parsed;
    }
  }
  return read(error, 0);
}
export function contractErrorText(error: unknown): string | undefined {
  const parsed = contractError(error);
  if (!parsed) return;
  const messages: Record<string, string> = {
    InvalidProof: en(
      "The verifier rejected this proof (InvalidProof). Reload SEAL and generate a new proof. Your saved notes are preserved.",
    ),
    ContextMismatch: en(
      "The proof does not match the submitted transaction details or this network (ContextMismatch). Generate a new proof for this network and submission method.",
    ),
    ScopeMismatch: en(
      "The proof was made for another SEAL deployment (ScopeMismatch). Refresh SEAL and generate a new proof.",
    ),
    PayloadHashMismatch: en(
      "The private transfer does not match the proof (PayloadHashMismatch). Generate the transfer again.",
    ),
    UnknownPosition: en(
      "This asset is not listed in the pool (UnknownPosition). Refresh SEAL and choose a listed asset.",
    ),
    MissingRecoveryHash: en(
      "The request is missing its recovery hint (MissingRecoveryHash). Refresh SEAL and try again.",
    ),
    InvalidPayload: en(
      "The private transfer does not match the proof (InvalidPayload). Generate the transfer again.",
    ),
    UnknownRoot: en(
      "The proof uses an account state that is no longer recognized (UnknownRoot). Refresh your account and generate a new proof.",
    ),
    InvalidDepth: en(
      "The proof's account tree does not match the contract (InvalidDepth). Refresh your account and generate a new proof.",
    ),
    AlreadySpent: en(
      "An input note was already spent (AlreadySpent). Restore your latest account file in Settings before spending.",
    ),
    Expired: en(
      "The proof's submission deadline passed (Expired). Review the transfer and generate a new proof.",
    ),
    ExecutorMismatch: en(
      "The submitting wallet does not match this proof (ExecutorMismatch). Use the wallet or intent service selected before proving.",
    ),
    ERC4626ExceededMaxDeposit: en(
      "The asset's deposit capacity changed. Refresh the account and review the available deposit limit before trying again.",
    ),
    InsufficientAllowance: en(
      "The adapter's token allowance is too low (InsufficientAllowance). Approve the token or sign a new permit, then try again.",
    ),
    InsufficientWithdrawal: en(
      "The note would pay less than the order needs after fees (InsufficientWithdrawal). Nothing was spent. Review the order again.",
    ),
    InvalidSignature: en(
      "The signature does not match this account (InvalidSignature). Sign the request again.",
    ),
  };
  return (
    messages[parsed.name] ||
    en`The contract rejected this request (${parsed.name}). Refresh your account before trying again.`
  );
}
