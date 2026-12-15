// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { Test } from "forge-std/Test.sol";
import { TransactPV } from "../../src/contracts/seal/verifiers/TransactPV.sol";

/// Decodes through calldata, as the pool does.
contract PVReader {
    function read(uint256[124] calldata pv)
        external
        pure
        returns (
            bytes32 root,
            bytes32 nf0,
            bytes32 nf1,
            bytes32 cm0,
            bytes32 cm1,
            uint256 id,
            uint256 out
        )
    {
        TransactPV.checkCanonical(pv);
        root = TransactPV.root(pv);
        nf0 = TransactPV.nullifier(pv, 0);
        nf1 = TransactPV.nullifier(pv, 1);
        cm0 = TransactPV.commitment(pv, 0);
        cm1 = TransactPV.commitment(pv, 1);
        id = TransactPV.positionId(pv);
        out = TransactPV.publicOut(pv);
    }
}

contract TransactPVTest is Test {
    PVReader internal r = new PVReader();

    /// seal_core::statement::TransactCtx::limbs for chain 31337, pool 0xaa.., recipient 0xbb..,
    /// relayer 0xcc.., fee 12345, actionHash 0, memoHash 0x5a.., expiry 1,700,000,000.
    function test_ctx_matches_rust() public {
        vm.chainId(31_337);
        TransactPV.Ctx memory c = TransactPV.Ctx(
            _rep(0xbb),
            _rep(0xcc),
            12_345,
            bytes32(0),
            bytes32(0x5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a),
            bytes32(0),
            1_700_000_000
        );
        uint256[8] memory l = TransactPV.ctx(_rep(0xaa), c);
        uint32[8] memory want = [
            uint32(479_077_109),
            978_772_987,
            659_544_844,
            712_182_628,
            846_538_264,
            293_894_259,
            189_618_706,
            821_846_603
        ];
        for (uint256 i = 0; i < 8; ++i) {
            assertEq(l[i], want[i]);
        }
    }

    function test_layout() public pure {
        assertEq(TransactPV.N, 124);
        assertEq(TransactPV.NF, 16);
        assertEq(TransactPV.CM_OUT, 48);
        assertEq(TransactPV.PUB_ASSET, 96);
        assertEq(TransactPV.PUBLIC_OUT, 102);
        assertEq(TransactPV.CTX, 110);
        assertEq(TransactPV.SCOPE, TransactPV.CTX + TransactPV.CTX_LIMBS);
        assertEq(TransactPV.REFUND, TransactPV.SCOPE + TransactPV.SCOPE_LIMBS);
        assertEq(TransactPV.REFUND + 1, TransactPV.N);
    }

    function test_encode_decode_roundtrip(uint256 seed, uint160 token, bool aave, uint128 out)
        public
        view
    {
        TransactPV.Statement memory s;
        s.root = _digest(seed ^ 9);
        s.nf[0] = _digest(seed ^ 1);
        s.nf[1] = _digest(seed ^ 2);
        s.cmOut[0] = _digest(seed ^ 3);
        s.cmOut[1] = _digest(seed ^ 4);
        uint256 id = uint256(token) | ((aave ? 1 : 0) << 160);
        s.pubPositionId = out == 0 ? 0 : id;
        s.publicOut = out;
        TransactPV.Ctx memory c = TransactPV.Ctx(
            address(1), address(2), 3, bytes32(0), bytes32(uint256(4)), bytes32(0), 5
        );
        uint256[124] memory pv = TransactPV.encode(s, address(this), c);
        for (uint256 m = 0; m < 6; ++m) {
            assertLt(pv[TransactPV.PUB_ASSET + m], 1 << 27);
        }
        (
            bytes32 root,
            bytes32 nf0,
            bytes32 nf1,
            bytes32 cm0,
            bytes32 cm1,
            uint256 gotId,
            uint256 gotOut
        ) = r.read(pv);
        assertEq(root, s.root);
        assertEq(nf0, s.nf[0]);
        assertEq(nf1, s.nf[1]);
        assertEq(cm0, s.cmOut[0]);
        assertEq(cm1, s.cmOut[1]);
        assertEq(gotId, s.pubPositionId);
        assertEq(gotOut, out);
    }

    function test_limb_bounds() public {
        uint256[124] memory pv;
        pv[TransactPV.CM_OUT] = 1 << 16;
        vm.expectRevert(abi.encodeWithSelector(TransactPV.NonCanonicalValue.selector, TransactPV.CM_OUT));
        r.read(pv);
        pv[TransactPV.CM_OUT] = 0;
        pv[102 + 7] = 1 << 16;
        vm.expectRevert(abi.encodeWithSelector(TransactPV.NonCanonicalLimb.selector, 109));
        r.read(pv);
        pv[102 + 7] = 0;
        pv[96 + 5] = 1 << 27;
        vm.expectRevert(abi.encodeWithSelector(TransactPV.NonCanonicalLimb.selector, 101));
        r.read(pv);
        pv[96 + 5] = 0;
        pv[123] = TransactPV.P;
        vm.expectRevert(abi.encodeWithSelector(TransactPV.NonCanonicalValue.selector, 123));
        r.read(pv);
    }

    function test_share_digest() public pure {
        // limb k = bits 16k..16k+16, limb 0 in the top 32 bits of the word.
        assertEq(TransactPV.shareDigest(0x00010002), bytes32(uint256(0x0200000001000000) << 192));
        assertEq(
            TransactPV.shareDigest(type(uint128).max),
            0xffff0000ffff0000ffff0000ffff0000ffff0000ffff0000ffff0000ffff0000
        );
    }

    /// The address of 20 bytes `b`.
    function _rep(uint8 b) private pure returns (address) {
        return address(uint160(type(uint160).max / 255 * b));
    }

    function _digest(uint256 seed) private pure returns (bytes32) {
        return bytes32(
            uint256(keccak256(abi.encode(seed)))
                & 0x3fffffff3fffffff3fffffff3fffffff3fffffff3fffffff3fffffff3fffffff
        );
    }
}
