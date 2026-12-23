//! The contracts the CLI calls: `SealPool`, its adapters and ERC-20 tokens
//! (seal-pool/packages/contracts/src/contracts/seal).
//!
//! Hand-copied from the hash-based sources until the forge-generated ABI files
//! (`seal-pool/packages/sdk/src/abi/*.json`, #541) replace this file; keep every declaration
//! exactly as the contract declares it.

// The generated constructors take every event field and call argument.
#![allow(clippy::too_many_arguments)]

use alloy::sol;

sol! {
    #[derive(Debug)]
    interface SealPool {
        event PositionRegistered(uint256 indexed positionId, address indexed token, uint256 mode);
        event Deposit(
            uint256 indexed positionId,
            bytes32 indexed commitment,
            uint256 index,
            uint256 amount,
            uint256 shares,
            bytes32 hint
        );
        event RootCommitted(bytes32 indexed root, uint256 leaves);
        event Transact(
            bytes32 indexed nf0,
            bytes32 indexed nf1,
            bytes32 cm0,
            bytes32 cm1,
            bytes32 cm2,
            uint256 firstIndex,
            bytes32 memoHash,
            bytes32 hint
        );
        event Payout(
            uint256 indexed positionId,
            uint256 shares,
            uint256 assets,
            address recipient,
            address relayer,
            uint256 fee
        );
        event Consolidate(bytes32[8] nf, bytes32 cm, uint256 index, bytes32 memoHash, bytes32 hint);

        function deposit(address token, uint256 amount, bytes32 pre, uint256 mode, bytes32 hint)
            external payable returns (bytes32 cm, uint256 shares);
        function commitRoot() external returns (bytes32 root);
        function currentRoot() external view returns (bytes32 root);
        function rootTime(bytes32 root) external view returns (uint256);
        function nextIndex() external view returns (uint256);
        function nullifierSpent(bytes32 nf) external view returns (bool);
        function registered(uint256 id) external view returns (bool);
        function totalShares(uint256 id) external view returns (uint256);
        function aTokenOf(address token) external view returns (address);
        function weth() external view returns (address);
        function positionId(address token, uint256 mode) external view returns (uint256);
        function previewDeposit(address token, uint256 mode, uint256 amount) external view returns (uint256);
        function previewRedeem(uint256 id, uint256 shares) external view returns (uint256);
        function noteCommitment(uint256 id, uint256 shares, bytes32 pre) external view returns (bytes32);
        function transact(
            bytes proof,
            uint256[76] pv,
            address recipient,
            address relayer,
            uint256 fee,
            bytes32 actionHash,
            bytes32 memoHash,
            bytes32 hint,
            uint256 expiry
        ) external;
        function consolidate(
            bytes proof,
            uint256[93] pv,
            address relayer,
            bytes32 memoHash,
            bytes32 hint,
            uint256 expiry
        ) external;
    }

    #[derive(Debug)]
    struct IntentTerms {
        uint256 sellPosition;
        uint128 sellShares;
        uint256 buyPosition;
        uint128 startAmount;
        uint128 endAmount;
        uint64 auctionStart;
        uint64 auctionEnd;
        uint64 expiresAt;
        bytes32 receivePrecommitment;
        bytes32 nonce;
    }

    #[derive(Debug)]
    struct Intent {
        IntentTerms terms;
        bytes proof;
        uint256[76] pv;
        bytes32 memoHash;
        bytes32 hint;
    }

    #[derive(Debug)]
    struct IntentFill {
        bytes32 id;
        address sellToken;
        uint256 sellAmount;
        address buyToken;
        uint256 buyAmount;
        uint256 credit;
    }

    #[derive(Debug)]
    interface IntentAdapter {
        event IntentFilled(
            bytes32 indexed id,
            address indexed solver,
            uint256 sellPosition,
            uint256 buyPosition,
            uint256 sellAmount,
            uint256 credit,
            uint256 fee,
            uint256 shares,
            bytes32 commitment
        );
        function intentHash(IntentTerms terms) external view returns (bytes32);
        function validate(Intent intent) external view returns (bytes32 id, uint256 credit, uint256 buyAmount);
        function fill(Intent[] intents, bytes data) external payable returns (IntentFill[] fills);
    }

    #[derive(Debug)]
    struct RfqLeg {
        bytes proof;
        uint256[76] pv;
        address relayer;
        uint256 fee;
        bytes32 memoHash;
        bytes32 hint;
    }

    #[derive(Debug)]
    struct RfqTerms {
        bytes32 makerNote;
        bytes32 takerNote;
        uint256 deadline;
        bytes32 nonce;
    }

    #[derive(Debug)]
    interface RfqAdapter {
        function pool() external view returns (address);
        event RfqSettled(bytes32 indexed tradeHash, bytes32 makerNote, bytes32 takerNote);
        function tradeHash(bytes32 makerNote, bytes32 takerNote, uint256 deadline, bytes32 nonce)
            external view returns (bytes32);
        function settle(RfqLeg maker, RfqLeg taker, RfqTerms terms) external returns (bytes32 hash);
    }

    #[derive(Debug)]
    interface ConvertAdapter {
        event Converted(
            uint256 indexed fromPosition,
            uint256 indexed toPosition,
            uint256 sharesIn,
            uint256 amount,
            uint256 sharesOut,
            bytes32 commitment
        );
        function convertHash(uint256 toPosition, bytes32 ownerPrecommitment) external view returns (bytes32);
        function convert(
            bytes proof,
            uint256[76] pv,
            address relayer,
            uint256 fee,
            uint256 toPosition,
            bytes32 ownerPrecommitment,
            bytes32 memoHash,
            bytes32 hint,
            uint256 expiry
        ) external returns (bytes32 cm, uint256 shares);
    }

    interface SealDepositAddressFactory {
        struct DepositTerms {
            uint256 position;
            bytes32 precommitment;
            bytes32 hint;
            uint128 maxFee;
            uint16 maxFeeBps;
            address rescuer;
        }

        event Swept(address indexed account, address indexed sweeper, uint256 amount, uint256 fee, bytes32 cm);
        function pool() external view returns (address);
        function implementation() external view returns (address);
        function quote(DepositTerms calldata terms) external view returns (address account, uint256 amount, uint256 cap);
        function sweep(DepositTerms calldata terms, uint256 fee)
            external returns (address account, uint256 amount, bytes32 cm, uint256 shares);
    }

    #[derive(Debug)]
    interface IERC20 {
        event Transfer(address indexed from, address indexed to, uint256 value);
        function transfer(address to, uint256 value) external returns (bool);
        function balanceOf(address owner) external view returns (uint256);
        function allowance(address owner, address spender) external view returns (uint256);
        function approve(address spender, uint256 amount) external returns (bool);
        function decimals() external view returns (uint8);
        function symbol() external view returns (string);
    }
}
