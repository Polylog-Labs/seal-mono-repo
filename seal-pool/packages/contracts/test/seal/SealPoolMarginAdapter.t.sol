// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IUniswapV3Factory} from "../../src/contracts/margin/IMarginSwap.sol";
import {MarginFees} from "../../src/contracts/margin/MarginFees.sol";
import {IMarginAave, MarginTypes} from "../../src/contracts/margin/MarginTypes.sol";
import {SealMarginAccount} from "../../src/contracts/margin/SealMarginAccount.sol";
import {SealPoolMarginAdapter} from "../../src/contracts/margin/SealPoolMarginAdapter.sol";
import {IAaveV3} from "../../src/contracts/seal/pool/IAaveV3.sol";
import {IWETH, SealPool} from "../../src/contracts/seal/pool/SealPool.sol";
import {TransactPV} from "../../src/contracts/seal/verifiers/TransactPV.sol";
import {MockTransactVerifier} from "./mocks/MockTransactVerifier.sol";
import {SealPoolBase} from "./SealPoolBase.sol";

abstract contract PoolMarginBase is SealPoolBase {
    SealPoolMarginAdapter internal adapter;
    MarginFees internal fees;
    uint256 internal key;
    address internal controller;

    function deployAdapter(address lending, address factory, address staking) internal {
        (controller, key) = makeAddrAndKey("fresh margin key");
        fees = new MarginFees(address(this));
        adapter = new SealPoolMarginAdapter(
            pool, IMarginAave(lending), IUniswapV3Factory(factory), fees, IERC20(staking)
        );
    }

    function trade(address collateral, address debt, bytes32 salt) internal view returns (MarginTypes.Action memory a) {
        a.account = adapter.accountFor(controller, salt);
        a.controller = controller;
        a.collateral = collateral;
        a.debt = debt;
        a.salt = salt;
        a.poolFee = 500;
        a.deadline = block.timestamp + 1 hours;
        a.margin = 1 ether;
        a.flashAmount = 0.1 ether;
        a.maxDebt = 400e6;
        a.maxSwapInput = a.maxDebt;
        a.maxFlashFee = 0.001 ether;
        a.minHealthFactor = 1.5 ether;
    }

    function sign(MarginTypes.Action memory a) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, adapter.actionHash(a));
        return abi.encodePacked(r, s, v);
    }

    function spend(MarginTypes.Action memory a, TransactPV.Statement memory s)
        internal view returns (SealPoolMarginAdapter.Spend memory p)
    {
        p.pv = pvOf(s, TransactPV.Ctx(
            address(adapter), a.relayer, a.relayerFee, adapter.actionHash(a), p.memoHash, p.hint, a.deadline
        ));
    }
}

contract PoolMarginTest is PoolMarginBase {
    MarginTypes.Action private order;
    TransactPV.Statement private statement;

    function setUp() public override {
        super.setUp();
        deployAdapter(address(aave), address(this), address(0));
        depositEth(alice, 1 ether);
        statement = stmt(0, 1 ether);
        order = trade(address(weth), address(token), statement.nullifiers[0]);
        IAaveV3.ReserveData memory reserve = aave.getReserveData(address(token));
        reserve.variableDebtTokenAddress = address(token);
        vm.mockCall(address(aave), abi.encodeCall(IAaveV3.getReserveData, (address(token))), abi.encode(reserve));
    }

    function test_failed_market_execution_rolls_back_spend_and_clone() public {
        vm.mockCall(address(aave), IMarginAave.flashLoanSimple.selector, "");
        bytes memory signature = sign(order);
        SealPoolMarginAdapter.Spend memory proof = spend(order, statement);
        vm.expectRevert(SealMarginAccount.FlashCallbackMissing.selector);
        adapter.fund(order, signature, proof);
        assertFalse(pool.nullifierSpent(order.salt));
        assertEq(pool.totalShares(0), 1 ether);
        assertEq(address(pool).balance, 1 ether);
        assertEq(order.account.code.length, 0);
    }

    function test_proof_and_controller_must_authorize_the_same_order() public {
        bytes memory signature = sign(order);
        SealPoolMarginAdapter.Spend memory proof = spend(order, statement);
        order.maxDebt++;
        vm.expectRevert(SealPoolMarginAdapter.InvalidController.selector);
        adapter.fund(order, signature, proof);
        signature = sign(order);
        vm.expectRevert(SealPool.ContextMismatch.selector);
        adapter.fund(order, signature, proof);
        verifier.setAccept(false);
        proof = spend(order, statement);
        vm.expectRevert(abi.encodeWithSelector(MockTransactVerifier.VerifyFailed.selector, 0));
        adapter.fund(order, signature, proof);
        assertFalse(pool.nullifierSpent(order.salt));
    }

    function test_donations_cannot_cover_a_funding_shortfall() public {
        weth.mint(address(adapter), 1 ether);
        vm.deal(address(adapter), 1 ether);
        order.margin++;
        bytes memory signature = sign(order);
        SealPoolMarginAdapter.Spend memory proof = spend(order, statement);
        vm.expectRevert(SealPoolMarginAdapter.InvalidFunding.selector);
        adapter.fund(order, signature, proof);
        assertEq(address(adapter).balance, 1 ether);
        assertEq(weth.balanceOf(address(adapter)), 1 ether);
        assertFalse(pool.nullifierSpent(order.salt));
    }

    function test_rejects_unsafe_or_misdirected_funding() public {
        order.minHealthFactor = 1 ether;
        rejectOrder(SealPoolMarginAdapter.InvalidAction.selector);
        order.minHealthFactor = 1.5 ether;
        order.relayerFee = 1;
        rejectOrder(SealPoolMarginAdapter.InvalidRelayer.selector);
        order.relayer = relayer;
        rejectOrder(SealPoolMarginAdapter.InvalidRelayer.selector);
        order.relayerFee = 0;
        order.settlementPosition = address(token);
        rejectOrder(SealPoolMarginAdapter.InvalidSettlement.selector);
        order.settlementPosition = address(0);
        order.salt = digest(123);
        order.account = adapter.accountFor(controller, order.salt);
        rejectOrder(SealPoolMarginAdapter.InvalidAccount.selector);
    }

    function rejectOrder(bytes4 reason) private {
        bytes memory signature = sign(order);
        SealPoolMarginAdapter.Spend memory proof = spend(order, statement);
        vm.expectRevert(reason);
        adapter.fund(order, signature, proof);
    }
}

/// Real Aave, Uniswap and Lido. Only proof verification is stubbed here.
/// The Node fork suite covers proof verification and word-based recovery.
contract PoolMarginForkTest is PoolMarginBase {
    address private constant WETH = 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2;
    address private constant WSTETH = 0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0;
    address private constant USDC = 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48;
    address private constant AAVE = 0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2;
    address private constant FACTORY = 0x1F98431c8aD98523631AE4a59f267346ea31F984;

    function setUp() public override {
        string memory rpc = vm.envOr("ETH_RPC_URL", string(""));
        vm.skip(bytes(rpc).length == 0);
        uint256 height = vm.envOr("FORK_BLOCK", uint256(0));
        if (height == 0) vm.createSelectFork(rpc);
        else vm.createSelectFork(rpc, height);
        vm.deal(alice, 10 ether);
        pool = new SealPool(new MockTransactVerifier(), deployCode("Poseidon1KB16.sol:Poseidon1KB16"),
            IAaveV3(AAVE), IWETH(WETH), NO_BATCH, NO_CONSOLIDATE, manager);
        list(pool, address(0), 0);
        list(pool, address(0), 1);
        list(pool, WSTETH, 0);
        list(pool, USDC, 0);
        deployAdapter(AAVE, FACTORY, WSTETH);
    }

    function test_reduce_with_relayer_fee_and_reject_bad_settlement() public {
        depositEth(alice, 1 ether);
        TransactPV.Statement memory s = stmt(0, 1 ether);
        MarginTypes.Action memory a = trade(WETH, USDC, s.nullifiers[0]);
        adapter.fund(a, sign(a), spend(a, s));
        SealMarginAccount account = SealMarginAccount(a.account);
        uint256 debt = account.debtBalance();

        a.operation = MarginTypes.Operation.REDUCE;
        a.nonce = 1;
        a.margin = 0;
        a.flashAmount = debt / 2;
        a.maxFlashFee = 1e6;
        a.withdrawAmount = 0.2 ether;
        a.maxSwapInput = 0.1 ether;
        a.minAssetsOut = 0.09 ether;
        a.outputPrecommitment = uint256(digest(nonce++));
        a.relayer = relayer;
        a.relayerFee = 0.001 ether;
        bytes memory signature = sign(a);
        vm.prank(relayer);
        vm.expectRevert(SealPoolMarginAdapter.InvalidSettlement.selector);
        adapter.settle(a, signature);
        assertEq(account.nonce(), 1);
        assertEq(account.debtBalance(), debt);

        a.recoveryHash = digest(nonce++);
        signature = sign(a);
        vm.prank(relayer);
        adapter.settle(a, signature);
        assertEq(IERC20(WETH).balanceOf(relayer), a.relayerFee);
        assertApproxEqAbs(account.debtBalance(), debt - a.flashAmount, 2);
        assertGe(pool.totalShares(0), a.minAssetsOut);
        assertEq(IERC20(WETH).balanceOf(address(adapter)), 0);
    }

    function test_topup_repay_return_excess_and_defer_close() public {
        fees.scheduleFees(10, 0);
        vm.warp(block.timestamp + fees.DELAY());
        fees.activateFees();
        depositEth(alice, 1 ether);
        TransactPV.Statement memory s = stmt(0, 1 ether);
        MarginTypes.Action memory a = trade(WETH, USDC, s.nullifiers[0]);
        adapter.fund(a, sign(a), spend(a, s));
        SealMarginAccount account = SealMarginAccount(a.account);
        uint256 health = account.healthFactor();

        depositEth(alice, 0.1 ether);
        a.operation = MarginTypes.Operation.ADD_COLLATERAL;
        a.nonce++;
        a.margin = 0.1 ether;
        a.flashAmount = 0;
        adapter.fund(a, sign(a), spend(a, stmt(0, a.margin)));
        assertGt(account.healthFactor(), health);

        uint256 debt = account.debtBalance();
        uint256 amount = debt + 50e6;
        deal(USDC, alice, amount);
        vm.startPrank(alice);
        IERC20(USDC).approve(address(pool), amount);
        pool.deposit(USDC, amount, digest(nonce++), 0, digest(nonce++));
        vm.stopPrank();
        a.operation = MarginTypes.Operation.REPAY;
        a.nonce++;
        a.margin = amount;
        a.refundPrecommitment = uint256(digest(nonce++));
        a.recoveryHash = digest(nonce++);
        a.minRefundShares = 49e6;
        a.settlementPosition = USDC;
        bytes32 cm = adapter.fund(a, sign(a), spend(a, stmt(uint160(USDC), amount)));
        assertNotEq(cm, bytes32(0));
        assertEq(account.debtBalance(), 0);
        assertApproxEqAbs(pool.totalShares(uint160(USDC)), 50e6, 2);
        assertEq(IERC20(USDC).allowance(address(adapter), address(pool)), 0);

        a.operation = MarginTypes.Operation.CLOSE;
        a.nonce++;
        a.margin = 0;
        a.refundPrecommitment = 0;
        a.recoveryHash = 0;
        a.minRefundShares = 0;
        a.settlementPosition = address(0);
        a.minAssetsOut = 1 ether;
        a.maxProtocolFee = 0.01 ether;
        a.pendingShield = true;
        adapter.settle(a, sign(a));
        uint256 pending = account.pendingAssets();
        assertGt(pending, a.minAssetsOut);
        uint256 fee = adapter.protocolFees(IERC20(WETH));
        assertGt(fee, 0);
        assertEq(pool.totalShares(0), 0);

        a.operation = MarginTypes.Operation.SHIELD;
        a.nonce++;
        a.pendingShield = false;
        a.maxProtocolFee = 0;
        a.outputPrecommitment = uint256(digest(nonce++));
        a.recoveryHash = digest(nonce++);
        adapter.settle(a, sign(a));
        assertEq(pool.totalShares(0), pending);
        assertEq(account.pendingAssets(), 0);
        assertEq(adapter.claimFees(IERC20(WETH)), fee);
        assertEq(IERC20(WETH).balanceOf(address(adapter)), 0);
    }

    function test_loop_from_aave_note_and_unloop_into_wsteth() public {
        vm.prank(alice);
        (, uint256 shares) = pool.deposit{value: 1.1 ether}(address(0), 1.1 ether, digest(nonce++), 1, digest(nonce++));
        TransactPV.Statement memory s = stmt(1 << 160, shares);
        MarginTypes.Action memory a = trade(WSTETH, WETH, s.nullifiers[0]);
        a.operation = MarginTypes.Operation.LOOP;
        a.poolFee = 100;
        a.maxDebt = 0.101 ether;
        a.minAssetsOut = 0.6 ether;
        a.refundPrecommitment = uint256(digest(nonce++));
        a.recoveryHash = digest(nonce++);
        a.minRefundShares = 0.09 ether;
        adapter.fund(a, sign(a), spend(a, s));
        assertApproxEqAbs(pool.totalShares(0), 0.1 ether, 3);
        a.operation = MarginTypes.Operation.UNLOOP;
        a.nonce++;
        a.margin = 0;
        a.flashAmount = 0;
        a.maxSwapInput = 0.2 ether;
        a.refundPrecommitment = 0;
        a.minRefundShares = 0;
        a.outputPrecommitment = uint256(digest(nonce++));
        a.recoveryHash = digest(nonce++);
        a.settlementPosition = WSTETH;
        adapter.settle(a, sign(a));
        assertEq(SealMarginAccount(a.account).debtBalance(), 0);
        assertGt(pool.totalShares(uint160(WSTETH)), a.minAssetsOut);
        assertEq(IERC20(WSTETH).allowance(address(adapter), address(pool)), 0);
    }
}
