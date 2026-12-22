// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { IAaveV3 } from "../../../src/contracts/seal/pool/IAaveV3.sol";
import { MockERC20 } from "./MockERC20.sol";

interface IShareSupply {
    function totalShares(uint256 id) external view returns (uint256);
}

/// @dev Scaled aToken balances accrue yield through the reserve index. Balance reads round down.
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

    /// Donations debit scaled units rounded up.
    function transfer(address to, uint256 amount) external returns (bool) {
        uint256 idx = index();
        uint256 scaled = (amount * RAY + idx - 1) / idx;
        scaledBalanceOf[msg.sender] -= scaled;
        scaledBalanceOf[to] += scaled;
        return true;
    }
}

/// @dev Tests that raise a reserve index must fund the corresponding underlying interest.
contract MockAavePool {
    uint256 internal constant RAY = 1e27;
    mapping(address => address) public aTokenOf;
    mapping(address => uint256) public liquidityIndex;
    bool public paused;

    uint256 private observedPosition;
    uint256[] public supplyAtWithdrawal;

    function observeSupply(uint256 position) external {
        observedPosition = position;
    }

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
        (bool success,) =
            asset.call(abi.encodeCall(MockERC20.transferFrom, (msg.sender, address(this), amount)));
        require(success, "pull");
        // The reserve floors the scaled mint and rounds the scaled burn up.
        MockAToken(aToken).mintScaled(onBehalfOf, amount * RAY / liquidityIndex[asset]);
    }

    function withdraw(address asset, uint256 amount, address to) external returns (uint256) {
        require(!paused, "paused");
        address aToken = aTokenOf[asset];
        if (observedPosition != 0) {
            supplyAtWithdrawal.push(IShareSupply(msg.sender).totalShares(observedPosition));
        }
        uint256 reserveIndex = liquidityIndex[asset];
        if (amount == type(uint256).max) {
            amount = MockAToken(aToken).scaledBalanceOf(msg.sender) * reserveIndex / RAY;
        }
        MockAToken(aToken).burnScaled(msg.sender, (amount * RAY + reserveIndex - 1) / reserveIndex);
        (bool success,) = asset.call(abi.encodeCall(MockERC20.transfer, (to, amount)));
        require(success, "push");
        return amount;
    }
}
