// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { CallAdapter } from "../../src/contracts/seal/adapters/CallAdapter.sol";
import { ConvertAdapter } from "../../src/contracts/seal/adapters/ConvertAdapter.sol";
import { DepositAdapter } from "../../src/contracts/seal/adapters/DepositAdapter.sol";
import { IntentAdapter } from "../../src/contracts/seal/adapters/IntentAdapter.sol";
import { RfqAdapter } from "../../src/contracts/seal/adapters/RfqAdapter.sol";
import { Rescue, SealDepositAddress } from "../../src/contracts/seal/deposit-addresses/SealDepositAddress.sol";
import { TransactPV } from "../../src/contracts/seal/verifiers/TransactPV.sol";
import { SealPoolBase } from "./SealPoolBase.sol";
import { PVReader } from "./TransactPV.t.sol";

/// The contracts' domains and shared parameters against Rust's inventory
/// (`contracts/testdata/domains.json`, `seal-stark gen-domains`, docs/SPEC.md §1.1), and the public
/// value encodings as properties: `bytes32 ↔ 8 limbs`, `positionId → 6 × 27-bit` and the
/// canonicity check.
contract DomainsTest is SealPoolBase {
    string internal json;
    PVReader internal reader = new PVReader();

    function setUp() public override {
        super.setUp();
        json = vm.readFile("test/fixtures/seal/domains.json");
    }

    function _k(string memory name) internal view returns (bytes32) {
        return vm.parseJsonBytes32(json, string.concat(".keccak.", name));
    }

    function _p(string memory name) internal view returns (uint256) {
        return vm.parseJsonUint(json, string.concat(".params.", name));
    }

    function test_keccak_domains_match_rust() public {
        assertEq(TransactPV.CTX_TAG, _k("CTX_TAG"));
        assertEq(TransactPV.SCOPE_TAG, _k("SCOPE_TAG"));
        assertEq(new IntentAdapter(pool).INTENT_DOMAIN(), _k("INTENT_DOMAIN"));
        assertEq(new RfqAdapter(pool).RFQ_DOMAIN(), _k("RFQ_DOMAIN"));
        assertEq(new CallAdapter(pool).CALL_DOMAIN(), _k("CALL_DOMAIN"));
        assertEq(new ConvertAdapter(pool).CONVERT_DOMAIN(), _k("CONVERT_DOMAIN"));
        assertEq(new DepositAdapter(pool).DEPOSIT_TYPEHASH(), _k("DEPOSIT_TYPEHASH"));
        assertEq(new SealDepositAddress(pool).RESCUE_TYPEHASH(), _k("RESCUE_TYPEHASH"));
    }

    /// The private `DOMAIN_TYPEHASH`, name and version hashes, through each contract's own
    /// domain separator.
    function test_eip712_domains_match_rust() public {
        DepositAdapter dep = new DepositAdapter(pool);
        assertEq(dep.domainSeparator(), _separator("DepositAdapter", address(dep)));

        SealDepositAddress da = new SealDepositAddress(pool);
        Rescue memory rescueRequest =
            Rescue({ token: address(1), to: address(2), fee: 3, nonce: 4, deadline: 5 });
        bytes32 structHash = keccak256(abi.encode(_k("RESCUE_TYPEHASH"), rescueRequest));
        bytes32 want = keccak256(
            abi.encodePacked(hex"1901", _separator("SealDepositAddress", address(da)), structHash)
        );
        assertEq(da.rescueDigest(rescueRequest), want);
    }

    function _separator(string memory c, address verifyingContract) internal view returns (bytes32) {
        string memory e = string.concat(".eip712.", c);
        return keccak256(
            abi.encode(
                _k("DOMAIN_TYPEHASH"),
                vm.parseJsonBytes32(json, string.concat(e, ".name")),
                vm.parseJsonBytes32(json, string.concat(e, ".version")),
                block.chainid,
                verifyingContract
            )
        );
    }

    function test_shared_parameters_match_rust() public view {
        assertEq(TransactPV.P, _p("P"));
        assertEq(TransactPV.DIGEST, _p("DIGEST"));
        assertEq(TransactPV.ASSET_LIMBS, _p("ASSET_LIMBS"));
        assertEq(TransactPV.ASSET_LIMB_BITS, _p("ASSET_LIMB_BITS"));
        assertEq(TransactPV.ASSET_LIMB_MASK, 2 ** _p("ASSET_LIMB_BITS") - 1);
        assertEq(TransactPV.SHARE_LIMBS, _p("SHARE_LIMBS"));
        assertEq(TransactPV.SHARE_LIMB_BITS, _p("SHARE_LIMB_BITS"));
        assertEq(TransactPV.CTX_LIMBS, _p("CTX_LIMBS"));
        assertEq(TransactPV.CTX_LIMB_BITS, _p("CTX_LIMB_BITS"));
        assertEq(TransactPV.CTX_LIMB_MASK, 2 ** _p("CTX_LIMB_BITS") - 1);
        assertEq(TransactPV.SCOPE_LIMBS, _p("SCOPE_LIMBS"));
        assertEq(pool.TAG_NOTE(), _p("TAG_NOTE"));
        assertEq(pool.TAG_NOTE(), vm.parseJsonUint(json, ".tags.TAG_NOTE"));
        assertEq(pool.TREE_DEPTH(), _p("DEPTH"));
        assertEq(pool.MODE_IDLE(), _p("MODE_IDLE"));
        assertEq(pool.MODE_AAVE(), _p("MODE_AAVE"));
        assertEq(pool.REFUND_DELAY(), _p("REFUND_DELAY"));
        // Every limb width keeps a limb canonical with no reduction.
        assertLt(2 ** TransactPV.CTX_LIMB_BITS, TransactPV.P);
        assertLt(2 ** TransactPV.ASSET_LIMB_BITS, TransactPV.P);
        assertLt(2 ** TransactPV.SHARE_LIMB_BITS, TransactPV.P);
    }

    // ---------------------------------------------------------------- encodings

    /// `bytes32 ↔ 8 limbs` over the whole canonical range: limbs → word → limbs, and the word
    /// read from the public values is the word (docs/SPEC.md §0.3).
    function test_digest_limbs_round_trip(uint32[8] memory raw) public view {
        uint256[76] memory values;
        uint256 w;
        for (uint256 i = 0; i < 8; ++i) {
            uint256 l = uint256(raw[i]) % TransactPV.P;
            values[TransactPV.ROOT + i] = l;
            w |= l << (32 * (7 - i));
        }
        uint256[8] memory back = TransactPV.digestLimbs(bytes32(w));
        for (uint256 i = 0; i < 8; ++i) {
            assertEq(back[i], values[TransactPV.ROOT + i]);
        }
        (bytes32 root,,,,,,) = reader.read(values);
        assertEq(root, bytes32(w));
    }

    /// `positionId → 6 × 27-bit` limbs: each < 2^27, and they reassemble the id, for every
    /// token and mode (docs/SPEC.md §1.3).
    function test_position_limbs_round_trip(uint160 token, bool aave) public pure {
        uint256 id = uint256(token) | ((aave ? 1 : 0) << 160);
        uint256[6] memory a = TransactPV.assetLimbs(id);
        uint256 back;
        for (uint256 m = 0; m < 6; ++m) {
            assertLt(a[m], 1 << 27);
            back |= a[m] << (27 * m);
        }
        assertEq(back, id);
    }

    /// Any public value ≥ p is refused at its index.
    function test_non_canonical_value_reverts(uint8 index, uint256 v) public {
        uint256 invalidIndex = bound(index, 0, TransactPV.N - 1);
        v = bound(v, TransactPV.P, type(uint256).max);
        uint256[76] memory values;
        values[invalidIndex] = v;
        vm.expectRevert(abi.encodeWithSelector(TransactPV.NonCanonicalValue.selector, invalidIndex));
        reader.read(values);
    }
}
