// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { IAaveV3 } from "../../../src/contracts/seal/pool/IAaveV3.sol";
import { MockERC20 } from "./MockERC20.sol";

/// aToken with Aave's scaled balances: balanceOf = scaled · index / RAY (rounded down), so a
/// rise of the reserve's liquidity index accrues yield to every holder.
contract MockAToken {
    uint256 internal constant RAY = 1e27;
    address public immutable pool;
    address public immutable underlying;
    mapping(address => uint256) public scaledBalanceOf;

    constructor(address pool_, address underlying_) {
        pool = pool_;
        underlying = underlying_;
    }

    // forge-lint: disable-next-line(mixed-case-function)
    function POOL() external view returns (address) {
        return pool;
    }

    // forge-lint: disable-next-line(mixed-case-function)
    function UNDERLYING_ASSET_ADDRESS() external view returns (address) {
        return underlying;
    }

    function index() public view returns (uint256) {
        return MockAavePool(pool).liquidityIndex(underlying);
    }

    function balanceOf(address a) external view returns (uint256) {
        return scaledBalanceOf[a] * index() / RAY;
    }

    function mintScaled(address to, uint256 scaled) external {
        require(msg.sender == pool, "pool");
        scaledBalanceOf[to] += scaled;
    }

    function burnScaled(address from, uint256 scaled) external {
        require(msg.sender == pool, "pool");
        scaledBalanceOf[from] -= scaled;
    }

    /// Moves `amount` underlying units (rounded up in scaled units); used for donations.
    function transfer(address to, uint256 amount) external returns (bool) {
        uint256 idx = index();
        uint256 scaled = (amount * RAY + idx - 1) / idx;
        scaledBalanceOf[msg.sender] -= scaled;
        scaledBalanceOf[to] += scaled;
        return true;
    }
}

/// Aave V3 Pool with a settable liquidity index per reserve. It holds the underlying; a test
/// that raises the index mints the matching underlying to it (the borrowers' interest).
contract MockAavePool {
    uint256 internal constant RAY = 1e27;
    mapping(address => address) public aTokenOf;
    mapping(address => uint256) public liquidityIndex;
    bool public paused;

    function listReserve(address asset) external returns (address aToken) {
        aToken = address(new MockAToken(address(this), asset));
        aTokenOf[asset] = aToken;
        liquidityIndex[asset] = RAY;
    }

    function setLiquidityIndex(address asset, uint256 idx) external {
        liquidityIndex[asset] = idx;
    }

    function setPaused(bool p) external {
        paused = p;
    }

    function getReserveNormalizedIncome(address asset) external view returns (uint256) {
        return liquidityIndex[asset];
    }

    function getReserveData(address asset) external view returns (IAaveV3.ReserveData memory d) {
        // forge-lint: disable-next-line(unsafe-typecast)
        d.liquidityIndex = uint128(liquidityIndex[asset]);
        d.aTokenAddress = aTokenOf[asset];
    }

    function supply(address asset, uint256 amount, address onBehalfOf, uint16) external {
        require(!paused, "paused");
        address aToken = aTokenOf[asset];
        require(aToken != address(0), "no reserve");
        (bool ok,) =
            asset.call(abi.encodeCall(MockERC20.transferFrom, (msg.sender, address(this), amount)));
        require(ok, "pull");
        // The reserve floors the scaled mint and rounds the scaled burn up.
        MockAToken(aToken).mintScaled(onBehalfOf, amount * RAY / liquidityIndex[asset]);
    }

    function withdraw(address asset, uint256 amount, address to) external returns (uint256) {
        require(!paused, "paused");
        address aToken = aTokenOf[asset];
        uint256 idx = liquidityIndex[asset];
        if (amount == type(uint256).max) {
            amount = MockAToken(aToken).scaledBalanceOf(msg.sender) * idx / RAY;
        }
        MockAToken(aToken).burnScaled(msg.sender, (amount * RAY + idx - 1) / idx);
        (bool ok,) = asset.call(abi.encodeCall(MockERC20.transfer, (to, amount)));
        require(ok, "push");
        return amount;
    }
}
