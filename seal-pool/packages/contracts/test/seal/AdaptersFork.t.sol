// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { Test, console } from "forge-std/Test.sol";
import { SealPool, IWETH } from "../../src/contracts/seal/pool/SealPool.sol";
import { IAaveV3 } from "../../src/contracts/seal/pool/IAaveV3.sol";
import { IConsolidateVerifier } from "../../src/contracts/seal/verifiers/IConsolidateVerifier.sol";
import { TransactPV } from "../../src/contracts/seal/verifiers/TransactPV.sol";
import { IntentAdapter, IntentTerms, Intent } from "../../src/contracts/seal/adapters/IntentAdapter.sol";
import { IntentFill } from "../../src/contracts/seal/routing/IIntentSolver.sol";
import { SealRouteSolver, RouteCall } from "../../src/contracts/seal/routing/SealRouteSolver.sol";
import { ConvertAdapter } from "../../src/contracts/seal/adapters/ConvertAdapter.sol";
import { SealDepositAddressFactory } from "../../src/contracts/seal/deposit-addresses/SealDepositAddressFactory.sol";
import { DepositTerms } from "../../src/contracts/seal/deposit-addresses/SealDepositAddress.sol";
import { MockTransactVerifier } from "./mocks/MockTransactVerifier.sol";
import { ISwapRouter02 } from "./mocks/MockUniswapV3.sol";

interface IERC20F {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
    function transfer(address, uint256) external returns (bool);
    function allowance(address, address) external view returns (uint256);
}

interface IQuoterV2 {
    struct QuoteExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint256 amountIn;
        uint24 fee;
        uint160 sqrtPriceLimitX96;
    }

    function quoteExactInputSingle(QuoteExactInputSingleParams memory params)
        external
        returns (uint256 amountOut, uint160, uint32, uint256);
}

/// The route solver, ConvertAdapter and deposit addresses against Ethereum mainnet: real USDC,
/// WETH, Uniswap V3 (SwapRouter02) and Aave V3; only proof verification is mocked. Runs only when
/// `ETH_RPC_URL` is set (optionally `FORK_BLOCK`); skipped otherwise.
contract AdaptersForkTest is Test {
    address internal constant USDC = 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48;
    address internal constant WETH = 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2;
    address internal constant AAVE_POOL = 0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2;
    address internal constant ROUTER = 0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45;
    address internal constant QUOTER = 0x61fFE014bA17989E743c5F6cB21bF9697530B21e;

    SealPool internal pool;
    IntentAdapter internal intents;
    SealRouteSolver internal rs;
    ConvertAdapter internal conv;
    SealDepositAddressFactory internal factory;
    uint256 internal nonce = 1;
    uint256 internal usdcIdle = uint256(uint160(USDC));
    uint256 internal usdcAave = uint256(uint160(USDC)) | (1 << 160);
    uint256 internal wethIdle = uint256(uint160(WETH));
    uint256 internal ethIdle = 0;
    uint256 internal ethAave = 1 << 160;

    function setUp() public {
        string memory rpc = vm.envOr("ETH_RPC_URL", string(""));
        if (bytes(rpc).length == 0) {
            vm.skip(true);
            return;
        }
        uint256 blk = vm.envOr("FORK_BLOCK", uint256(0));
        if (blk == 0) vm.createSelectFork(rpc);
        else vm.createSelectFork(rpc, blk);
        pool = new SealPool(
            new MockTransactVerifier(),
            deployCode("Poseidon1KB16.sol:Poseidon1KB16"),
            IAaveV3(AAVE_POOL),
            IWETH(WETH),
            address(0),
            IConsolidateVerifier(address(0)),
            address(this)
        );
        // This test is the pool manager: list the positions the tests use.
        pool.registerPosition(USDC, 0);
        pool.registerPosition(USDC, 1);
        pool.registerPosition(WETH, 0);
        pool.registerPosition(address(0), 0);
        pool.registerPosition(address(0), 1);
        intents = new IntentAdapter(pool);
        rs = new SealRouteSolver(intents);
        conv = new ConvertAdapter(pool);
        factory = new SealDepositAddressFactory(pool);
        deal(USDC, address(this), 1_000_000e6);
        IERC20F(USDC).approve(address(pool), type(uint256).max);
        pool.deposit(USDC, 100_000e6, digest(nonce++), 0, bytes32(0));
        pool.deposit(USDC, 100_000e6, digest(nonce++), 1, bytes32(0));
        pool.deposit{ value: 3 ether }(address(0), 3 ether, digest(nonce++), 0, bytes32(0));
        pool.deposit{ value: 3 ether }(address(0), 3 ether, digest(nonce++), 1, bytes32(0));
    }

    function digest(uint256 seed) internal pure returns (bytes32) {
        return bytes32(
            (uint256(keccak256(abi.encode("fork digest", seed)))
                    & 0x3fffffff3fffffff3fffffff3fffffff3fffffff3fffffff3fffffff3fffffff) | 1
        );
    }

    function encodeStatement(uint256 id, uint256 shares, TransactPV.Ctx memory context)
        internal
        returns (uint256[76] memory)
    {
        TransactPV.Statement memory statement;
        statement.root = pool.commitRoot();
        statement.nullifiers[0] = digest(nonce++);
        statement.nullifiers[1] = digest(nonce++);
        statement.commitments[0] = digest(nonce++);
        statement.commitments[1] = digest(nonce++);
        statement.pubPositionId = id;
        statement.publicOut = shares;
        return TransactPV.encode(statement, address(pool), context);
    }

    function intent(uint256 sell, uint128 shares, uint256 buy, uint128 amount)
        internal
        returns (Intent[] memory list)
    {
        IntentTerms memory orderTerms;
        orderTerms.sellPosition = sell;
        orderTerms.sellShares = shares;
        orderTerms.buyPosition = buy;
        orderTerms.startAmount = amount;
        orderTerms.endAmount = amount;
        orderTerms.auctionStart = uint64(block.timestamp);
        orderTerms.auctionEnd = uint64(block.timestamp + 60);
        orderTerms.expiresAt = uint64(block.timestamp + 120);
        orderTerms.receivePrecommitment = digest(nonce++);
        orderTerms.nonce = bytes32(nonce++);
        list = new Intent[](1);
        list[0].terms = orderTerms;
        list[0].memoHash = keccak256("fork memo");
        list[0].pv = encodeStatement(
            sell,
            shares,
            TransactPV.Ctx(
                address(intents),
                address(0),
                0,
                intents.intentHash(orderTerms),
                list[0].memoHash,
                list[0].hint,
                orderTerms.expiresAt
            )
        );
    }

    function swap(address inputToken, address tOut, uint256 amountIn)
        internal
        view
        returns (RouteCall memory)
    {
        ISwapRouter02.ExactInputSingleParams memory params =
            ISwapRouter02.ExactInputSingleParams(inputToken, tOut, 500, address(rs), amountIn, 0, 0);
        return RouteCall({
            target: ROUTER,
            data: abi.encodeCall(ISwapRouter02.exactInputSingle, (params)),
            token: inputToken,
            allowance: amountIn,
            value: 0
        });
    }

    function quote(address inputToken, address tOut, uint256 amountIn) internal returns (uint256 out) {
        (out,,,) = IQuoterV2(QUOTER)
            .quoteExactInputSingle(
                IQuoterV2.QuoteExactInputSingleParams(inputToken, tOut, amountIn, 500, 0)
            );
    }

    /// 10,000 USDC (idle) sold for WETH (idle) at 99.5% of the Uniswap V3 quote, by a solver with
    /// no capital; the caller keeps the spread.
    function test_fork_route_solver_usdc_to_weth() public {
        uint256 market = quote(USDC, WETH, 10_000e6);
        // forge-lint: disable-next-line(unsafe-typecast)
        uint128 limit = uint128(market * 995 / 1000);
        Intent[] memory list = intent(usdcIdle, 10_000e6, wethIdle, limit);
        RouteCall[] memory route = new RouteCall[](1);
        route[0] = swap(USDC, WETH, 10_000e6);
        uint256 before = IERC20F(WETH).balanceOf(address(this));
        uint256 gasBefore = gasleft();
        IntentFill[] memory fills = rs.fill(list, route);
        console.log("fork: route solver fill, USDC -> WETH (V3)", gasBefore - gasleft());
        assertEq(fills[0].sellAmount, 10_000e6);
        assertEq(pool.totalShares(wethIdle), limit);
        assertEq(IERC20F(WETH).balanceOf(address(this)) - before, market - limit);
        assertEq(IERC20F(WETH).balanceOf(address(rs)) + IERC20F(USDC).balanceOf(address(rs)), 0);
        assertEq(IERC20F(USDC).allowance(address(rs), ROUTER), 0);
        assertEq(IERC20F(WETH).allowance(address(rs), address(intents)), 0);
    }

    /// 1 ETH (idle) sold for USDC into Aave: the route wraps the ETH and swaps WETH on V3.
    function test_fork_route_solver_eth_to_usdc_aave() public {
        uint256 market = quote(WETH, USDC, 1 ether);
        // forge-lint: disable-next-line(unsafe-typecast)
        uint128 limit = uint128(market * 99 / 100);
        Intent[] memory list = intent(ethIdle, 1 ether, usdcAave, limit);
        RouteCall[] memory route = new RouteCall[](2);
        route[0] = RouteCall({
            target: WETH,
            data: abi.encodeWithSignature("deposit()"),
            token: address(0),
            allowance: 0,
            value: 1 ether
        });
        route[1] = swap(WETH, USDC, 1 ether);
        uint256 shares = pool.totalShares(usdcAave);
        uint256 before = IERC20F(USDC).balanceOf(address(this));
        rs.fill(list, route);
        assertGt(pool.totalShares(usdcAave), shares);
        assertEq(IERC20F(USDC).balanceOf(address(this)) - before, market - limit);
        assertEq(address(rs).balance, 0);
    }

    function _convert(uint256 from, uint256 shares, uint256 to)
        internal
        returns (uint256 out, uint256 g)
    {
        bytes32 precommitment = digest(nonce++);
        uint256 expiry = block.timestamp + 600;
        bytes32 memo = keccak256("convert");
        uint256[76] memory values = encodeStatement(
            from,
            shares,
            TransactPV.Ctx(
                address(conv), address(0), 0, conv.convertHash(to, precommitment), memo, bytes32(0), expiry
            )
        );
        g = gasleft();
        (, out) = conv.convert(hex"", values, address(0), 0, to, precommitment, memo, bytes32(0), expiry);
        g -= gasleft();
    }

    /// USDC idle -> Aave -> idle, and ETH idle -> Aave -> idle, through real Aave V3.
    function test_fork_convert() public {
        uint256 aShares = pool.totalShares(usdcAave);
        (uint256 got, uint256 g) = _convert(usdcIdle, 10_000e6, usdcAave);
        console.log("fork: convert USDC idle -> Aave", g);
        assertEq(pool.totalShares(usdcAave), aShares + got);
        uint256 back = pool.previewRedeem(usdcAave, got);
        assertApproxEqAbs(back, 10_000e6, 2);
        (got, g) = _convert(usdcAave, got, usdcIdle);
        console.log("fork: convert USDC Aave -> idle", g);
        assertEq(got, back);
        (got, g) = _convert(ethIdle, 1 ether, ethAave);
        console.log("fork: convert ETH idle -> Aave ", g);
        (got, g) = _convert(ethAave, got, ethIdle);
        console.log("fork: convert ETH Aave -> idle ", g);
        assertApproxEqAbs(got, 1 ether, 2);
        assertEq(IERC20F(USDC).balanceOf(address(conv)), 0);
        assertEq(address(conv).balance, 0);
    }

    /// Redeem a share of the native ETH Aave position through the live WETH reserve.
    function test_fork_relayed_eth_redemption_from_aave() public {
        address payee = makeAddr("ETH payee");
        address relay = makeAddr("ETH relayer");
        address submitter = makeAddr("ETH submitter");
        uint256 supply = pool.totalShares(ethAave);
        uint256 burn = supply / 3;
        uint256 amount = pool.previewRedeem(ethAave, burn);
        uint256 fee = 0.01 ether;
        TransactPV.Ctx memory context = TransactPV.Ctx(
            payee,
            relay,
            fee,
            bytes32(0),
            keccak256("ETH redemption"),
            bytes32(0),
            block.timestamp + 600
        );
        uint256[76] memory values = encodeStatement(ethAave, burn, context);
        uint256 idleBefore = address(pool).balance;

        vm.prank(submitter);
        pool.transact(
            hex"",
            values,
            payee,
            relay,
            fee,
            context.actionHash,
            context.memoHash,
            context.hint,
            context.expiry
        );

        assertEq(payee.balance, amount - fee);
        assertEq(relay.balance, fee);
        assertEq(address(pool).balance, idleBefore);
        assertEq(pool.totalShares(ethAave), supply - burn);
        assertEq(IERC20F(WETH).balanceOf(address(pool)), 0);
    }

    /// A USDC deposit address on mainnet: idle only; an exchange transfer swept into a note.
    function test_fork_deposit_address() public {
        DepositTerms memory depositTerms = DepositTerms({
            position: usdcIdle,
            precommitment: digest(nonce++),
            hint: bytes32(0),
            maxFee: 5e6,
            maxFeeBps: 50,
            rescuer: address(0xbeef)
        });
        address account = factory.addressOf(depositTerms);
        assertTrue(IERC20F(USDC).transfer(account, 2000e6));
        address sweeper = makeAddr("sweeper");
        vm.prank(sweeper);
        uint256 gasBefore = gasleft();
        (,, bytes32 commitment, uint256 shares) = factory.sweep(depositTerms, 5e6);
        console.log("fork: deposit address first sweep, USDC idle", gasBefore - gasleft());
        assertEq(shares, 1995e6);
        assertEq(commitment, pool.noteCommitment(usdcIdle, 1995e6, depositTerms.precommitment));
        assertEq(IERC20F(USDC).balanceOf(sweeper), 5e6);
        depositTerms.position = usdcAave;
        vm.expectRevert(
            abi.encodeWithSelector(
                SealDepositAddressFactory.IdlePositionRequired.selector, usdcAave
            )
        );
        factory.addressOf(depositTerms);
    }
}
