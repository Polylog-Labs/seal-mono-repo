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
    MockPermitERC20 internal permitToken;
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
        permitToken = new MockPermitERC20();
        aave.listReserve(address(permitToken));
        list(pool, address(permitToken), 0);
        list(pool, address(permitToken), 1);
        owner = vm.addr(OWNER_KEY);
        permitToken.mint(owner, 100 * AMOUNT);
    }

    // --- Helpers ---

    function buildRequest(uint256 mode) internal returns (DepositRequest memory request) {
        request.owner = owner;
        request.position = idOf(address(permitToken), mode);
        request.amount = AMOUNT;
        request.precommitment = digest(nonce++);
        request.hint = keccak256(abi.encode("deposit hint", nonce));
        request.memoHash = keccak256(abi.encode("deposit memo", nonce));
        request.executor = relayer;
        request.maxFee = MAX_FEE;
        request.nonce = adapter.nonces(owner);
        request.deadline = vm.getBlockTimestamp() + 600;
    }

    function sign(uint256 key, bytes32 messageDigest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, messageDigest);
        return abi.encodePacked(r, s, v);
    }

    function signRequest(DepositRequest memory request) internal view returns (bytes memory) {
        return sign(OWNER_KEY, adapter.depositDigest(request));
    }

    function permitOf(DepositRequest memory request) internal view returns (bytes memory) {
        bytes32 permitHash = keccak256(
            abi.encode(
                permitToken.PERMIT_TYPEHASH(),
                request.owner,
                address(adapter),
                request.amount,
                permitToken.nonces(request.owner),
                request.deadline
            )
        );
        return
            sign(OWNER_KEY, keccak256(abi.encodePacked("\x19\x01", permitToken.DOMAIN_SEPARATOR(), permitHash)));
    }

    function submit(DepositRequest memory request, uint256 fee, bytes memory signature, bytes memory permit)
        internal
        returns (bytes32 commitment, uint256 shares)
    {
        vm.prank(relayer);
        (commitment, shares) = adapter.deposit(request, fee, signature, permit);
    }

    function expectRevertSubmit(DepositRequest memory request, bytes memory signature, bytes4 expectedError) internal {
        bytes memory permit = permitOf(request);
        vm.prank(relayer);
        vm.expectRevert(expectedError);
        adapter.deposit(request, FEE, signature, permit);
    }

    // --- Success ---

    function test_permitPath() public {
        DepositRequest memory request = buildRequest(0);
        uint256 ownerBefore = permitToken.balanceOf(owner);
        uint256 leaves = pool.nextIndex();
        bytes32 expectedCommitment = pool.noteCommitment(request.position, AMOUNT - FEE, request.precommitment);
        vm.expectEmit(address(pool));
        emit SealPool.Deposit(request.position, expectedCommitment, leaves, AMOUNT - FEE, AMOUNT - FEE, request.hint);
        vm.expectEmit(true, true, true, true, address(adapter));
        emit SponsoredDeposit(
            owner, request.position, relayer, AMOUNT, FEE, AMOUNT - FEE, expectedCommitment, request.memoHash
        );
        (bytes32 commitment, uint256 shares) = submit(request, FEE, signRequest(request), permitOf(request));
        assertEq(commitment, expectedCommitment, "note commitment");
        assertEq(shares, AMOUNT - FEE, "idle shares are token units");
        assertEq(pool.nextIndex(), leaves + 1, "one leaf");
        assertEq(pool.totalShares(request.position), AMOUNT - FEE);
        assertEq(permitToken.balanceOf(owner), ownerBefore - AMOUNT, "owner debited amount");
        assertEq(permitToken.balanceOf(relayer), FEE, "relayer paid fee");
        assertEq(permitToken.balanceOf(address(pool)), AMOUNT - FEE, "pool holds net");
        _assertClean();
        assertEq(adapter.nonces(owner), 1, "nonce used");
    }

    function test_approvalPath() public {
        vm.prank(owner);
        permitToken.approve(address(adapter), type(uint256).max);
        DepositRequest memory request = buildRequest(0);
        (bytes32 commitment,) = submit(request, FEE, signRequest(request), "");
        assertEq(commitment, pool.noteCommitment(request.position, AMOUNT - FEE, request.precommitment));
        assertEq(permitToken.balanceOf(relayer), FEE);
        _assertClean();
    }

    function test_zeroFee() public {
        DepositRequest memory request = buildRequest(0);
        (, uint256 shares) = submit(request, 0, signRequest(request), permitOf(request));
        assertEq(shares, AMOUNT);
        assertEq(permitToken.balanceOf(relayer), 0);
        _assertClean();
    }

    function test_aavePosition() public {
        DepositRequest memory request = buildRequest(1);
        request.minShares = (AMOUNT - FEE) * 1e6 / 2; // the rate's floor the owner accepts
        (bytes32 commitment, uint256 shares) = submit(request, FEE, signRequest(request), permitOf(request));
        assertEq(shares, (AMOUNT - FEE) * 1e6, "first Aave deposit: 10^6 virtual shares");
        assertEq(commitment, pool.noteCommitment(request.position, shares, request.precommitment));
        _assertClean();
    }

    /// A permit submitted first by someone else (it is public once broadcast) does not block the
    /// deposit: the failed permit is ignored and the allowance decides.
    function test_frontRunPermit() public {
        DepositRequest memory request = buildRequest(0);
        bytes memory permitSignature = permitOf(request);
        (bytes32 permitR, bytes32 permitS) =
            (bytes32(_slice(permitSignature, 0)), bytes32(_slice(permitSignature, 32)));
        permitToken.permit(
            owner, address(adapter), AMOUNT, request.deadline, uint8(permitSignature[64]), permitR, permitS
        );
        submit(request, FEE, signRequest(request), permitSignature);
        _assertClean();
    }

    function test_cancel() public {
        DepositRequest memory request = buildRequest(0);
        bytes memory signature = signRequest(request);
        vm.prank(owner);
        adapter.cancel();
        expectRevertSubmit(request, signature, DepositAdapter.InvalidNonce.selector);
    }

    // --- Rejections ---

    function test_wrongSigner() public {
        DepositRequest memory request = buildRequest(0);
        expectRevertSubmit(
            request, sign(OTHER_KEY, adapter.depositDigest(request)), DepositAdapter.InvalidSignature.selector
        );
    }

    function test_tamperedField() public {
        DepositRequest memory request = buildRequest(0);
        bytes memory signature = signRequest(request);
        request.precommitment = digest(999);
        expectRevertSubmit(request, signature, DepositAdapter.InvalidSignature.selector);
    }

    function test_hint_is_signed() public {
        DepositRequest memory request = buildRequest(0);
        bytes memory signature = signRequest(request);
        request.hint = bytes32(0);
        expectRevertSubmit(request, signature, DepositAdapter.InvalidSignature.selector);
    }

    function test_replayedNonce() public {
        DepositRequest memory request = buildRequest(0);
        bytes memory signature = signRequest(request);
        submit(request, FEE, signature, permitOf(request));
        expectRevertSubmit(request, signature, DepositAdapter.InvalidNonce.selector);
    }

    function test_wrongChain() public {
        DepositRequest memory request = buildRequest(0);
        bytes memory signature = signRequest(request);
        vm.chainId(block.chainid + 1);
        expectRevertSubmit(request, signature, DepositAdapter.InvalidSignature.selector);
    }

    function test_wrongAdapter() public {
        DepositRequest memory request = buildRequest(0);
        bytes memory signature = signRequest(request);
        adapter = new DepositAdapter(pool);
        expectRevertSubmit(request, signature, DepositAdapter.InvalidSignature.selector);
    }

    function test_expired() public {
        DepositRequest memory request = buildRequest(0);
        bytes memory signature = signRequest(request);
        vm.warp(request.deadline + 1);
        expectRevertSubmit(request, signature, DepositAdapter.DepositExpired.selector);
    }

    function test_executorMismatch() public {
        DepositRequest memory request = buildRequest(0);
        bytes memory signature = signRequest(request);
        bytes memory permit = permitOf(request);
        vm.prank(bob);
        vm.expectRevert(DepositAdapter.Unauthorized.selector);
        adapter.deposit(request, FEE, signature, permit);
    }

    function test_feeAboveCap() public {
        DepositRequest memory request = buildRequest(0);
        bytes memory signature = signRequest(request);
        bytes memory permit = permitOf(request);
        vm.prank(relayer);
        vm.expectRevert(DepositAdapter.FeeAboveCap.selector);
        adapter.deposit(request, MAX_FEE + 1, signature, permit);
    }

    function test_feeCapNotBelowAmount() public {
        DepositRequest memory request = buildRequest(0);
        request.maxFee = request.amount;
        expectRevertSubmit(request, signRequest(request), DepositAdapter.FeeNotBelowAmount.selector);
    }

    function test_minShares() public {
        uint256 balance = permitToken.balanceOf(owner);
        bytes32 root = pool.currentRoot();
        uint256 leaves = pool.nextIndex();
        DepositRequest memory request = buildRequest(0);
        request.minShares = AMOUNT - FEE + 1;
        bytes memory signature = signRequest(request);
        bytes memory permit = permitOf(request);
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(DepositAdapter.TooFewShares.selector, AMOUNT - FEE));
        adapter.deposit(request, FEE, signature, permit);
        assertEq(adapter.nonces(owner), 0, "a revert leaves the nonce unused");
        assertEq(permitToken.nonces(owner), 0);
        assertEq(permitToken.allowance(owner, address(adapter)), 0);
        assertEq(permitToken.balanceOf(owner), balance);
        assertEq(permitToken.balanceOf(relayer), 0);
        assertEq(permitToken.balanceOf(address(pool)), 0);
        assertEq(pool.totalShares(request.position), 0);
        assertEq(pool.currentRoot(), root);
        assertEq(pool.nextIndex(), leaves);
        _assertClean();

        // The same signed minimum can be met by charging one unit less.
        (, uint256 shares) = submit(request, FEE - 1, signature, permit);
        assertEq(shares, request.minShares);
        assertEq(pool.nextIndex(), leaves + 1);
        assertEq(adapter.nonces(owner), 1);
        assertEq(permitToken.nonces(owner), 1);
        assertEq(permitToken.balanceOf(relayer), FEE - 1);
        _assertClean();
    }

    function test_malleableSignature() public {
        DepositRequest memory request = buildRequest(0);
        (uint8 v, bytes32 rSignature, bytes32 s) = vm.sign(OWNER_KEY, adapter.depositDigest(request));
        // The high-s twin recovers the same signer; it must be rejected.
        bytes32 highS = bytes32(N - uint256(s));
        uint8 flippedV = v == 27 ? 28 : 27;
        assertEq(ecrecover(adapter.depositDigest(request), flippedV, rSignature, highS), owner, "twin is valid ECDSA");
        expectRevertSubmit(
            request, abi.encodePacked(rSignature, highS, flippedV), DepositAdapter.InvalidSignature.selector
        );
    }

    function test_badV() public {
        DepositRequest memory request = buildRequest(0);
        (uint8 v, bytes32 rSignature, bytes32 s) = vm.sign(OWNER_KEY, adapter.depositDigest(request));
        expectRevertSubmit(
            request, abi.encodePacked(rSignature, s, v - 27), DepositAdapter.InvalidSignature.selector
        );
    }

    function test_shortSignature() public {
        DepositRequest memory request = buildRequest(0);
        expectRevertSubmit(request, new bytes(64), DepositAdapter.InvalidSignature.selector);
    }

    /// r = 0 recovers no address: rejected, not taken as the zero owner.
    function test_zeroSignerRejected() public {
        DepositRequest memory request = buildRequest(0);
        request.owner = address(0);
        expectRevertSubmit(
            request,
            abi.encodePacked(bytes32(0), bytes32(uint256(1)), uint8(27)),
            DepositAdapter.InvalidSignature.selector
        );
    }

    function test_badPermitLengthPreservesSignedRequestForRetry() public {
        DepositRequest memory request = buildRequest(0);
        bytes memory signature = signRequest(request);
        bytes memory permit = permitOf(request);
        uint256 permitNonce = permitToken.nonces(owner);
        uint256 leaves = pool.nextIndex();
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(DepositAdapter.InvalidPermitLength.selector, 64));
        adapter.deposit(request, FEE, signature, new bytes(64));
        assertEq(adapter.nonces(owner), request.nonce);
        assertEq(permitToken.nonces(owner), permitNonce);
        assertEq(pool.nextIndex(), leaves);

        submit(request, FEE, signature, permit);
        assertEq(adapter.nonces(owner), request.nonce + 1);
        assertEq(permitToken.nonces(owner), permitNonce + 1);
        assertEq(pool.nextIndex(), leaves + 1);
    }

    function test_noAllowance() public {
        DepositRequest memory request = buildRequest(0);
        bytes memory signature = signRequest(request);
        vm.prank(relayer);
        vm.expectRevert(DepositAdapter.InsufficientAllowance.selector);
        adapter.deposit(request, FEE, signature, "");
    }

    function test_ethUnsupported() public {
        DepositRequest memory request = buildRequest(0);
        request.position = idOf(address(0), 0);
        expectRevertSubmit(request, signRequest(request), DepositAdapter.EthUnsupported.selector);
    }

    function test_badPosition() public {
        DepositRequest memory request = buildRequest(0);
        request.position |= 1 << 200;
        expectRevertSubmit(request, signRequest(request), SealPool.BadMode.selector);
        request.position = idOf(address(weth), 1); // WETH has no Aave position
        expectRevertSubmit(request, signRequest(request), SealPool.BadMode.selector);
    }

    function test_feeOnTransferRejected() public {
        FeeOnTransferToken feeToken = new FeeOnTransferToken();
        feeToken.mint(owner, AMOUNT);
        vm.prank(owner);
        feeToken.approve(address(adapter), AMOUNT);
        DepositRequest memory request = buildRequest(0);
        request.position = idOf(address(feeToken), 0);
        bytes memory signature = signRequest(request);
        vm.prank(relayer);
        vm.expectRevert(
            abi.encodeWithSelector(DepositAdapter.InexactPull.selector, AMOUNT - AMOUNT / 100)
        );
        adapter.deposit(request, FEE, signature, "");
    }

    function test_zeroPrecommitmentRejectedByPool() public {
        DepositRequest memory request = buildRequest(0);
        request.precommitment = bytes32(0);
        expectRevertSubmit(request, signRequest(request), SealPool.ZeroPrecommitment.selector);
    }

    // --- Gas measurements ---

    /// Adapter + pool execution of a warm sponsored deposit (idle position, tree non-empty),
    /// permit and approval paths, against a plain warm `SealPool.deposit` (mean of 8 runs:
    /// a leaf insert costs one compression per subtree it completes).
    function test_gas_sponsoredDeposit() public {
        // Warm the position, the relayer's balance and the tree.
        DepositRequest memory otherRequest = buildRequest(0);
        submit(otherRequest, FEE, signRequest(otherRequest), permitOf(otherRequest));
        permitToken.mint(alice, 100 * AMOUNT);
        vm.prank(alice);
        permitToken.approve(address(pool), type(uint256).max);
        uint256 runs = 8;
        uint256[3] memory sum;
        for (uint256 i = 0; i < runs; ++i) {
            DepositRequest memory request = buildRequest(0);
            bytes memory signature = signRequest(request);
            bytes memory permitSignature = permitOf(request);
            vm.prank(relayer);
            uint256 gasBefore = gasleft();
            adapter.deposit(request, FEE, signature, permitSignature);
            sum[0] += gasBefore - gasleft();

            vm.prank(owner);
            permitToken.approve(address(adapter), AMOUNT);
            request = buildRequest(0);
            signature = signRequest(request);
            vm.prank(relayer);
            gasBefore = gasleft();
            adapter.deposit(request, FEE, signature, "");
            sum[1] += gasBefore - gasleft();

            bytes32 precommitment = digest(nonce++);
            vm.prank(alice);
            gasBefore = gasleft();
            pool.deposit(address(permitToken), AMOUNT, precommitment, 0, bytes32(0));
            sum[2] += gasBefore - gasleft();
        }
        console.log("sponsored deposit, permit (exec gas)  ", sum[0] / runs);
        console.log("sponsored deposit, approval (exec gas)", sum[1] / runs);
        console.log("plain SealPool.deposit idle (exec gas)", sum[2] / runs);
    }

    // --- Assertions and decoding ---

    function _assertClean() internal view {
        assertEq(permitToken.balanceOf(address(adapter)), 0, "residual balance");
        assertEq(permitToken.allowance(address(adapter), address(pool)), 0, "allowance to pool");
    }

    function _slice(bytes memory b, uint256 offset) internal pure returns (uint256 x) {
        assembly ("memory-safe") {
            x := mload(add(add(b, 32), offset))
        }
    }
}
