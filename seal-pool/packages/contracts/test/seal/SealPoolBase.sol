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

/// A SealPool over the mock verifier, the real Poseidon1KB16 hasher and a mock Aave pool with
/// two listed reserves (a token and WETH), plus helpers that build public values the way a
/// prover would.
abstract contract SealPoolBase is Test {
    uint256 internal constant RAY = 1e27;
    /// No batch root verifier: these pools test the direct path (batches: SealPoolBatch.t.sol).
    address internal constant NO_BATCH = address(0);
    /// No consolidation verifier (consolidation: SealPoolConsolidate.t.sol).
    IConsolidateVerifier internal constant NO_CONSOLIDATE = IConsolidateVerifier(address(0));

    SealPool internal pool;
    MockTransactVerifier internal verifier;
    MockConsolidateVerifier internal cverifier;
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

    /// Seeds of the nullifiers and commitments handed out by `stmt`.
    uint256 internal nonce = 1;

    function setUp() public virtual {
        hasher = deployCode("Poseidon1KB16.sol:Poseidon1KB16");
        verifier = new MockTransactVerifier();
        cverifier = new MockConsolidateVerifier();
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
            cverifier,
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

    /// The manager lists `(t, mode)` on `p`.
    function list(SealPool p, address t, uint256 mode) internal {
        vm.prank(manager);
        p.registerPosition(t, mode);
    }

    /// A canonical digest (every 32-bit limb < 2^30 < P), never zero.
    function digest(uint256 seed) internal pure returns (bytes32) {
        return bytes32(
            (uint256(keccak256(abi.encode("digest", seed)))
                    & 0x3fffffff3fffffff3fffffff3fffffff3fffffff3fffffff3fffffff3fffffff) | 1
        );
    }

    function idOf(address t, uint256 mode) internal pure returns (uint256) {
        return uint256(uint160(t)) | (mode << 160);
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
    function stmt(uint256 id, uint256 publicOut) internal returns (TransactPV.Statement memory s) {
        s.root = pool.commitRoot();
        s.nullifiers[0] = digest(nonce++);
        s.nullifiers[1] = digest(nonce++);
        s.commitments[0] = digest(nonce++);
        s.commitments[1] = digest(nonce++);
        s.commitments[2] = digest(nonce++);
        s.pubPositionId = publicOut == 0 ? 0 : id;
        s.publicOut = publicOut;
    }

    function ctxOf(address to, address rel, uint256 fee)
        internal
        view
        returns (TransactPV.Ctx memory c)
    {
        c = TransactPV.Ctx(
            to, rel, fee, bytes32(0), keccak256("memo"), bytes32(0), block.timestamp + 1 hours
        );
    }

    function pvOf(TransactPV.Statement memory s, TransactPV.Ctx memory c)
        internal
        view
        returns (uint256[76] memory)
    {
        return TransactPV.encode(s, address(pool), c);
    }

    function send(uint256[76] memory pv, TransactPV.Ctx memory c) internal {
        pool.transact(
            hex"", pv, c.recipient, c.relayer, c.fee, c.actionHash, c.memoHash, c.hint, c.expiry
        );
    }

    /// Prove-and-submit in one: a withdrawal of `publicOut` shares of position `id`.
    function withdraw(uint256 id, uint256 publicOut, address to, address rel, uint256 fee)
        internal
    {
        TransactPV.Ctx memory c = ctxOf(to, rel, fee);
        send(pvOf(stmt(id, publicOut), c), c);
    }
}
