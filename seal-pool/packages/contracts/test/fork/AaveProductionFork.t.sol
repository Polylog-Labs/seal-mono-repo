// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeCast} from "@oz/utils/math/SafeCast.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {AaveForkNotes} from "./AaveForkNotes.sol";
import {SealPool, IWETH} from "../../src/contracts/seal/pool/SealPool.sol";
import {Intent, IntentAdapter, IntentTerms} from "../../src/contracts/seal/adapters/IntentAdapter.sol";
import {IntentFill} from "../../src/contracts/seal/routing/IIntentSolver.sol";
import {RouteCall} from "../../src/contracts/seal/routing/SealRouteSolver.sol";
import {RfqAdapter} from "../../src/contracts/seal/adapters/RfqAdapter.sol";

interface IForkQuoter {
    struct Params {
        address tokenIn;
        address tokenOut;
        uint256 amountIn;
        uint24 fee;
        uint160 sqrtPriceLimitX96;
    }
    function quoteExactInputSingle(Params memory params) external returns (uint256, uint160, uint32, uint256);
}

interface IForkRouter {
    struct Params {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }
    function exactInputSingle(Params calldata params) external payable returns (uint256);
}

interface IScaledReceipt is IERC20 {
    function scaledBalanceOf(address owner) external view returns (uint256);
}

contract AaveProductionForkTest is AaveForkNotes {
    function setUp() public {
        _deployOnFork();
        // Common test accounts can already delegate or forward ETH on the fork.
        assertEq(alice.code.length, 0);
        assertEq(bob.code.length, 0);
        assertEq(payee.code.length, 0);
        assertEq(relay.code.length, 0);
        vm.expectRevert(abi.encodeWithSelector(SealPool.NotPoolManager.selector, address(this)));
        pool.registerPosition(usdc, 1);
        vm.expectRevert(SealPool.PositionNotRegistered.selector);
        pool.deposit(usdc, 1e6, bytes32(uint256(1)), 1, bytes32(0));
        _activate();
    }

    function test_managerListsExactlyTheLaunchPositions() public {
        assertEq(pool.nextIndex(), 0);
        assertEq(intents.feeBps(), 0);
        vm.expectRevert(SealPool.BadMode.selector);
        pool.positionId(weth, 1);
        vm.prank(address(manager));
        vm.expectRevert(SealPool.AlreadyRegistered.selector);
        pool.registerPosition(usdc, 1);
        address receipt = pool.aTokenOf(usdc);
        vm.prank(address(manager));
        vm.expectRevert(SealPool.BadToken.selector);
        pool.registerPosition(receipt, 0);
    }

    /// Exercise the actual token code of every launch position, including tokens with no
    /// ERC-20 return value. Idle deposits remain present throughout each Aave round trip.
    function test_everyListedAssetDepositsAndExits() public {
        for (uint256 i; i < assets.length; ++i) {
            Asset memory asset = assets[i];
            address token = asset.token;
            Note memory idle = _deposit(alice, token, asset.unit, 0);
            if (asset.receipt != address(0)) {
                Note memory earning = _deposit(bob, token, asset.unit, 1);
                assertEq(earning.shares, asset.unit * pool.VIRTUAL_SHARES());
                assertEq(_balance(token, address(pool)), asset.unit);
                uint256 accrued = _accruedBalance(asset);
                uint256 paid = _withdraw(earning, bob, token, payee);
                assertApproxEqAbs(paid, accrued, 3);
                assertLe(IERC20(asset.receipt).balanceOf(address(pool)), 3);
                assertEq(_balance(token, address(pool)), asset.unit);
            }
            assertEq(_withdraw(idle, alice, token, payee), asset.unit);
            assertEq(_balance(token, address(pool)), 0);
        }
    }

    // Check the reserve's own index and scaled balance independently of the pool's quotes.
    function _accruedBalance(Asset memory asset) private returns (uint256 value) {
        address reserve = asset.token == address(0) ? weth : asset.token;
        IScaledReceipt receipt = IScaledReceipt(asset.receipt);
        uint256 scaled = receipt.scaledBalanceOf(address(pool));
        uint256 before = aave.getReserveNormalizedIncome(reserve);
        uint256 rate = aave.getReserveData(reserve).currentLiquidityRate;
        vm.warp(vm.getBlockTimestamp() + 30 days);
        uint256 income = aave.getReserveNormalizedIncome(reserve);
        if (rate == 0) assertEq(income, before);
        else assertGt(income, before);
        assertEq(receipt.scaledBalanceOf(address(pool)), scaled);
        value = receipt.balanceOf(address(pool));
        assertApproxEqAbs(value, scaled * income / 1e27, 1);
    }

    function _convert(Note memory source, uint256 dest) private returns (Note memory result) {
        result = _blank();
        bytes32 action = converter.convertHash(dest, result.pre);
        Proof memory auth = _provePublic(source, address(converter), action, vm.getBlockTimestamp() + 1 days, 0);
        vm.prank(alice);
        (bytes32 cm, uint256 shares) =
            converter.convert(auth.proof, auth.pv, address(0), 0, dest, result.pre, 0, 0, auth.expiry);
        _sync();
        result = _fund(result, dest, shares);
        assertEq(cm, result.cm);
        assertTrue(pool.nullifierSpent(auth.nullifier));
        assertEq(pool.totalShares(source.id), 0);
        assertEq(pool.totalShares(dest), shares);
    }

    function _checkConversion(address token, uint256 amount) private {
        Note memory deposit = _deposit(alice, token, amount, 0);
        Note memory earning = _convert(deposit, pool.positionId(token, 1));
        assertEq(_balance(token, address(converter)), 0);
        assertEq(_balance(token, address(pool)), 0);
        vm.warp(vm.getBlockTimestamp() + 30 days);
        uint256 expected = pool.previewRedeem(earning.id, earning.shares);
        assertGt(expected, amount);
        Note memory idle = _convert(earning, deposit.id);
        assertEq(idle.shares, expected);
        assertEq(_balance(token, address(converter)), 0);
        assertEq(_balance(token, address(pool)), expected);
        vm.warp(vm.getBlockTimestamp() + 30 days);
        assertEq(_withdraw(idle, alice, token, payee), expected);
    }

    function test_usdcEarnsOnlyWhileInAaveMode() public {
        _checkConversion(usdc, 1000e6);
    }

    function test_nativeEthEarnsOnlyWhileInAaveMode() public {
        _checkConversion(address(0), 1 ether);
        assertEq(IERC20(weth).balanceOf(address(pool)), 0);
    }

    function test_sendEarningSharesAndRedeemWithInterest() public {
        Note memory deposit = _deposit(alice, usdc, 4000e6, 1);
        IScaledReceipt receipt = IScaledReceipt(pool.aTokenOf(usdc));
        uint256 scaled = receipt.scaledBalanceOf(address(pool));
        uint256 index = aave.getReserveNormalizedIncome(usdc);
        vm.warp(vm.getBlockTimestamp() + 15 days);
        Note memory credit = _fund(_blank(), deposit.id, deposit.shares);
        Proof memory transfer = _prove(deposit, credit, address(0), 0, vm.getBlockTimestamp() + 1 days, 0);
        _submit(alice, transfer, address(0), 0);
        assertEq(pool.totalShares(deposit.id), deposit.shares);
        assertEq(receipt.scaledBalanceOf(address(pool)), scaled);
        assertEq(IERC20(usdc).balanceOf(bob), 0);
        vm.warp(vm.getBlockTimestamp() + 15 days);
        assertGt(aave.getReserveNormalizedIncome(usdc), index);
        assertGt(receipt.balanceOf(address(pool)), 4000e6);
        uint256 paid = _withdraw(credit, bob, usdc, payee);
        assertGt(paid, 4000e6);
        assertEq(pool.totalShares(deposit.id), 0);
        assertLe(receipt.balanceOf(address(pool)), 3);
        emit log_named_uint("USDC interest after 30 days (base units)", paid - 4000e6);
    }

    function test_partialSendAndChangeShareAccruedYield() public {
        Note memory deposit = _deposit(alice, usdc, 4000e6, 1);
        vm.warp(vm.getBlockTimestamp() + 30 days);
        Note memory credit = _fund(_blank(), deposit.id, deposit.shares / 4);
        Proof memory transfer = _prove(deposit, credit, address(0), 0, vm.getBlockTimestamp() + 1 days, 0);
        _submit(alice, transfer, address(0), 0);
        assertEq(pool.totalShares(deposit.id), transfer.change.shares + credit.shares);
        vm.warp(vm.getBlockTimestamp() + 30 days);
        uint256 accrued = IERC20(pool.aTokenOf(usdc)).balanceOf(address(pool));
        uint256 sent = _withdraw(credit, bob, usdc, bob);
        uint256 retained = _withdraw(transfer.change, alice, usdc, alice);
        assertGt(sent, 1000e6);
        assertApproxEqAbs(retained, sent * 3, 4);
        assertApproxEqAbs(retained + sent, accrued, 4);
        assertEq(pool.totalShares(deposit.id), 0);
    }

    function test_twoDepositorsEnterAtDifferentExchangeRates() public {
        Note memory first = _deposit(alice, usdc, 1000e6, 1);
        vm.warp(vm.getBlockTimestamp() + 90 days);
        uint256 firstClaim = pool.previewRedeem(first.id, first.shares);
        assertGt(firstClaim, 1000e6);
        Note memory second = _deposit(bob, usdc, 1000e6, 1);
        assertLt(second.shares, first.shares);
        assertApproxEqAbs(pool.previewRedeem(first.id, first.shares), firstClaim, 2);
        vm.warp(vm.getBlockTimestamp() + 30 days);
        uint256 reserveAssets = IERC20(pool.aTokenOf(usdc)).balanceOf(address(pool));
        uint256 paidSecond = _withdraw(second, bob, usdc, bob);
        uint256 paidFirst = _withdraw(first, alice, usdc, alice);
        assertGt(paidSecond, 1000e6);
        assertGt(paidFirst, firstClaim);
        assertGt(paidFirst, paidSecond);
        assertApproxEqAbs(paidFirst + paidSecond, reserveAssets, 4);
    }

    function test_splitAaveWithdrawalPaysTheQuotedNetAndFee() public {
        Note memory note = _deposit(alice, usdc, 2000e6, 1);
        vm.warp(vm.getBlockTimestamp() + 30 days);
        uint256 fee = 1_234_567;
        uint256 gross = pool.previewPayout(note.id, note.shares, payee, relay, fee);
        assertGt(gross, 2000e6);
        Proof memory withdrawal = _provePublic(note, payee, 0, vm.getBlockTimestamp() + 1 days, fee);
        _submit(relay, withdrawal, payee, fee);
        assertEq(IERC20(usdc).balanceOf(payee), gross - fee);
        assertEq(IERC20(usdc).balanceOf(relay), fee);
        assertEq(IERC20(usdc).balanceOf(address(pool)), 0);
        assertEq(pool.totalShares(note.id), 0);
        assertLe(IERC20(pool.aTokenOf(usdc)).balanceOf(address(pool)), 4);
    }

    /// The depositor has only a local note and the public event stream. The destination is
    /// a different address. No relayer calls, relayer fee, prior exit proof or service are needed.
    function test_selfSubmitAfterAYearWithoutRelayer() public {
        vm.deal(alice, 0.1 ether); // The user supplies their own gas.
        Note memory note = _deposit(alice, usdc, 10_000e6, 1);
        bytes32 root = pool.currentRoot();
        uint256 depositTime = vm.getBlockTimestamp();
        uint256 index = aave.getReserveNormalizedIncome(usdc);
        vm.warp(depositTime + 365 days);
        assertGt(aave.getReserveNormalizedIncome(usdc), index);
        assertEq(_balance(usdc, alice), 0);
        assertFalse(pool.knownRoot(root));
        uint256 paid = _withdraw(note, alice, usdc, payee);
        assertEq(pool.rootTime(root), vm.getBlockTimestamp());
        assertGt(paid, 10_000e6);
        assertEq(_balance(usdc, alice), 0);
        assertEq(_balance(usdc, relay), 0);
        assertEq(pool.totalShares(note.id), 0);
        emit log_named_uint("Self-submitted USDC payout after one year (base units)", paid);
    }

    /// A new deposit can arrive between proving and submitting. An uncommitted stale root
    /// requires a fresh proof, but the note remains spendable from the updated event history.
    function test_selfSubmitRetriesAfterTheTreeMovesWithoutRelayer() public {
        Note memory note = _deposit(alice, usdc, 1000e6, 1);
        vm.warp(vm.getBlockTimestamp() + 30 days);
        Proof memory stale = _provePublic(note, payee, 0, vm.getBlockTimestamp() + 1 days, 0);
        bytes32 root = pool.currentRoot();
        assertFalse(pool.knownRoot(root));
        _deposit(bob, weth, 0.5 ether, 0);
        assertNotEq(pool.currentRoot(), root);
        vm.expectRevert(SealPool.UnknownRoot.selector);
        _transact(alice, stale, payee, 0);
        assertFalse(pool.nullifierSpent(stale.nullifier));
        assertEq(pool.totalShares(note.id), note.shares);
        assertEq(_balance(usdc, payee), 0);
        assertGt(_withdraw(note, alice, usdc, payee), 1000e6);
        assertTrue(pool.nullifierSpent(stale.nullifier));
    }

    /// Committing the deposit root lets a user prepare an exit that survives intervening
    /// activity. The share count is fixed and the payout uses the later balance.
    function test_preparedNativeExitAfterAccrualWithoutRelayer() public {
        Note memory note = _deposit(alice, address(0), 1 ether, 1);
        vm.prank(alice);
        bytes32 root = pool.commitRoot();
        assertTrue(pool.knownRoot(root));
        Proof memory exit = _provePublic(note, payee, 0, vm.getBlockTimestamp() + 365 days, 0);
        uint256 original = pool.previewRedeem(note.id, note.shares);
        _deposit(bob, weth, 0.5 ether, 0);
        assertNotEq(pool.currentRoot(), root);
        vm.warp(vm.getBlockTimestamp() + 180 days);
        uint256 gross = pool.previewRedeem(note.id, note.shares);
        assertGt(gross, original);
        _submit(alice, exit, payee, 0);
        assertEq(payee.balance, gross);
        assertEq(pool.pending(payee), 0);
        assertEq(IERC20(weth).balanceOf(address(pool)), 0.5 ether);
        assertEq(address(pool).balance, 0);
        assertEq(pool.totalShares(note.id), 0);
        emit log_named_uint("Self-submitted native ETH payout after 180 days (wei)", gross);
    }

    function _order(
        Note memory sell,
        uint256 buyPosition,
        bytes32 pre,
        uint256 price
    ) private returns (Intent[] memory orders) {
        uint64 start = SafeCast.toUint64(vm.getBlockTimestamp());
        IntentTerms memory terms = IntentTerms({
            sellPosition: sell.id,
            sellShares: SafeCast.toUint128(sell.shares),
            buyPosition: buyPosition,
            startAmount: SafeCast.toUint128(price),
            endAmount: SafeCast.toUint128(price),
            auctionStart: start,
            auctionEnd: start,
            expiresAt: start + 7 days,
            receivePrecommitment: pre,
            nonce: keccak256(abi.encode(sell.cm, pre))
        });
        bytes32 hash = intents.intentHash(terms);
        Proof memory auth = _provePublic(sell, address(intents), hash, terms.expiresAt, 0);
        orders = new Intent[](1);
        orders[0] = Intent({terms: terms, proof: auth.proof, pv: auth.pv, memoHash: 0, hint: 0});
        (bytes32 orderId, uint256 credit, uint256 due) = intents.validate(orders[0]);
        assertEq(orderId, hash);
        assertEq(credit, price);
        assertEq(due, price);
    }

    /// Use the chain's Uniswap V3 0.05% USDC/WETH market. The route spends the actual USDC
    /// redemption including interest, unwraps the output and supplies ETH back into Aave.
    function test_marketSwapFromAaveUsdcToAaveEth() public {
        Note memory sold = _deposit(alice, usdc, 1000e6, 1);
        vm.warp(vm.getBlockTimestamp() + 7 days);
        uint256 amount = pool.previewRedeem(sold.id, sold.shares);
        assertGt(amount, 1000e6);
        address quoter = base ? 0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a : vm.parseJsonAddress(profile, ".quoter");
        address router =
            base ? 0x2626664c2603336E57B271c5C0b26F421741e481 : vm.parseJsonAddress(profile, ".externalRecipe.router");
        (uint256 market, uint160 afterPrice,, uint256 gasEstimate) = IForkQuoter(quoter)
            .quoteExactInputSingle(
                IForkQuoter.Params({tokenIn: usdc, tokenOut: weth, amountIn: amount, fee: 500, sqrtPriceLimitX96: 0})
            );
        assertGt(afterPrice, 0);
        assertGt(gasEstimate, 0);
        uint256 credit = market * 995 / 1000;
        uint256 buyId = pool.positionId(address(0), 1);
        Note memory received = _blank();
        Intent[] memory orders = _order(sold, buyId, received.pre, credit);
        IForkRouter.Params memory params = IForkRouter.Params({
            tokenIn: usdc,
            tokenOut: weth,
            fee: 500,
            recipient: address(solver),
            amountIn: amount,
            amountOutMinimum: credit,
            sqrtPriceLimitX96: 0
        });
        RouteCall[] memory route = new RouteCall[](2);
        route[0] = RouteCall({
            target: router,
            data: abi.encodeCall(IForkRouter.exactInputSingle, (params)),
            token: usdc,
            allowance: amount,
            value: 0
        });
        route[1] = RouteCall({
            target: weth, data: abi.encodeCall(IWETH.withdraw, (market)), token: address(0), allowance: 0, value: 0
        });
        vm.prank(bob);
        IntentFill[] memory fills = solver.fill(orders, route);
        _sync();
        assertEq(fills[0].sellAmount, amount);
        assertEq(fills[0].credit, credit);
        assertEq(bob.balance, market - credit);
        assertEq(pool.totalShares(sold.id), 0);
        assertEq(IERC20(usdc).allowance(address(solver), router), 0);
        assertEq(IERC20(usdc).balanceOf(address(solver)), 0);
        assertEq(IERC20(weth).balanceOf(address(solver)), 0);
        assertEq(address(solver).balance, 0);
        assertEq(address(intents).balance, 0);
        received = _fund(received, buyId, pool.totalShares(buyId));
        assertApproxEqAbs(pool.previewRedeem(buyId, received.shares), credit, 3);
        vm.warp(vm.getBlockTimestamp() + 30 days);
        assertGt(_withdraw(received, alice, address(0), payee), credit);
    }

    /// A resting order fixes the buy amount while its earning shares continue to appreciate.
    function test_fixedLimitOrderWaitsForFullPriceAndCreditsEarningUsdc() public {
        Note memory sold = _deposit(alice, address(0), 1 ether, 1);
        uint256 buyId = pool.positionId(usdc, 1);
        uint256 price = 3000e6;
        Note memory received = _blank();
        // A resting order must remain fillable after other users change the tree.
        vm.prank(alice);
        bytes32 root = pool.commitRoot();
        Intent[] memory orders = _order(sold, buyId, received.pre, price);
        _deposit(payee, weth, 0.5 ether, 0);
        assertNotEq(pool.currentRoot(), root);
        vm.warp(vm.getBlockTimestamp() + 3 days);
        uint256 redemption = pool.previewRedeem(sold.id, sold.shares);
        assertGt(redemption, 1 ether);
        deal(usdc, bob, price);
        vm.startPrank(bob);
        SafeERC20.forceApprove(IERC20(usdc), address(intents), price - 1);
        vm.expectRevert(IntentAdapter.TokenCallFailed.selector);
        intents.fill(orders, "");
        assertEq(pool.totalShares(sold.id), sold.shares);
        assertEq(pool.totalShares(buyId), 0);
        assertEq(bob.balance, 0);
        SafeERC20.forceApprove(IERC20(usdc), address(intents), price);
        vm.recordLogs();
        IntentFill[] memory fills = intents.fill(orders, "");
        vm.stopPrank();
        _sync();
        assertEq(fills[0].sellAmount, redemption);
        assertEq(fills[0].credit, price);
        assertEq(bob.balance, redemption);
        assertEq(pool.totalShares(sold.id), 0);
        assertEq(IERC20(usdc).balanceOf(address(intents)), 0);
        assertEq(IERC20(usdc).balanceOf(bob), 0);
        received = _fund(received, buyId, pool.totalShares(buyId));
        assertApproxEqAbs(pool.previewRedeem(buyId, received.shares), price, 3);
        vm.warp(vm.getBlockTimestamp() + 30 days);
        assertGt(_withdraw(received, alice, usdc, payee), price);
    }

    function test_expiredLimitOrderLeavesTheOwnerFreeToExitWithoutRelayer() public {
        Note memory sold = _deposit(alice, usdc, 3000e6, 1);
        Intent[] memory orders = _order(sold, pool.positionId(address(0), 1), _blank().pre, 1 ether);
        bytes32 id = intents.intentHash(orders[0].terms);
        vm.warp(orders[0].terms.expiresAt + 1);
        vm.expectRevert(abi.encodeWithSelector(IntentAdapter.IntentExpired.selector, id));
        intents.fill(orders, "");
        assertEq(pool.totalShares(sold.id), sold.shares);
        assertGt(_withdraw(sold, alice, usdc, payee), 3000e6);
        assertEq(pool.totalShares(sold.id), 0);
    }

    function _leg(
        Note memory give,
        Note memory payment,
        bytes32 hash,
        uint256 deadline
    ) private returns (RfqAdapter.Leg memory leg) {
        Proof memory auth = _prove(give, payment, address(rfq), hash, deadline, 0);
        leg.proof = auth.proof;
        leg.pv = auth.pv;
    }

    /// RFQ transfers both private positions without redeeming or resupplying either reserve.
    /// Each counterparty can then spend the exact note received and withdraw its accrued assets.
    function test_rfqExchangesAccruingPositionsAndBothRecipientsExit() public {
        Note memory maker = _deposit(alice, usdc, 3000e6, 1);
        Note memory taker = _deposit(bob, address(0), 1 ether, 1);
        Note memory toMaker = _fund(_blank(), taker.id, taker.shares);
        Note memory toTaker = _fund(_blank(), maker.id, maker.shares);
        vm.warp(vm.getBlockTimestamp() + 30 days);
        RfqAdapter.Terms memory terms = RfqAdapter.Terms({
            makerNote: toMaker.cm,
            takerNote: toTaker.cm,
            deadline: vm.getBlockTimestamp() + 1 hours,
            nonce: bytes32(uint256(1))
        });
        bytes32 hash = rfq.tradeHash(terms.makerNote, terms.takerNote, terms.deadline, terms.nonce);
        RfqAdapter.Leg memory giveUsdc = _leg(maker, toTaker, hash, terms.deadline);
        RfqAdapter.Leg memory giveEth = _leg(taker, toMaker, hash, terms.deadline);
        uint256 beforeUsdc = IERC20(pool.aTokenOf(usdc)).balanceOf(address(pool));
        uint256 beforeEth = IERC20(pool.aTokenOf(weth)).balanceOf(address(pool));
        vm.prank(bob);
        assertEq(rfq.settle(giveUsdc, giveEth, terms), hash);
        _sync();
        assertEq(pool.totalShares(maker.id), maker.shares);
        assertEq(pool.totalShares(taker.id), taker.shares);
        assertEq(IERC20(pool.aTokenOf(usdc)).balanceOf(address(pool)), beforeUsdc);
        assertEq(IERC20(pool.aTokenOf(weth)).balanceOf(address(pool)), beforeEth);
        vm.warp(vm.getBlockTimestamp() + 30 days);
        assertGt(_withdraw(toMaker, alice, address(0), alice), 1 ether);
        assertGt(_withdraw(toTaker, bob, usdc, bob), 3000e6);
        assertEq(pool.totalShares(maker.id), 0);
        assertEq(pool.totalShares(taker.id), 0);
    }
}
