// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { console } from "forge-std/Test.sol";
import { SealPoolBase } from "./SealPoolBase.sol";
import { SealPool } from "../../src/contracts/seal/pool/SealPool.sol";
import { DepositAdapter, DepositRequest } from "../../src/contracts/seal/adapters/DepositAdapter.sol";
import { MockPermitERC20, FeeOnTransferToken } from "./mocks/MockERC20.sol";

/// Sponsored deposits (docs/SPEC.md §4.8): the owner signs with vm.sign, the relayer submits.
contract DepositAdapterTest is SealPoolBase {
    uint256 internal constant OWNER_KEY = 0xA11CE;
    uint256 internal constant OTHER_KEY = 0xB0B;
    uint256 internal constant AMOUNT = 1000e18;
    uint256 internal constant MAX_FEE = 5e18;
    uint256 internal constant FEE = 3e18;
    /// The group order n; `n - s` is the high-s twin of a signature.
    uint256 internal constant N =
        0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;

    DepositAdapter internal adapter;
    MockPermitERC20 internal ptoken;
    address internal owner;

    event SponsoredDeposit(
        address indexed owner,
        uint256 indexed position,
        address indexed executor,
        uint256 amount,
        uint256 fee,
        uint256 shares,
        bytes32 commitment,
        bytes32 memoHash
    );

    function setUp() public override {
        super.setUp();
        vm.warp(1_000_000);
        adapter = new DepositAdapter(pool);
        ptoken = new MockPermitERC20();
        aave.listReserve(address(ptoken));
        list(pool, address(ptoken), 0);
        list(pool, address(ptoken), 1);
        owner = vm.addr(OWNER_KEY);
        ptoken.mint(owner, 100 * AMOUNT);
    }

    // ------------------------------------------------------------------ helpers

    function request(uint256 mode) internal returns (DepositRequest memory r) {
        r.owner = owner;
        r.position = idOf(address(ptoken), mode);
        r.amount = AMOUNT;
        r.precommitment = digest(nonce++);
        r.hint = keccak256(abi.encode("deposit hint", nonce));
        r.memoHash = keccak256(abi.encode("deposit memo", nonce));
        r.executor = relayer;
        r.maxFee = MAX_FEE;
        r.nonce = adapter.nonces(owner);
        r.deadline = block.timestamp + 600;
    }

    function sign(uint256 key, bytes32 d) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, d);
        return abi.encodePacked(r, s, v);
    }

    function sigOf(DepositRequest memory r) internal view returns (bytes memory) {
        return sign(OWNER_KEY, adapter.depositDigest(r));
    }

    function permitOf(DepositRequest memory r) internal view returns (bytes memory) {
        bytes32 h = keccak256(
            abi.encode(
                ptoken.PERMIT_TYPEHASH(),
                r.owner,
                address(adapter),
                r.amount,
                ptoken.nonces(r.owner),
                r.deadline
            )
        );
        return
            sign(OWNER_KEY, keccak256(abi.encodePacked("\x19\x01", ptoken.DOMAIN_SEPARATOR(), h)));
    }

    function submit(DepositRequest memory r, uint256 fee, bytes memory sig, bytes memory permit)
        internal
        returns (bytes32 cm, uint256 shares)
    {
        vm.prank(relayer);
        (cm, shares) = adapter.deposit(r, fee, sig, permit);
    }

    function expectRevertSubmit(DepositRequest memory r, bytes memory sig, bytes4 err) internal {
        bytes memory permit = permitOf(r);
        vm.prank(relayer);
        vm.expectRevert(err);
        adapter.deposit(r, FEE, sig, permit);
    }

    // ------------------------------------------------------------------ success

    function test_permitPath() public {
        DepositRequest memory r = request(0);
        uint256 ownerBefore = ptoken.balanceOf(owner);
        uint256 leaves = pool.nextIndex();
        bytes32 want = pool.noteCommitment(r.position, AMOUNT - FEE, r.precommitment);
        vm.expectEmit(address(pool));
        emit SealPool.Deposit(r.position, want, leaves, AMOUNT - FEE, AMOUNT - FEE, r.hint);
        vm.expectEmit(true, true, true, true, address(adapter));
        emit SponsoredDeposit(
            owner, r.position, relayer, AMOUNT, FEE, AMOUNT - FEE, want, r.memoHash
        );
        (bytes32 cm, uint256 shares) = submit(r, FEE, sigOf(r), permitOf(r));
        assertEq(cm, want, "note commitment");
        assertEq(shares, AMOUNT - FEE, "idle shares are token units");
        assertEq(pool.nextIndex(), leaves + 1, "one leaf");
        assertEq(pool.totalShares(r.position), AMOUNT - FEE);
        assertEq(ptoken.balanceOf(owner), ownerBefore - AMOUNT, "owner debited amount");
        assertEq(ptoken.balanceOf(relayer), FEE, "relayer paid fee");
        assertEq(ptoken.balanceOf(address(pool)), AMOUNT - FEE, "pool holds net");
        _assertClean();
        assertEq(adapter.nonces(owner), 1, "nonce used");
    }

    function test_approvalPath() public {
        vm.prank(owner);
        ptoken.approve(address(adapter), type(uint256).max);
        DepositRequest memory r = request(0);
        (bytes32 cm,) = submit(r, FEE, sigOf(r), "");
        assertEq(cm, pool.noteCommitment(r.position, AMOUNT - FEE, r.precommitment));
        assertEq(ptoken.balanceOf(relayer), FEE);
        _assertClean();
    }

    function test_zeroFee() public {
        DepositRequest memory r = request(0);
        (, uint256 shares) = submit(r, 0, sigOf(r), permitOf(r));
        assertEq(shares, AMOUNT);
        assertEq(ptoken.balanceOf(relayer), 0);
        _assertClean();
    }

    function test_aavePosition() public {
        DepositRequest memory r = request(1);
        r.minShares = (AMOUNT - FEE) * 1e6 / 2; // the rate's floor the owner accepts
        (bytes32 cm, uint256 shares) = submit(r, FEE, sigOf(r), permitOf(r));
        assertEq(shares, (AMOUNT - FEE) * 1e6, "first Aave deposit: 10^6 virtual shares");
        assertEq(cm, pool.noteCommitment(r.position, shares, r.precommitment));
        _assertClean();
    }

    /// A permit submitted first by someone else (it is public once broadcast) does not block the
    /// deposit: the failed permit is ignored and the allowance decides.
    function test_frontRunPermit() public {
        DepositRequest memory r = request(0);
        bytes memory p = permitOf(r);
        (bytes32 pr, bytes32 ps) = (bytes32(_slice(p, 0)), bytes32(_slice(p, 32)));
        ptoken.permit(owner, address(adapter), AMOUNT, r.deadline, uint8(p[64]), pr, ps);
        submit(r, FEE, sigOf(r), p);
        _assertClean();
    }

    function test_cancel() public {
        DepositRequest memory r = request(0);
        bytes memory sig = sigOf(r);
        vm.prank(owner);
        adapter.cancel();
        expectRevertSubmit(r, sig, DepositAdapter.InvalidNonce.selector);
    }

    // ------------------------------------------------------------------ rejections

    function test_wrongSigner() public {
        DepositRequest memory r = request(0);
        expectRevertSubmit(
            r, sign(OTHER_KEY, adapter.depositDigest(r)), DepositAdapter.InvalidSignature.selector
        );
    }

    function test_tamperedField() public {
        DepositRequest memory r = request(0);
        bytes memory sig = sigOf(r);
        r.precommitment = digest(999);
        expectRevertSubmit(r, sig, DepositAdapter.InvalidSignature.selector);
    }

    function test_hint_is_signed() public {
        DepositRequest memory r = request(0);
        bytes memory sig = sigOf(r);
        r.hint = bytes32(0);
        expectRevertSubmit(r, sig, DepositAdapter.InvalidSignature.selector);
    }

    function test_replayedNonce() public {
        DepositRequest memory r = request(0);
        bytes memory sig = sigOf(r);
        submit(r, FEE, sig, permitOf(r));
        expectRevertSubmit(r, sig, DepositAdapter.InvalidNonce.selector);
    }

    function test_wrongChain() public {
        DepositRequest memory r = request(0);
        bytes memory sig = sigOf(r);
        vm.chainId(block.chainid + 1);
        expectRevertSubmit(r, sig, DepositAdapter.InvalidSignature.selector);
    }

    function test_wrongAdapter() public {
        DepositRequest memory r = request(0);
        bytes memory sig = sigOf(r);
        adapter = new DepositAdapter(pool);
        expectRevertSubmit(r, sig, DepositAdapter.InvalidSignature.selector);
    }

    function test_expired() public {
        DepositRequest memory r = request(0);
        bytes memory sig = sigOf(r);
        vm.warp(r.deadline + 1);
        expectRevertSubmit(r, sig, DepositAdapter.DepositExpired.selector);
    }

    function test_executorMismatch() public {
        DepositRequest memory r = request(0);
        bytes memory sig = sigOf(r);
        bytes memory permit = permitOf(r);
        vm.prank(bob);
        vm.expectRevert(DepositAdapter.Unauthorized.selector);
        adapter.deposit(r, FEE, sig, permit);
    }

    function test_feeAboveCap() public {
        DepositRequest memory r = request(0);
        bytes memory sig = sigOf(r);
        bytes memory permit = permitOf(r);
        vm.prank(relayer);
        vm.expectRevert(DepositAdapter.FeeAboveCap.selector);
        adapter.deposit(r, MAX_FEE + 1, sig, permit);
    }

    function test_feeCapNotBelowAmount() public {
        DepositRequest memory r = request(0);
        r.maxFee = r.amount;
        expectRevertSubmit(r, sigOf(r), DepositAdapter.FeeNotBelowAmount.selector);
    }

    function test_minShares() public {
        DepositRequest memory r = request(0);
        r.minShares = AMOUNT - FEE + 1;
        bytes memory sig = sigOf(r);
        bytes memory permit = permitOf(r);
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(DepositAdapter.TooFewShares.selector, AMOUNT - FEE));
        adapter.deposit(r, FEE, sig, permit);
        assertEq(adapter.nonces(owner), 0, "a revert leaves the nonce unused");
    }

    function test_malleableSignature() public {
        DepositRequest memory r = request(0);
        (uint8 v, bytes32 rr, bytes32 s) = vm.sign(OWNER_KEY, adapter.depositDigest(r));
        // The high-s twin recovers the same signer; it must be rejected.
        bytes32 s2 = bytes32(N - uint256(s));
        uint8 v2 = v == 27 ? 28 : 27;
        assertEq(ecrecover(adapter.depositDigest(r), v2, rr, s2), owner, "twin is valid ECDSA");
        expectRevertSubmit(
            r, abi.encodePacked(rr, s2, v2), DepositAdapter.InvalidSignature.selector
        );
    }

    function test_badV() public {
        DepositRequest memory r = request(0);
        (uint8 v, bytes32 rr, bytes32 s) = vm.sign(OWNER_KEY, adapter.depositDigest(r));
        expectRevertSubmit(
            r, abi.encodePacked(rr, s, v - 27), DepositAdapter.InvalidSignature.selector
        );
    }

    function test_shortSignature() public {
        DepositRequest memory r = request(0);
        expectRevertSubmit(r, new bytes(64), DepositAdapter.InvalidSignature.selector);
    }

    /// r = 0 recovers no address: rejected, not taken as the zero owner.
    function test_zeroSignerRejected() public {
        DepositRequest memory r = request(0);
        r.owner = address(0);
        expectRevertSubmit(
            r,
            abi.encodePacked(bytes32(0), bytes32(uint256(1)), uint8(27)),
            DepositAdapter.InvalidSignature.selector
        );
    }

    function test_badPermitLength() public {
        DepositRequest memory r = request(0);
        bytes memory sig = sigOf(r);
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(DepositAdapter.InvalidPermitLength.selector, 64));
        adapter.deposit(r, FEE, sig, new bytes(64));
    }

    function test_noAllowance() public {
        DepositRequest memory r = request(0);
        bytes memory sig = sigOf(r);
        vm.prank(relayer);
        vm.expectRevert(DepositAdapter.InsufficientAllowance.selector);
        adapter.deposit(r, FEE, sig, "");
    }

    function test_ethUnsupported() public {
        DepositRequest memory r = request(0);
        r.position = idOf(address(0), 0);
        expectRevertSubmit(r, sigOf(r), DepositAdapter.EthUnsupported.selector);
    }

    function test_badPosition() public {
        DepositRequest memory r = request(0);
        r.position |= 1 << 200;
        expectRevertSubmit(r, sigOf(r), SealPool.BadMode.selector);
        r.position = idOf(address(weth), 1); // WETH has no Aave position
        expectRevertSubmit(r, sigOf(r), SealPool.BadMode.selector);
    }

    function test_feeOnTransferRejected() public {
        FeeOnTransferToken fot = new FeeOnTransferToken();
        fot.mint(owner, AMOUNT);
        vm.prank(owner);
        fot.approve(address(adapter), AMOUNT);
        DepositRequest memory r = request(0);
        r.position = idOf(address(fot), 0);
        bytes memory sig = sigOf(r);
        vm.prank(relayer);
        vm.expectRevert(
            abi.encodeWithSelector(DepositAdapter.InexactPull.selector, AMOUNT - AMOUNT / 100)
        );
        adapter.deposit(r, FEE, sig, "");
    }

    function test_zeroPrecommitmentRejectedByPool() public {
        DepositRequest memory r = request(0);
        r.precommitment = bytes32(0);
        expectRevertSubmit(r, sigOf(r), SealPool.ZeroPrecommitment.selector);
    }

    // ------------------------------------------------------------------ gas

    /// Adapter + pool execution of a warm sponsored deposit (idle position, tree non-empty),
    /// permit and approval paths, against a plain warm `SealPool.deposit` (mean of 8 runs:
    /// a leaf insert costs one compression per subtree it completes).
    function test_gas_sponsoredDeposit() public {
        // Warm the position, the relayer's balance and the tree.
        DepositRequest memory w = request(0);
        submit(w, FEE, sigOf(w), permitOf(w));
        ptoken.mint(alice, 100 * AMOUNT);
        vm.prank(alice);
        ptoken.approve(address(pool), type(uint256).max);
        uint256 runs = 8;
        uint256[3] memory sum;
        for (uint256 i = 0; i < runs; ++i) {
            DepositRequest memory r = request(0);
            bytes memory sig = sigOf(r);
            bytes memory p = permitOf(r);
            vm.prank(relayer);
            uint256 g = gasleft();
            adapter.deposit(r, FEE, sig, p);
            sum[0] += g - gasleft();

            vm.prank(owner);
            ptoken.approve(address(adapter), AMOUNT);
            r = request(0);
            sig = sigOf(r);
            vm.prank(relayer);
            g = gasleft();
            adapter.deposit(r, FEE, sig, "");
            sum[1] += g - gasleft();

            bytes32 pre = digest(nonce++);
            vm.prank(alice);
            g = gasleft();
            pool.deposit(address(ptoken), AMOUNT, pre, 0, bytes32(0));
            sum[2] += g - gasleft();
        }
        console.log("sponsored deposit, permit (exec gas)  ", sum[0] / runs);
        console.log("sponsored deposit, approval (exec gas)", sum[1] / runs);
        console.log("plain SealPool.deposit idle (exec gas)", sum[2] / runs);
    }

    // ------------------------------------------------------------------ util

    function _assertClean() internal view {
        assertEq(ptoken.balanceOf(address(adapter)), 0, "residual balance");
        assertEq(ptoken.allowance(address(adapter), address(pool)), 0, "allowance to pool");
    }

    function _slice(bytes memory b, uint256 offset) internal pure returns (uint256 x) {
        assembly ("memory-safe") {
            x := mload(add(add(b, 32), offset))
        }
    }
}
