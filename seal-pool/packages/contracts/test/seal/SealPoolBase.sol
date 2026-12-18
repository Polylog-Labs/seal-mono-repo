// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { Test } from "forge-std/Test.sol";
import { SealPool, IWETH } from "../../src/contracts/seal/pool/SealPool.sol";
import { IAaveV3 } from "../../src/contracts/seal/pool/IAaveV3.sol";
import { IConsolidateVerifier } from "../../src/contracts/seal/verifiers/IConsolidateVerifier.sol";
import { TransactPV } from "../../src/contracts/seal/verifiers/TransactPV.sol";
import { MockTransactVerifier } from "./mocks/MockTransactVerifier.sol";
import { MockConsolidateVerifier } from "./mocks/MockConsolidateVerifier.sol";
import { MockAavePool, MockAToken } from "./mocks/MockAave.sol";
import { MockERC20, MockWETH } from "./mocks/MockERC20.sol";

/// @dev Pool fixtures use the production Poseidon hasher, mock verifiers and two mock Aave reserves.
abstract contract SealPoolBase is Test {
    uint256 internal constant RAY = 1e27;
    /// Direct-path tests disable batch settlement.
    address internal constant NO_BATCH = address(0);
    /// Deployments without a consolidation verifier disable consolidation.
    IConsolidateVerifier internal constant NO_CONSOLIDATE = IConsolidateVerifier(address(0));

    SealPool internal pool;
    MockTransactVerifier internal verifier;
    MockConsolidateVerifier internal consolidationVerifier;
    MockAavePool internal aave;
    MockERC20 internal token;
    MockAToken internal aToken;
    MockWETH internal weth;
    MockAToken internal aWeth;
    address internal hasher;

    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    address internal recipient = makeAddr("recipient");
    address internal relayer = makeAddr("relayer");
    address internal manager = makeAddr("manager");

    /// Seed for fresh commitments and nullifiers.
    uint256 internal nonce = 1;

    function setUp() public virtual {
        hasher = deployCode("Poseidon1KB16.sol:Poseidon1KB16");
        verifier = new MockTransactVerifier();
        consolidationVerifier = new MockConsolidateVerifier();
        aave = new MockAavePool();
        token = new MockERC20();
        aToken = MockAToken(aave.listReserve(address(token)));
        weth = new MockWETH();
        aWeth = MockAToken(aave.listReserve(address(weth)));
        pool = new SealPool(
            verifier,
            hasher,
            IAaveV3(address(aave)),
            IWETH(address(weth)),
            NO_BATCH,
            consolidationVerifier,
            manager
        );
        list(pool, address(0), 0);
        list(pool, address(0), 1);
        list(pool, address(token), 0);
        list(pool, address(token), 1);
        vm.deal(alice, 100 ether);
        vm.deal(bob, 100 ether);
        token.mint(alice, 1e30);
        token.mint(bob, 1e30);
        vm.prank(alice);
        token.approve(address(pool), type(uint256).max);
        vm.prank(bob);
        token.approve(address(pool), type(uint256).max);
    }

    /// Register a position as the pool manager.
    function list(SealPool targetPool, address asset, uint256 mode) internal {
        vm.prank(manager);
        targetPool.registerPosition(asset, mode);
    }

    /// A canonical digest (every 32-bit limb < 2^30 < P), never zero.
    function digest(uint256 seed) internal pure returns (bytes32) {
        return bytes32(
            (uint256(keccak256(abi.encode("digest", seed)))
                    & 0x3fffffff3fffffff3fffffff3fffffff3fffffff3fffffff3fffffff3fffffff) | 1
        );
    }

    function idOf(address asset, uint256 mode) internal pure returns (uint256) {
        return uint256(uint160(asset)) | (mode << 160);
    }

    function depositEth(address from, uint256 amount) internal returns (uint256 shares) {
        vm.prank(from);
        (, shares) =
            pool.deposit{ value: amount }(address(0), amount, digest(nonce++), 0, bytes32(0));
    }

    function depositToken(address from, uint256 amount, uint256 mode)
        internal
        returns (uint256 shares)
    {
        vm.prank(from);
        (, shares) = pool.deposit(address(token), amount, digest(nonce++), mode, bytes32(0));
    }

    /// Fresh nullifiers and output commitments against the committed current root.
    function newStatement(uint256 id, uint256 publicOut) internal returns (TransactPV.Statement memory statement) {
        statement.root = pool.commitRoot();
        statement.nullifiers[0] = digest(nonce++);
        statement.nullifiers[1] = digest(nonce++);
        statement.commitments[0] = digest(nonce++);
        statement.commitments[1] = digest(nonce++);
        statement.commitments[2] = digest(nonce++);
        statement.pubPositionId = publicOut == 0 ? 0 : id;
        statement.publicOut = publicOut;
    }

    function spendContext(address to, address feeRecipient, uint256 fee)
        internal
        view
        returns (TransactPV.Ctx memory context)
    {
        context = TransactPV.Ctx(
            to, feeRecipient, fee, bytes32(0), keccak256("memo"), bytes32(0), block.timestamp + 1 hours
        );
    }

    function encodeStatement(TransactPV.Statement memory statement, TransactPV.Ctx memory context)
        internal
        view
        returns (uint256[76] memory)
    {
        return TransactPV.encode(statement, address(pool), context);
    }

    /// Read a nullifier from in-memory public values. The production decoder takes calldata.
    function nullifierAt(uint256[76] memory values, uint256 index) internal pure returns (bytes32) {
        uint256 word;
        for (uint256 i; i < TransactPV.DIGEST; ++i) {
            word = (word << 32) | values[TransactPV.NF + TransactPV.DIGEST * index + i];
        }
        return bytes32(word);
    }

    function send(uint256[76] memory values, TransactPV.Ctx memory context) internal {
        pool.transact(
            hex"",
            values,
            context.recipient,
            context.relayer,
            context.fee,
            context.actionHash,
            context.memoHash,
            context.hint,
            context.expiry
        );
    }

    /// Submit a withdrawal for the specified shares and fee.
    function withdraw(uint256 id, uint256 publicOut, address to, address feeRecipient, uint256 fee)
        internal
    {
        TransactPV.Ctx memory context = spendContext(to, feeRecipient, fee);
        send(encodeStatement(newStatement(id, publicOut), context), context);
    }
}
