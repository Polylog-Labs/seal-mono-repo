//! The contract errors a simulated revert may be reported by: every custom error of the pool, its
//! vault factory and vaults, and the adapters the relayer submits to, as their canonical
//! signatures. A revert is reported by its error's name only; its arguments, arbitrary revert bytes
//! and provider text are never exposed.

use std::{collections::HashMap, sync::LazyLock};

use alloy::primitives::keccak256;

/// Canonical signatures: enums are `uint8`, contracts and interfaces `address`.
const SIGNATURES: &[&str] = &[
    // Pool and adapter errors recognized by the relayer.
    "InvalidPoolManager()",
    "NoCode(address)",
    "NotPoolManager(address)",
    "ExecutorMismatch(address,address)",
    "InvalidToken(address)",
    "UnknownPosition(address)",
    "PositionMismatch(address,address)",
    "MissingRecoveryHash()",
    "ZeroAmount()",
    "NonCanonicalField(uint256)",
    "SharesOutOfRange(uint256,uint256)",
    "InvalidRecipient(address)",
    "InvalidFeeTerms(address,uint256,address)",
    "MissingActionHash()",
    "InvalidSponsorFee(uint256,uint256)",
    "InvalidProof()",
    "UnsupportedRoute(uint8,uint64)",
    "ScopeMismatch(uint256,uint256)",
    "ContextMismatch(uint256,uint256)",
    "Expired()",
    "InvalidExpiration(uint256)",
    "BindingMismatch(uint256,uint256)",
    "UnsupportedBinding(uint256)",
    "CheckpointBindingMismatch(uint256,uint256)",
    "InvalidCheckpointFlags(uint256,uint256)",
    "NewChainHasRoot(uint256,uint256)",
    "CollectionCheckpointMismatch(uint256)",
    "DisabledInputNotEmpty(uint256)",
    "InvalidInputKind(uint256,uint256)",
    "CheckpointReusedAsInput(uint256)",
    "NoInputs()",
    "MissingPendingNote()",
    "MissingPayloadHash()",
    "UnexpectedRefundPayload(uint256)",
    "UnexpectedPayment()",
    "UnexpectedFeeNote(uint256)",
    "UnexpectedWithdrawal(uint256)",
    "PayloadHashMismatch(uint256,uint256)",
    "InvalidWithdrawalSlot(uint256)",
    "MinimumOnEmptySlot(uint256)",
    "DuplicateWithdrawalAsset(address)",
    "NoWithdrawal()",
    "FeeAssetNotWithdrawn(address)",
    "DebitMismatch(uint256)",
    "AlreadySpent(uint256)",
    "DuplicateCommitment()",
    "UnknownRoot(uint256)",
    "InvalidDepth(uint256,uint256)",
    "RefundUnavailable(uint256,uint256)",
    "BatchTooLarge(uint256)",
    "ZeroNode()",
    "MinimumOutputNotMet()",
    "InvalidTransfer()",
    "InvalidCollectionTerms()",
    "CollectionStepOutOfOrder(uint32,uint32)",
    "CollectionStepNotInManifest(uint32)",
    "CollectionInProgress(bytes32)",
    // The vault factory's listing errors and the vaults.
    "NotPool(address)",
    "NoReserve(address)",
    "ReserveMismatch(address,address)",
    "ReserveInactive(address)",
    "VaultExists(address)",
    "InvalidReserve()",
    "InexactAssetTransfer()",
    "ZeroShares()",
    "NotAClone()",
    // `IntentAdapter` and `SealRouteSolver`.
    "InvalidPool()",
    "Unauthorized()",
    "EmptyFill()",
    "IntentExpired(bytes32)",
    "ZeroSellShares()",
    "ZeroFloor()",
    "RisingAuction()",
    "AuctionEndsBeforeStart()",
    "AuctionOutlastsIntent()",
    "SamePosition()",
    "BadBuyPosition()",
    "ZeroPrecommitment()",
    "SellMismatch()",
    "ContextMismatch()",
    "NullifierSpent()",
    "UnknownRoot()",
    "NonCanonicalLimb(uint256)",
    "NothingWithdrawn()",
    "Underpaid(uint256,uint256)",
    "TokenCallFailed()",
    "EthTransferFailed()",
    "NoCode()",
    "Reentrancy()",
    "FeeAboveMaximum(uint16)",
    "NoPendingFee()",
    "FeeNotReady(uint64)",
    "InvalidAdapter()",
    "RefusedSelector(uint256,bytes4)",
    "InvalidAllowance(uint256)",
    "RouteFailed(uint256,bytes)",
    // `SealDepositAdapter`, `SealEth` and `SealRfqAdapter`.
    "InvalidSignature()",
    "InvalidWithdrawalAsset(uint256)",
    "InsufficientWithdrawal(uint256,uint256)",
    "FeeRateTooHigh(uint256)",
    "InvalidPermitLength(uint256)",
    "InsufficientAllowance()",
    "InexactPull(uint256)",
    "UnexpectedEth()",
    "FeeNotBelowAmount()",
    "DepositExpired()",
    "InvalidNonce()",
    "InexactFee(uint256)",
    "ResidualBalance()",
    "InvalidWeth()",
    "ZeroDeposit()",
    "NotWeth(address)",
    "InvalidExitRecipient(address)",
    "ZeroMinimum()",
    "InvalidWithdrawalRecipient()",
    "InvalidExecutor()",
    "UnauthorizedSubmitter()",
    "ZeroNote()",
    "SameNote()",
    "TradeExpired()",
    // `SealDepositAddressFactory` and `SealDepositAddress` (`InvalidPool` and `FeeRateTooHigh` are
    // listed above).
    "InvalidPrecommitment()",
    "MissingRescuer()",
    "NotFactory(address)",
    "NotADepositAddress()",
    "NothingToSweep()",
    "FeeNotBelowAmount(uint256,uint256)",
    "FeeAboveCap(uint256,uint256)",
    "ResidualBalance(uint256)",
    "NotAnEthAddress()",
    "RescueExpired()",
    "BoundToken(address)",
    "NothingToRescue()",
    "BoundBalanceChanged()",
    "EthTransferFailed(address)",
    // `DepositAdapter`, and the factory's errors not listed above (`InvalidSignature`,
    // `InvalidNonce`, `DepositExpired`, `InvalidPermitLength`, `InexactPull`, `InexactFee`,
    // `InsufficientAllowance` and `FeeNotBelowAmount()` are listed above).
    "EthUnsupported()",
    "BadPosition()",
    "FeeAboveCap()",
    "TooFewShares(uint256)",
    "IdlePositionRequired(uint256)",
    "PositionNotRegistered(uint256)",
    "DeployFailed()",
    // OpenZeppelin errors a token, a vault or the reentrancy guard may raise.
    "ReentrancyGuardReentrantCall()",
    "SafeERC20FailedOperation(address)",
    "ERC20InsufficientBalance(address,uint256,uint256)",
    "ERC20InsufficientAllowance(address,uint256,uint256)",
    "ECDSAInvalidSignature()",
    "ECDSAInvalidSignatureLength(uint256)",
    "ECDSAInvalidSignatureS(bytes32)",
];

static NAMES: LazyLock<HashMap<[u8; 4], &'static str>> = LazyLock::new(|| {
    SIGNATURES
        .iter()
        .map(|signature| {
            let selector = keccak256(signature.as_bytes())[..4]
                .try_into()
                .expect("four bytes");
            let name = &signature[..signature.find('(').expect("signature")];
            (selector, name)
        })
        .collect()
});

/// The name of the known error whose selector starts `data` (hex, `0x`-prefixed), else
/// `ContractReverted`.
pub fn name(data: Option<&str>) -> &'static str {
    data.and_then(|data| data.strip_prefix("0x").or(Some(data)))
        .and_then(|data| data.get(..8))
        .and_then(|selector| hex::decode(selector).ok())
        .and_then(|selector| <[u8; 4]>::try_from(selector).ok())
        .and_then(|selector| NAMES.get(&selector).copied())
        .unwrap_or("ContractReverted")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Each error has one entry, and no two share a selector.
    #[test]
    fn every_error_is_listed_once_with_its_own_selector() {
        let mut signatures = SIGNATURES.to_vec();
        signatures.sort_unstable();
        signatures.dedup();
        assert_eq!(signatures.len(), SIGNATURES.len());
        assert_eq!(NAMES.len(), SIGNATURES.len());
    }

    /// Selectors as `cast sig` gives them for the deployed contracts' errors.
    #[test]
    fn reverts_are_named_by_their_selector() {
        for (selector, name) in [
            ("0x09bde339", "InvalidProof"),
            ("0x8baa579f", "InvalidSignature"),
            ("0x82b42900", "Unauthorized"),
        ] {
            assert_eq!(super::name(Some(selector)), name);
        }
        for signature in [
            "ContextMismatch(uint256,uint256)",
            "ScopeMismatch(uint256,uint256)",
            "AlreadySpent(uint256)",
            "UnknownRoot(uint256)",
            "NullifierSpent()",
            "Underpaid(uint256,uint256)",
            "InsufficientWithdrawal(uint256,uint256)",
            "NotPool(address)",
            "NoReserve(address)",
            "ReserveMismatch(address,address)",
            "ReserveInactive(address)",
            "VaultExists(address)",
            "RouteFailed(uint256,bytes)",
        ] {
            let selector = format!("0x{}", hex::encode(&keccak256(signature)[..4]));
            let data = format!("{selector}{}", "00".repeat(64));
            assert_eq!(
                super::name(Some(&data)),
                &signature[..signature.find('(').unwrap()]
            );
        }
        // Removed errors and unknown data are not named.
        for gone in [
            "InvalidContext()",
            "FeeExceeded()",
            "LimitExceeded()",
            "InsufficientOutput()",
            "CancelExpired()",
            "InvalidCancelSignature()",
            "IntentClosed(bytes32)",
        ] {
            let selector = format!("0x{}", hex::encode(&keccak256(gone)[..4]));
            assert_eq!(super::name(Some(&selector)), "ContractReverted");
        }
        assert_eq!(super::name(None), "ContractReverted");
        assert_eq!(super::name(Some("0x12")), "ContractReverted");
        assert_eq!(super::name(Some("0xzzzzzzzz")), "ContractReverted");
    }
}
