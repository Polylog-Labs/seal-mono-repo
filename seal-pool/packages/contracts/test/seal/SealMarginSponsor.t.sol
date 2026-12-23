// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@oz/token/ERC20/ERC20.sol";
import {MarginTypes} from "../../src/contracts/margin/MarginTypes.sol";
import {SealMarginSponsor} from "../../src/contracts/margin/SealMarginSponsor.sol";
import {SealPublicMarginAdapter} from "../../src/contracts/margin/SealPublicMarginAdapter.sol";
import {SealPoolMarginAdapter} from "../../src/contracts/margin/SealPoolMarginAdapter.sol";

/// The fork suite uses the real USDC EIP-3009 verifier. This double checks
/// the exact fields passed by the sponsor and records nonce consumption.
contract OpeningToken is ERC20("Test", "TEST") {
    bytes32 public expected;
    mapping(bytes32 => bool) public used;
    error WrongPayment();

    constructor(address owner) {
        _mint(owner,100e6);
    }

    function allow(bytes32 nonce) external {
        expected=nonce;
    }

    function receiveWithAuthorization(
        address from, address to, uint256 value, uint256 afterTime, uint256 beforeTime, bytes32 nonce, uint8, bytes32, bytes32
    ) external {
        if (expected!=nonce || used[nonce] || msg.sender!=to || value!=1.1e6 || afterTime!=0 || beforeTime!=12345) revert WrongPayment();
        used[nonce]=true;
        _transfer(from,to,value);
    }
}

contract OpeningAdapter {
    bytes32 public last;
    bool public fail;
    error Rejected();

    function reject() external {
        fail=true;
    }
    fallback() external {
        if(fail) revert Rejected();
        last=keccak256(msg.data);
    }
}

contract SealMarginSponsorTest is Test {
    address private constant PAYER = address(0xABCD);
    OpeningToken private token;
    OpeningAdapter private wallet;
    OpeningAdapter private pool;
    SealMarginSponsor private sponsor;

    function setUp() public {
        token=new OpeningToken(PAYER);
        wallet=new OpeningAdapter();
        pool=new OpeningAdapter();
        sponsor=new SealMarginSponsor(address(token),address(wallet),address(pool));
    }

    function _action() private view returns(MarginTypes.Action memory action) {
        action.account=address(0x123);
        action.relayer=address(sponsor);
        action.deadline=12345;
    }
    function _wallet(MarginTypes.Action memory action) private pure returns(bytes memory) {
        return abi.encodeCall(SealPublicMarginAdapter.execute,(action,hex"01",hex""));
    }
    function _allow(bytes memory opening) private returns(bytes32 nonce) {
        nonce=keccak256(abi.encode(address(this),keccak256(opening)));
        token.allow(nonce);
    }
    function _open(bytes memory opening) private {
        sponsor.open(opening,PAYER,1.1e6,27,0,0);
    }

    function test_sponsored_wallet_and_pool_openings_pay_the_executor_once() public {
        MarginTypes.Action memory action=_action();
        bytes memory opening=_wallet(action);
        _allow(opening);
        _open(opening);
        assertEq(wallet.last(),keccak256(opening));
        assertEq(pool.last(),0);
        vm.expectRevert(OpeningToken.WrongPayment.selector);
        _open(opening);
        action.operation=MarginTypes.Operation.LOOP;
        SealPoolMarginAdapter.Spend memory spend;
        opening=abi.encodeCall(SealPoolMarginAdapter.fund,(action,hex"02",spend));
        _allow(opening);
        _open(opening);
        assertEq(pool.last(),keccak256(opening));
        assertEq(token.balanceOf(address(this)),2.2e6);
        assertEq(token.balanceOf(PAYER),97.8e6);
        assertEq(token.balanceOf(address(sponsor)),0);
    }

    function test_rejection_rolls_back_payment_and_authorization() public {
        wallet.reject();
        bytes memory opening=_wallet(_action());
        bytes32 nonce=_allow(opening);
        vm.expectRevert(OpeningAdapter.Rejected.selector);
        _open(opening);
        assertFalse(token.used(nonce));
        assertEq(token.balanceOf(PAYER),100e6);
        assertEq(token.balanceOf(address(this)),0);
    }

    function test_only_new_openings_naming_sponsor_with_zero_adapter_fee() public {
        MarginTypes.Action memory action=_action();
        vm.expectRevert(SealMarginSponsor.InvalidOpening.selector);
        _open(hex"1234");
        vm.expectRevert(SealMarginSponsor.InvalidOpening.selector);
        _open(hex"12345678");
        action.operation=MarginTypes.Operation.CLOSE;
        vm.expectRevert(SealMarginSponsor.InvalidOpening.selector);
        _open(_wallet(action));
        action.operation=MarginTypes.Operation.OPEN;
        action.nonce=1;
        vm.expectRevert(SealMarginSponsor.InvalidOpening.selector);
        _open(_wallet(action));
        action.nonce=0;
        action.relayerFee=1;
        vm.expectRevert(SealMarginSponsor.InvalidOpening.selector);
        _open(_wallet(action));
        action.relayerFee=0;
        action.relayer=address(this);
        vm.expectRevert(SealMarginSponsor.InvalidOpening.selector);
        _open(_wallet(action));
    }

    function test_invalid_dependencies() public {
        vm.expectRevert(SealMarginSponsor.InvalidSponsorDependency.selector);
        new SealMarginSponsor(address(0),address(wallet),address(pool));
        vm.expectRevert(SealMarginSponsor.InvalidSponsorDependency.selector);
        new SealMarginSponsor(address(token),address(wallet),address(wallet));
    }
}
