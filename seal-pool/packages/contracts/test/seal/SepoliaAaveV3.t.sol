// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { Test } from "forge-std/Test.sol";
import { IAaveV3 } from "../../src/contracts/seal/pool/IAaveV3.sol";
import { SepoliaAaveV3, SepoliaAToken } from "../mocks/SepoliaAaveV3.sol";

contract FaucetToken {
    uint8 public immutable decimals;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    constructor(uint8 decimals_) {
        decimals = decimals_;
    }

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

/// @dev Mirror the Sepolia faucet limit of 10,000 whole tokens per call for supported assets.
contract Faucet {
    uint256 public constant MAX_MINT_AMOUNT = 10_000;
    mapping(address => bool) public refuses;

    function refuse(address token) external {
        refuses[token] = true;
    }

    function mint(address token, address to, uint256 amount) external returns (uint256) {
        require(!refuses[token], "Error: not mintable");
        require(amount <= MAX_MINT_AMOUNT * 10 ** FaucetToken(token).decimals(), "Error: Mint limit transaction exceeded");
        FaucetToken(token).mint(to, amount);
        return amount;
    }
}

contract SepoliaAaveV3Test is Test {
    SepoliaAaveV3 internal aave;
    Faucet internal faucet;
    FaucetToken internal usdc;
    FaucetToken internal weth;
    SepoliaAToken internal aUsdc;
    SepoliaAToken internal aWeth;
    address internal user = address(0xA11CE);

    function setUp() public {
        faucet = new Faucet();
        usdc = new FaucetToken(6);
        weth = new FaucetToken(18);
        faucet.refuse(address(weth));
        aave = new SepoliaAaveV3(address(this), address(faucet), address(faucet));
        aUsdc = new SepoliaAToken(address(aave), address(usdc), "USDC");
        aWeth = new SepoliaAToken(address(aave), address(weth), "WETH");
        aave.addReserve(address(usdc), aUsdc, 500);
        aave.addReserve(address(weth), aWeth, 200);
    }

    function _supply(FaucetToken token, uint256 amount) internal {
        token.mint(user, amount);
        vm.startPrank(user);
        token.approve(address(aave), amount);
        aave.supply(address(token), amount, user, 0);
        vm.stopPrank();
    }

    function test_reserveDataReadsAsAave() public view {
        IAaveV3.ReserveData memory data = _reserve(address(usdc));
        assertEq(data.aTokenAddress, address(aUsdc));
        assertEq(data.currentLiquidityRate, 5e25, "5% in ray");
        assertEq(data.liquidityIndex, 1e27);
        assertEq(aave.getConfiguration(address(usdc)), (uint256(1) << 56) | (uint256(6) << 48));
        assertEq(aave.getConfiguration(address(0xBEEF)), 0);
        assertEq(aUsdc.POOL(), address(aave));
        assertEq(aUsdc.UNDERLYING_ASSET_ADDRESS(), address(usdc));
        assertEq(aUsdc.decimals(), 6);
        assertEq(aave.ADDRESSES_PROVIDER(), address(faucet));
    }

    function _reserve(address asset) internal view returns (IAaveV3.ReserveData memory) {
        return IAaveV3(address(aave)).getReserveData(asset);
    }

    function test_accruesItsAprAndPaysInterestFromTheFaucet() public {
        _supply(usdc, 1_000_000e6);
        assertEq(aUsdc.balanceOf(user), 1_000_000e6);
        vm.warp(block.timestamp + 365 days);
        assertEq(aUsdc.balanceOf(user), 1_050_000e6, "5% a year");
        vm.prank(user);
        uint256 got = aave.withdraw(address(usdc), type(uint256).max, user);
        assertEq(got, 1_050_000e6);
        assertEq(usdc.balanceOf(user), 1_050_000e6);
        assertEq(aUsdc.scaledBalanceOf(user), 0);
    }

    function test_aRateChangeKeepsAccruedInterest() public {
        _supply(usdc, 1000e6);
        vm.warp(block.timestamp + 365 days);
        aave.setRate(address(usdc), 0);
        vm.warp(block.timestamp + 365 days);
        assertEq(aUsdc.balanceOf(user), 1050e6);
        vm.prank(user);
        vm.expectRevert("admin only");
        aave.setRate(address(usdc), 100);
    }

    function test_aReserveTheFaucetRefusesPaysFromItsBuffer() public {
        _supply(weth, 10 ether);
        vm.warp(block.timestamp + 365 days);
        // 0.2 WETH of interest, unbacked.
        vm.prank(user);
        vm.expectRevert("insufficient liquidity");
        aave.withdraw(address(weth), type(uint256).max, user);
        weth.mint(address(aWeth), 0.2 ether);
        vm.prank(user);
        assertEq(aave.withdraw(address(weth), type(uint256).max, user), 10.2 ether);
    }

    function test_twoHoldersEachGetTheirShare() public {
        _supply(usdc, 1000e6);
        vm.warp(block.timestamp + 182.5 days);
        address bob = address(0xB0B);
        usdc.mint(bob, 1000e6);
        vm.startPrank(bob);
        usdc.approve(address(aave), 1000e6);
        aave.supply(address(usdc), 1000e6, bob, 0);
        vm.stopPrank();
        vm.warp(block.timestamp + 182.5 days);
        vm.prank(bob);
        uint256 bobs = aave.withdraw(address(usdc), type(uint256).max, bob);
        vm.prank(user);
        uint256 alices = aave.withdraw(address(usdc), type(uint256).max, user);
        assertApproxEqAbs(bobs, 1025e6, 1);
        // The midyear checkpoint compounds the first six months of interest.
        assertApproxEqAbs(alices, 1050.625e6, 1);
        assertEq(aUsdc.scaledTotalSupply(), 0);
    }

    function test_backInterestFundsEveryHolderAhead() public {
        _supply(usdc, 100_000e6);
        vm.warp(block.timestamp + 365 days);
        aave.backInterest(address(usdc));
        assertGe(usdc.balanceOf(address(aUsdc)), aUsdc.totalSupply());
    }

    function test_onlyTheAdminListsAndOnlyItsOwnATokens() public {
        FaucetToken dai = new FaucetToken(18);
        SepoliaAToken wrong = new SepoliaAToken(address(0xDEAD), address(dai), "DAI");
        vm.expectRevert("aToken");
        aave.addReserve(address(dai), wrong, 500);
        SepoliaAToken aDai = new SepoliaAToken(address(aave), address(dai), "DAI");
        vm.prank(user);
        vm.expectRevert("admin only");
        aave.addReserve(address(dai), aDai, 500);
        vm.expectRevert("listed");
        aave.addReserve(address(usdc), aDai, 500);
        vm.prank(user);
        vm.expectRevert("pool only");
        aUsdc.mint(user, 1);
    }

    function test_refusesOtherChains() public {
        vm.chainId(1);
        vm.expectRevert("test chain only");
        new SepoliaAaveV3(address(this), address(faucet), address(faucet));
    }
}
