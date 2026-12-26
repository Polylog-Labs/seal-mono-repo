// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@oz/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";

import {IUniswapV3Factory} from "../../src/contracts/margin/IMarginSwap.sol";
import {MarginFees} from "../../src/contracts/margin/MarginFees.sol";
import {IMarginAave, IMarginWETH, MarginTypes} from "../../src/contracts/margin/MarginTypes.sol";
import {SealMarginAccount} from "../../src/contracts/margin/SealMarginAccount.sol";
import {SealPublicMarginAdapter} from "../../src/contracts/margin/SealPublicMarginAdapter.sol";
import {IAaveV3} from "../../src/contracts/seal/pool/IAaveV3.sol";
import {IWETH, SealPool} from "../../src/contracts/seal/pool/SealPool.sol";
import {TransactPV} from "../../src/contracts/seal/verifiers/TransactPV.sol";
import {MockTransactVerifier} from "./mocks/MockTransactVerifier.sol";
import {PoolMarginBase} from "./SealPoolMarginAdapter.t.sol";

/// Aave calls that anyone can make, for any account.
interface IForkAave {
    function ADDRESSES_PROVIDER() external view returns (address);
    function getReserveData(address asset) external view returns (IAaveV3.ReserveData memory);
    function getUserConfiguration(address user) external view returns (uint256);
    function getUserAccountData(address user)
        external
        view
        returns (uint256, uint256, uint256, uint256, uint256, uint256);
    function getUserEMode(address user) external view returns (uint256);
    function supply(address asset, uint256 amount, address onBehalfOf, uint16 referralCode) external;
}

interface IForkAaveProvider {
    // forge-lint: disable-next-line(mixed-case-function)
    function getACLManager() external view returns (address);
    function getPoolConfigurator() external view returns (address);
    function getPriceOracle() external view returns (address);
}

interface IForkAaveAcl {
    function isEmergencyAdmin(address admin) external view returns (bool);
    function isPoolAdmin(address admin) external view returns (bool);
    function isRiskAdmin(address admin) external view returns (bool);
}

interface IForkAaveConfigurator {
    function setReserveFreeze(address asset, bool freeze) external;
}

interface IForkAaveOracle {
    function getAssetPrice(address asset) external view returns (uint256);
    function getSourceOfAsset(address asset) external view returns (address);
}

interface IForkPriceFeed {
    function latestAnswer() external view returns (int256);
}

/// Aave's Errors.LtvValidationFailed.
error LtvValidationFailed();

/// Real Aave and Uniswap state on Ethereum or Base. Pass --fork-url for either chain, or set ETH_RPC_URL
/// and optionally FORK_BLOCK for Ethereum, like the other margin fork suites.
abstract contract MarginForkSetup is Test {
    using SafeERC20 for IERC20;

    bool internal eth;
    IForkAave internal lending;
    IUniswapV3Factory internal uniswap;
    IForkAaveConfigurator internal configurator;
    IForkAaveOracle internal oracle;
    address internal wrappedEth;
    address internal usdc;
    address internal wstEth;
    /// WBTC on Ethereum, cbBTC on Base.
    address internal btc;
    address internal cbEth;
    uint24 internal btcUsdcFee;
    address internal stranger = makeAddr("stranger");
    address internal riskAdmin = makeAddr("simulated Aave risk admin");

    function selectFork() internal {
        // `--fork-url` selects Ethereum or Base. Otherwise ETH_RPC_URL names an Ethereum RPC, as in the
        // other margin fork suites. The chain ID is read only before any fork is created.
        eth = block.chainid == 1;
        if (!eth && block.chainid != 8453) {
            string memory rpc = vm.envOr("ETH_RPC_URL", string(""));
            vm.skip(bytes(rpc).length == 0);
            uint256 height = vm.envOr("FORK_BLOCK", uint256(0));
            if (height == 0) vm.createSelectFork(rpc);
            else vm.createSelectFork(rpc, height);
            eth = true;
        }
        lending = IForkAave(eth ? 0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2 : 0xA238Dd80C259a72e81d7e4664a9801593F98d1c5);
        uniswap = IUniswapV3Factory(
            eth ? 0x1F98431c8aD98523631AE4a59f267346ea31F984 : 0x33128a8fC17869897dcE68Ed026d694621f6FDfD
        );
        wrappedEth = eth ? 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2 : 0x4200000000000000000000000000000000000006;
        usdc = eth ? 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48 : 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
        wstEth = eth ? 0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0 : 0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452;
        btc = eth ? 0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599 : 0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf;
        cbEth = eth ? 0xBe9895146f7AF43049ca1c1AE358B0541Ea49704 : 0x2Ae3F1Ec7F1F5012CFEab0185bfc7aa3cf0DEc22;
        btcUsdcFee = eth ? 3000 : 500;
        IForkAaveProvider provider = IForkAaveProvider(lending.ADDRESSES_PROVIDER());
        configurator = IForkAaveConfigurator(provider.getPoolConfigurator());
        oracle = IForkAaveOracle(provider.getPriceOracle());
        // Aave governance and its stewards hold these roles. The mock lets the test call the real configurator.
        address acl = provider.getACLManager();
        vm.mockCall(acl, abi.encodeCall(IForkAaveAcl.isRiskAdmin, (riskAdmin)), abi.encode(true));
        vm.mockCall(acl, abi.encodeCall(IForkAaveAcl.isEmergencyAdmin, (riskAdmin)), abi.encode(true));
        vm.mockCall(acl, abi.encodeCall(IForkAaveAcl.isPoolAdmin, (riskAdmin)), abi.encode(true));
    }

    /// A stranger supplies for `account`. Aave counts a first supply as collateral when its LTV allows.
    function supplyFor(address asset, uint256 amount, address account) internal {
        deal(asset, stranger, amount);
        vm.startPrank(stranger);
        IERC20(asset).forceApprove(address(lending), amount);
        lending.supply(asset, amount, account, 0);
        vm.stopPrank();
    }

    /// A stranger transfers aTokens to `account`. Aave never counts a received balance by itself.
    function sendAToken(address asset, uint256 amount, address account) internal {
        supplyFor(asset, 10 ** IERC20Metadata(asset).decimals() / 100, stranger);
        IERC20 aToken = IERC20(lending.getReserveData(asset).aTokenAddress);
        vm.startPrank(stranger);
        aToken.safeTransfer(account, amount);
        vm.stopPrank();
    }

    /// Aave's governance and its guardians freeze reserves. A freeze sets the reserve's LTV to zero.
    function freeze(address asset) internal {
        vm.prank(riskAdmin);
        configurator.setReserveFreeze(asset, true);
        assertEq(lending.getReserveData(asset).configuration & 0xffff, 0);
    }

    function counts(address asset, address account) internal view returns (bool) {
        uint256 id = lending.getReserveData(asset).id;
        return (lending.getUserConfiguration(account) >> (2 * id + 1)) & 1 == 1;
    }

    function healthOf(address account) internal view returns (uint256 health) {
        (,,,,, health) = lending.getUserAccountData(account);
    }

    /// `amount` of `from` in units of `to` at Aave's prices.
    function convert(address from, address to, uint256 amount) internal view returns (uint256) {
        return amount * oracle.getAssetPrice(from) * 10 ** IERC20Metadata(to).decimals()
            / (oracle.getAssetPrice(to) * 10 ** IERC20Metadata(from).decimals());
    }
}

/// Public margin, funded and controlled from a wallet.
abstract contract PublicMarginForkBase is MarginForkSetup {
    using SafeERC20 for IERC20;

    SealPublicMarginAdapter internal adapter;
    address internal user = makeAddr("margin user");

    function setUp() public virtual {
        selectFork();
        adapter = new SealPublicMarginAdapter(
            makeAddr("shielded pool"),
            IMarginAave(address(lending)),
            uniswap,
            new MarginFees(address(this), 0),
            IMarginWETH(eth ? wrappedEth : address(0)),
            IERC20(eth ? wstEth : address(0))
        );
    }

    function action(
        address collateral,
        address debt,
        uint24 fee,
        MarginTypes.Operation operation,
        bytes32 salt
    ) internal view returns (MarginTypes.Action memory a) {
        a.operation = operation;
        a.controller = user;
        a.salt = salt;
        a.account = adapter.accountFor(user, salt);
        a.collateral = collateral;
        a.debt = debt;
        a.poolFee = fee;
        a.deadline = vm.getBlockTimestamp() + 1 hours;
        if (a.account.code.length != 0) a.nonce = SealMarginAccount(a.account).nonce();
    }

    /// Funds and approves the user. Buys `flash` collateral with debt, allowing 2% against Aave's prices.
    function openAction(
        address collateral,
        address debt,
        uint24 fee,
        bytes32 salt,
        uint256 margin,
        uint256 flash
    ) internal returns (MarginTypes.Action memory a) {
        a = action(collateral, debt, fee, MarginTypes.Operation.OPEN, salt);
        a.margin = margin;
        a.flashAmount = flash;
        a.maxDebt = convert(collateral, debt, flash) * 102 / 100;
        a.maxSwapInput = a.maxDebt;
        a.maxFlashFee = flash / 100 + 1;
        fund(collateral, margin);
    }

    function open(
        address collateral,
        address debt,
        uint24 fee,
        bytes32 salt,
        uint256 margin,
        uint256 flash
    ) internal returns (address account) {
        MarginTypes.Action memory a = openAction(collateral, debt, fee, salt, margin, flash);
        run(a);
        return a.account;
    }

    function closeAction(
        address collateral,
        address debt,
        uint24 fee,
        bytes32 salt
    ) internal view returns (MarginTypes.Action memory a) {
        a = action(collateral, debt, fee, MarginTypes.Operation.CLOSE, salt);
        uint256 owed = SealMarginAccount(a.account).debtBalanceOf(debt);
        a.maxDebt = owed * 101 / 100 + 10;
        a.maxFlashFee = owed / 100 + 10;
        a.maxSwapInput = convert(debt, collateral, owed) * 103 / 100 + 10;
        a.maxProtocolFee = type(uint256).max;
    }

    /// Funds and approves the user. WETH margin and a WETH flash loan staked on Lido, in Aave eMode 1.
    function loopAction(bytes32 salt, uint256 margin, uint256 flash) internal returns (MarginTypes.Action memory a) {
        a = action(wstEth, wrappedEth, 100, MarginTypes.Operation.LOOP, salt);
        a.margin = margin;
        a.flashAmount = flash;
        a.maxDebt = flash + flash / 100;
        a.eModeCategory = 1;
        fund(wrappedEth, margin);
    }

    function unloopAction(bytes32 salt) internal view returns (MarginTypes.Action memory a) {
        a = action(wstEth, wrappedEth, 100, MarginTypes.Operation.UNLOOP, salt);
        uint256 owed = SealMarginAccount(a.account).debtBalanceOf(wrappedEth);
        a.maxDebt = type(uint256).max;
        a.maxSwapInput = convert(wrappedEth, wstEth, owed) * 105 / 100;
        a.maxProtocolFee = type(uint256).max;
    }

    function fund(address token, uint256 amount) internal {
        deal(token, user, IERC20(token).balanceOf(user) + amount);
        vm.startPrank(user);
        IERC20(token).forceApprove(address(adapter), type(uint256).max);
        vm.stopPrank();
    }

    function run(MarginTypes.Action memory a) internal returns (uint256 proceeds) {
        vm.prank(user);
        proceeds = adapter.execute(a, "", "");
    }

    function status(address account) internal view returns (SealMarginAccount.Status) {
        return SealMarginAccount(account).status();
    }
}

/// SEAL-funded margin. Only proof verification is a mock.
abstract contract PoolMarginForkBase is PoolMarginBase, MarginForkSetup {
    function setUp() public virtual override {
        selectFork();
        vm.deal(alice, 10 ether);
        pool = new SealPool(
            new MockTransactVerifier(),
            deployCode("Poseidon1KB16.sol:Poseidon1KB16"),
            IAaveV3(address(lending)),
            IWETH(wrappedEth),
            NO_BATCH,
            NO_CONSOLIDATE,
            manager
        );
        list(pool, address(0), 0);
        list(pool, address(0), 1);
        list(pool, usdc, 0);
        deployAdapter(address(lending), address(uniswap), address(0));
    }

    /// A private OPEN of `margin` WETH that borrows USDC for `flash` more, with 2% allowed against Aave's prices.
    function privateOpen(uint256 margin, uint256 flash) internal returns (MarginTypes.Action memory order) {
        depositEth(alice, margin);
        TransactPV.Statement memory statement = newStatement(0, margin);
        order = privateOrder(statement, margin, flash);
        adapter.fund(order, sign(order), spend(order, statement));
        order.margin = 0;
        order.flashAmount = 0;
        order.nonce = 1;
    }

    function privateOrder(
        TransactPV.Statement memory statement,
        uint256 margin,
        uint256 flash
    ) internal view returns (MarginTypes.Action memory order) {
        order = trade(wrappedEth, usdc, statement.nullifiers[0]);
        order.margin = margin;
        order.flashAmount = flash;
        order.maxDebt = convert(wrappedEth, usdc, flash) * 102 / 100;
        order.maxSwapInput = order.maxDebt;
        order.maxFlashFee = flash / 100 + 1;
    }

    /// A REDUCE that repays a quarter of the debt and credits the proceeds to a new note.
    function privateReduce(MarginTypes.Action memory order) internal returns (MarginTypes.Action memory) {
        uint256 owed = SealMarginAccount(order.account).debtBalance();
        order.operation = MarginTypes.Operation.REDUCE;
        order.flashAmount = owed / 4;
        order.withdrawAmount = convert(usdc, wrappedEth, owed / 4) * 2;
        order.maxDebt = type(uint256).max;
        order.maxFlashFee = owed / 100 + 1;
        order.maxSwapInput = order.withdrawAmount;
        order.minHealthFactor = 1.01e18;
        order.outputPrecommitment = uint256(digest(nonce++));
        order.recoveryHash = digest(nonce++);
        order.deadline = block.timestamp + 1 hours;
        return order;
    }
}

/// A stranger can give any margin account an Aave balance, before or after the account exists. A transferred
/// aToken balance is never counted as collateral, and Aave counts a later supply only on a zero balance.
contract MarginForeignAssetsForkTest is PublicMarginForkBase {
    function test_transferred_atoken_does_not_block_first_open() public {
        bytes32 salt = keccak256("first");
        address account = adapter.accountFor(user, salt);
        uint256 snapshot = vm.snapshotState();
        open(wrappedEth, usdc, 500, salt, 1 ether, 1 ether);
        uint256 expected = healthOf(account);
        vm.revertToState(snapshot);

        sendAToken(wrappedEth, 1, account);
        assertFalse(counts(wrappedEth, account));
        open(wrappedEth, usdc, 500, salt, 1 ether, 1 ether);
        assertTrue(counts(wrappedEth, account));
        assertApproxEqRel(healthOf(account), expected, 1e12);
    }

    function test_add_collateral_counts_after_a_transferred_atoken() public {
        bytes32 salt = keccak256("created");
        vm.prank(user);
        address account = adapter.createAccount(salt, wrappedEth, usdc, 500);
        sendAToken(wrappedEth, 1, account);
        MarginTypes.Action memory add = action(wrappedEth, usdc, 500, MarginTypes.Operation.ADD_COLLATERAL, salt);
        add.margin = 1 ether;
        fund(wrappedEth, add.margin);
        run(add);
        assertTrue(counts(wrappedEth, account));
        open(wrappedEth, usdc, 500, salt, 1 ether, 1 ether);
        assertGt(healthOf(account), 2e18);
    }

    function test_transferred_atoken_does_not_leave_a_second_market_uncounted() public {
        bytes32 salt = keccak256("two markets");
        address account = open(wrappedEth, usdc, 500, salt, 10 ether, 5 ether);
        uint256 size = convert(usdc, btc, 9800e6);
        uint256 snapshot = vm.snapshotState();
        open(btc, usdc, btcUsdcFee, salt, size, size);
        uint256 expected = healthOf(account);
        vm.revertToState(snapshot);

        sendAToken(btc, 1, account);
        open(btc, usdc, btcUsdcFee, salt, size, size);
        assertTrue(counts(btc, account));
        assertApproxEqRel(healthOf(account), expected, 1e12);
    }

    /// Ethereum only. The staked loop supplies inside Aave's flash-loan callback.
    function test_transferred_atoken_does_not_block_loop() public {
        vm.skip(!eth);
        bytes32 salt = keccak256("loop");
        address account = adapter.accountFor(user, salt);
        sendAToken(wstEth, 1, account);
        run(loopAction(salt, 1 ether, 2 ether));
        assertTrue(counts(wstEth, account));
        run(unloopAction(salt));
        assertEq(SealMarginAccount(account).debtBalanceOf(wrappedEth), 0);
        assertEq(uint256(status(account)), uint256(SealMarginAccount.Status.CLOSED));
    }

    /// The account's status needs no prices, so a failing feed for an asset a stranger supplied blocks no exit.
    function test_failing_feed_of_a_supplied_asset_does_not_block_exits() public {
        bytes32 salt = keccak256("feed");
        address account = open(wrappedEth, usdc, 500, salt, 2 ether, 4 ether);
        supplyFor(cbEth, 10, account);
        assertTrue(counts(cbEth, account));
        vm.mockCallRevert(oracle.getSourceOfAsset(cbEth), abi.encodeCall(IForkPriceFeed.latestAnswer, ()), "down");
        vm.expectRevert();
        lending.getUserAccountData(account);

        MarginTypes.Action memory repay = action(wrappedEth, usdc, 500, MarginTypes.Operation.REPAY, salt);
        repay.margin = 100e6;
        fund(usdc, repay.margin);
        run(repay);
        MarginTypes.Action memory add = action(wrappedEth, usdc, 500, MarginTypes.Operation.ADD_COLLATERAL, salt);
        add.margin = 0.1 ether;
        fund(wrappedEth, add.margin);
        run(add);
        assertEq(uint256(status(account)), uint256(SealMarginAccount.Status.OPEN));
        run(closeAction(wrappedEth, usdc, 500, salt));
        assertEq(SealMarginAccount(account).debtBalanceOf(usdc), 0);
        assertEq(uint256(status(account)), uint256(SealMarginAccount.Status.CLOSED));
    }
}

contract PoolMarginForeignAssetsForkTest is PoolMarginForkBase {
    /// The note fixes the salt and the wallet derives the controller, so every retry reaches the same address.
    function test_transferred_atoken_does_not_block_private_open() public {
        depositEth(alice, 1 ether);
        TransactPV.Statement memory statement = newStatement(0, 1 ether);
        MarginTypes.Action memory order = privateOrder(statement, 1 ether, 0.5 ether);
        sendAToken(wrappedEth, 1, order.account);
        adapter.fund(order, sign(order), spend(order, statement));
        assertTrue(pool.nullifierSpent(order.salt));
        assertTrue(counts(wrappedEth, order.account));
        assertGt(SealMarginAccount(order.account).healthFactor(), order.minHealthFactor);
    }
}
