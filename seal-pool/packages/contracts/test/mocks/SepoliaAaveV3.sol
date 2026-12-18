// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {IAaveV3} from "../../src/contracts/seal/pool/IAaveV3.sol";

interface ISepoliaToken {
    function balanceOf(address account) external view returns (uint256);
    function decimals() external view returns (uint8);
}

/// @notice Supply-only test market for the Sepolia pool and wallet.
/// @dev Each index grows linearly between checkpoints. The Sepolia faucet covers interest
/// on supported assets. Other reserves, including WETH, require prefunded liquidity.
contract SepoliaAaveV3 {
    uint256 private constant RAY = 1e27;
    uint256 private constant ACTIVE = 1 << 56;
    /// Faucet mints a withdrawal may make, so its gas stays bounded.
    uint256 private constant MAX_MINTS = 32;

    struct Reserve {
        SepoliaAToken aToken;
        uint128 index;
        uint40 updatedAt;
        uint16 aprBps;
        uint16 id;
    }

    address public immutable admin;
    /// @notice Aave's Sepolia addresses provider, whose price oracle the wallet reads.
    address public immutable addressesProvider;
    /// @notice Permissionless Aave Sepolia faucet for supported assets.
    address public immutable faucet;
    mapping(address => Reserve) private reserves;
    uint16 public reserveCount;

    event ReserveAdded(address indexed asset, address indexed aToken, uint256 aprBps);
    event RateSet(address indexed asset, uint256 aprBps);
    event InterestMinted(address indexed asset, uint256 amount);

    constructor(address admin_, address addressesProvider_, address faucet_) {
        require(block.chainid == 11_155_111 || block.chainid == 31_337, "test chain only");
        require(admin_ != address(0) && addressesProvider_.code.length > 0 && faucet_.code.length > 0, "address");
        admin = admin_;
        addressesProvider = addressesProvider_;
        faucet = faucet_;
    }

    modifier onlyAdmin() {
        require(msg.sender == admin, "admin only");
        _;
    }

    // forge-lint: disable-next-line(mixed-case-function)
    function ADDRESSES_PROVIDER() external view returns (address) {
        return addressesProvider;
    }

    /// @notice Lists `asset` with its aToken, deployed for this pool beforehand.
    function addReserve(address asset, SepoliaAToken aToken, uint256 aprBps) external onlyAdmin {
        require(address(reserves[asset].aToken) == address(0), "listed");
        require(aToken.POOL() == address(this) && aToken.UNDERLYING_ASSET_ADDRESS() == asset, "aToken");
        require(aprBps <= 10_000, "rate");
        reserves[asset] = Reserve({
            aToken: aToken,
            // forge-lint: disable-next-line(unsafe-typecast)
            index: uint128(RAY),
            // forge-lint: disable-next-line(unsafe-typecast)
            updatedAt: uint40(block.timestamp),
            // forge-lint: disable-next-line(unsafe-typecast)
            aprBps: uint16(aprBps),
            id: reserveCount++
        });
        emit ReserveAdded(asset, address(aToken), aprBps);
    }

    /// @notice Checkpoint accrued interest before changing the annual rate.
    function setRate(address asset, uint256 aprBps) external onlyAdmin {
        require(aprBps <= 10_000, "rate");
        // forge-lint: disable-next-line(unsafe-typecast)
        _checkpoint(asset).aprBps = uint16(aprBps);
        emit RateSet(asset, aprBps);
    }

    function supply(address asset, uint256 amount, address onBehalfOf, uint16) external {
        Reserve storage reserve = _checkpoint(asset);
        require(amount > 0, "zero supply");
        SepoliaAToken aToken = reserve.aToken;
        _call(
            asset, abi.encodeWithSignature("transferFrom(address,address,uint256)", msg.sender, address(aToken), amount)
        );
        // Round scaled mints down and scaled burns up.
        aToken.mint(onBehalfOf, amount * RAY / reserve.index);
    }

    function withdraw(address asset, uint256 amount, address to) external returns (uint256) {
        Reserve storage reserve = _checkpoint(asset);
        SepoliaAToken aToken = reserve.aToken;
        if (amount == type(uint256).max) amount = aToken.balanceOf(msg.sender);
        require(amount > 0 && to != address(0), "zero withdrawal");
        require(amount <= aToken.balanceOf(msg.sender), "balance");
        aToken.burn(msg.sender, (amount * RAY + reserve.index - 1) / reserve.index);
        _mintInterest(asset, address(aToken), amount);
        aToken.sendUnderlying(to, amount);
        return amount;
    }

    /// @notice Cover the accrued shortfall against outstanding aToken balances.
    function backInterest(address asset) external {
        SepoliaAToken aToken = _checkpoint(asset).aToken;
        _mintInterest(asset, address(aToken), aToken.totalSupply());
    }

    function getReserveData(address asset) external view returns (IAaveV3.ReserveData memory data) {
        Reserve storage reserve = reserves[asset];
        if (address(reserve.aToken) == address(0)) return data;
        data.configuration = _configuration(asset);
        // forge-lint: disable-next-line(unsafe-typecast)
        data.liquidityIndex = uint128(getReserveNormalizedIncome(asset));
        // One basis point equals 10^23 ray units.
        data.currentLiquidityRate = uint128(reserve.aprBps) * 1e23;
        // forge-lint: disable-next-line(unsafe-typecast)
        data.variableBorrowIndex = uint128(RAY);
        data.lastUpdateTimestamp = reserve.updatedAt;
        data.id = reserve.id;
        data.aTokenAddress = address(reserve.aToken);
    }

    /// @notice Report the active flag and token decimals for listed reserves.
    function getConfiguration(address asset) external view returns (uint256) {
        return address(reserves[asset].aToken) == address(0) ? 0 : _configuration(asset);
    }

    function getReserveNormalizedIncome(address asset) public view returns (uint256) {
        Reserve storage reserve = reserves[asset];
        require(address(reserve.aToken) != address(0), "unknown reserve");
        uint256 elapsed = block.timestamp - reserve.updatedAt;
        return reserve.index * (RAY + uint256(reserve.aprBps) * 1e23 * elapsed / 365 days) / RAY;
    }

    function _configuration(address asset) private view returns (uint256) {
        return ACTIVE | (uint256(ISepoliaToken(asset).decimals()) << 48);
    }

    function _checkpoint(address asset) private returns (Reserve storage reserve) {
        uint256 index = getReserveNormalizedIncome(asset);
        require(index <= type(uint128).max, "index");
        reserve = reserves[asset];
        // forge-lint: disable-next-line(unsafe-typecast)
        reserve.index = uint128(index);
        reserve.updatedAt = uint40(block.timestamp);
    }

    /// @dev Bound faucet calls and verify the actual balance even if a mint fails.
    function _mintInterest(address asset, address aToken, uint256 needed) private {
        uint256 balanceBefore = ISepoliaToken(asset).balanceOf(aToken);
        if (balanceBefore >= needed) return;
        (bool success, bytes memory limit) = faucet.staticcall(abi.encodeWithSignature("MAX_MINT_AMOUNT()"));
        if (success && limit.length == 32) {
            uint256 mintLimit = abi.decode(limit, (uint256)) * 10 ** ISepoliaToken(asset).decimals();
            uint256 minted;
            for (uint256 i; i < MAX_MINTS && balanceBefore + minted < needed; i++) {
                uint256 amount = needed - balanceBefore - minted;
                if (amount > mintLimit) amount = mintLimit;
                (success,) =
                    faucet.call(abi.encodeWithSignature("mint(address,address,uint256)", asset, aToken, amount));
                if (!success) break;
                minted += amount;
            }
            if (minted > 0) emit InterestMinted(asset, minted);
        }
        require(ISepoliaToken(asset).balanceOf(aToken) >= needed, "insufficient liquidity");
    }

    function _call(address token, bytes memory data) private {
        (bool success, bytes memory result) = token.call(data);
        require(success && (result.length == 0 || abi.decode(result, (bool))), "token transfer");
    }
}

/// @notice Nontransferable reserve token whose scaled balance grows with the market index.
contract SepoliaAToken {
    uint256 private constant RAY = 1e27;

    address public immutable POOL;
    address public immutable UNDERLYING_ASSET_ADDRESS;
    uint8 public immutable decimals;
    string public name;
    string public symbol;
    uint256 public scaledTotalSupply;
    mapping(address => uint256) public scaledBalanceOf;

    event Transfer(address indexed from, address indexed to, uint256 amount);

    constructor(address pool, address asset, string memory symbol_) {
        require(block.chainid == 11_155_111 || block.chainid == 31_337, "test chain only");
        POOL = pool;
        UNDERLYING_ASSET_ADDRESS = asset;
        decimals = ISepoliaToken(asset).decimals();
        name = string.concat("SEAL Sepolia Aave ", symbol_);
        symbol = string.concat("sa", symbol_);
    }

    modifier onlyPool() {
        require(msg.sender == POOL, "pool only");
        _;
    }

    function index() public view returns (uint256) {
        return SepoliaAaveV3(POOL).getReserveNormalizedIncome(UNDERLYING_ASSET_ADDRESS);
    }

    function balanceOf(address account) external view returns (uint256) {
        return scaledBalanceOf[account] * index() / RAY;
    }

    function totalSupply() external view returns (uint256) {
        return scaledTotalSupply * index() / RAY;
    }

    function mint(address to, uint256 scaled) external onlyPool {
        require(to != address(0) && scaled > 0, "zero mint");
        scaledBalanceOf[to] += scaled;
        scaledTotalSupply += scaled;
        emit Transfer(address(0), to, scaled * index() / RAY);
    }

    function burn(address from, uint256 scaled) external onlyPool {
        scaledBalanceOf[from] -= scaled;
        scaledTotalSupply -= scaled;
        emit Transfer(from, address(0), scaled * index() / RAY);
    }

    function sendUnderlying(address to, uint256 amount) external onlyPool {
        (bool success, bytes memory result) =
            UNDERLYING_ASSET_ADDRESS.call(abi.encodeWithSignature("transfer(address,uint256)", to, amount));
        require(success && (result.length == 0 || abi.decode(result, (bool))), "token transfer");
    }
}
