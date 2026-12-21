// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {Test} from "forge-std/Test.sol";
import {SealPool} from "../../src/contracts/seal/pool/SealPool.sol";
import {IAaveV3, IAaveAToken} from "../../src/contracts/seal/pool/IAaveV3.sol";
import {ConvertAdapter} from "../../src/contracts/seal/adapters/ConvertAdapter.sol";
import {IntentAdapter} from "../../src/contracts/seal/adapters/IntentAdapter.sol";
import {RfqAdapter} from "../../src/contracts/seal/adapters/RfqAdapter.sol";
import {SealRouteSolver} from "../../src/contracts/seal/routing/SealRouteSolver.sol";
import {SealDepositAddressFactory} from "../../src/contracts/seal/deposit-addresses/SealDepositAddressFactory.sol";

interface IForkSafe {
    function masterCopy() external view returns (address);
    function setup(address[] calldata, uint256, address, bytes calldata, address, address, uint256, address) external;
    function getOwners() external view returns (address[] memory);
    function getThreshold() external view returns (uint256);
    function nonce() external view returns (uint256);
    function getTransactionHash(
        address,
        uint256,
        bytes calldata,
        uint8,
        uint256,
        uint256,
        uint256,
        address,
        address,
        uint256
    ) external view returns (bytes32);
    function approveHash(bytes32 hash) external;
    function execTransaction(
        address,
        uint256,
        bytes calldata,
        uint8,
        uint256,
        uint256,
        uint256,
        address,
        address,
        bytes calldata
    ) external payable returns (bool);
}

interface IForkSafeFactory {
    function createProxyWithNonce(
        address singleton,
        bytes calldata initializer,
        uint256 saltNonce
    ) external returns (IForkSafe);
}

interface IForkMultiSend {
    function multiSend(bytes calldata operations) external payable;
}

/// A complete production deployment on a disposable fork. All 18 creations are read from the
/// same hash-checked builds as the deployment driver. No code or storage is patched into the Safe.
abstract contract AaveForkDeployment is Test {
    address private constant MULTISEND = 0xA83c336B20401Af773B6219BA5027174338D1836;
    address private constant SAFE_FACTORY = 0x14F2982D601c9458F93bd70B218933A6f8165e7b;

    struct Asset {
        address token;
        address receipt; // zero for idle-only tokens
        uint256 unit;
        bool aaveFirst;
    }

    string internal work;
    string internal profile;
    bool internal base;
    address internal usdc;
    address internal weth;
    address internal wsteth;
    IAaveV3 internal aave;
    IForkSafe internal manager;
    SealPool internal pool;
    ConvertAdapter internal converter;
    IntentAdapter internal intents;
    RfqAdapter internal rfq;
    SealRouteSolver internal solver;
    Asset[] internal assets;

    function _deployOnFork() internal {
        string memory chain = vm.envOr("SEAL_AAVE_CHAIN", string(""));
        if (bytes(chain).length == 0) {
            vm.skip(true, "Use just test-aave-forks for the pinned chain and local prover");
            return;
        }
        base = keccak256(bytes(chain)) == keccak256("base");
        require(base || keccak256(bytes(chain)) == keccak256("ethereum"), "unknown Aave fork");
        work = string.concat(vm.envString("SEAL_AAVE_WORK"), "/");
        profile = vm.readFile(string.concat("deployments/profiles/", chain, ".json"));
        string memory rpc =
            vm.envOr(vm.parseJsonString(profile, ".rpcEnvironment"), vm.parseJsonString(profile, ".publicRpc"));
        uint256 height = vm.envOr(
            base ? "SEAL_AAVE_BASE_BLOCK" : "SEAL_AAVE_ETHEREUM_BLOCK", vm.parseJsonUint(profile, ".forkBlock")
        );
        vm.createSelectFork(rpc, height);
        assertEq(block.chainid, base ? 8453 : 1);
        assertEq(vm.getBlockNumber(), height);
        emit log_named_uint("Fork block", height);
        aave = IAaveV3(vm.parseJsonAddress(profile, ".aavePool"));
        manager = base ? _baseSafe() : IForkSafe(vm.parseJsonAddress(profile, ".authorities.poolManager"));
        assertEq(address(manager).codehash, vm.parseJsonBytes32(profile, ".deployment.safe.proxyCodeHash"));
        address singleton = manager.masterCopy();
        assertEq(
            singleton, vm.parseJsonAddress(profile, base ? ".deployment.safeL2.address" : ".deployment.safe.singleton")
        );
        assertEq(
            singleton.codehash,
            vm.parseJsonBytes32(profile, base ? ".deployment.safeL2.codeHash" : ".deployment.safe.singletonCodeHash")
        );
        assertGe(manager.getThreshold(), vm.parseJsonUint(profile, ".deployment.safe.minThreshold"));
        _readAssets();
        _deployStack();
        assertEq(pool.POOL_MANAGER(), address(manager));
        assertEq(address(pool.aavePool()), address(aave));
        assertEq(address(pool.weth()), weth);
        assertEq(address(converter.pool()), address(pool));
        assertEq(intents.POOL_MANAGER(), address(manager));
        assertEq(address(intents.pool()), address(pool));
        assertEq(address(solver.adapter()), address(intents));
        assertEq(address(rfq.pool()), address(pool));
    }

    // ETH is backed by the WETH reserve. WETH itself must remain idle-only.
    function _readAssets() private {
        string[] memory symbols = abi.decode(vm.parseJson(profile, ".assets[*].symbol"), (string[]));
        uint256 listings;
        assets.push();
        for (uint256 i; i < symbols.length; ++i) {
            string memory key = string.concat(".assets[", vm.toString(i), "]");
            address token = vm.parseJsonAddress(profile, string.concat(key, ".address"));
            uint256 unit = 10 ** vm.parseJsonUint(profile, string.concat(key, ".decimals"));
            string[] memory modes = vm.parseJsonStringArray(profile, string.concat(key, ".modes"));
            listings += modes.length;
            address receipt;
            bool aaveFirst = keccak256(bytes(modes[0])) == keccak256("aave");
            for (uint256 j; j < modes.length; ++j) {
                if (keccak256(bytes(modes[j])) == keccak256("aave")) {
                    receipt = vm.parseJsonAddress(profile, string.concat(key, ".aToken"));
                } else {
                    assertEq(modes[j], "idle");
                }
            }
            bytes32 symbol = keccak256(bytes(symbols[i]));
            if (symbol == keccak256("USDC")) usdc = token;
            if (symbol == keccak256("wstETH")) wsteth = token;
            if (symbol == keccak256("WETH")) {
                weth = token;
                assets[0] = Asset({token: address(0), receipt: receipt, unit: unit, aaveFirst: aaveFirst});
                aaveFirst = false;
                receipt = address(0);
                ++listings; // Idle WETH in addition to the native ETH positions.
            }
            assets.push(Asset({token: token, receipt: receipt, unit: unit, aaveFirst: aaveFirst}));
        }
        assertEq(listings, base ? 7 : 12);
        assertTrue(usdc != address(0) && weth != address(0) && wsteth != address(0));
    }

    // Base requires an independently chosen manager. Use the same 2-of-2 SafeL2 rehearsal
    // as scripts/tests/integration/production-deployment.ts, with two disposable fork owners.
    function _baseSafe() private returns (IForkSafe) {
        assertEq(SAFE_FACTORY.codehash, 0x967dae4cda22b0c9ef7f31b010bdc1ceb0af9904b0c3dc060b5302e4c18a4529);
        address singleton = vm.parseJsonAddress(profile, ".deployment.safeL2.address");
        assertEq(singleton.codehash, vm.parseJsonBytes32(profile, ".deployment.safeL2.codeHash"));
        address[] memory owners = new address[](2);
        owners[0] = makeAddr("Base owner A");
        owners[1] = makeAddr("Base owner B");
        bytes memory init =
            abi.encodeCall(IForkSafe.setup, (owners, 2, address(0), "", address(0), address(0), 0, address(0)));
        return IForkSafeFactory(SAFE_FACTORY).createProxyWithNonce(singleton, init, 0);
    }

    function _create(string memory name, bytes memory args) private returns (address instance) {
        bytes memory code = bytes.concat(vm.parseBytes(vm.readFile(string.concat(work, name))), args);
        assembly ("memory-safe") {
            instance := create(0, add(code, 32), mload(code))
        }
        _checkRuntime(instance, name);
    }

    function _checkRuntime(address instance, string memory name) private view {
        assertGt(instance.code.length, 0, name);
        assertLe(instance.code.length, 24_576, name);
    }

    function _deployStack() private {
        address hasher = _create("Poseidon1KB16", "");
        address verifier = _create("TransactVerifierP100T", abi.encode(_create("TransactP100TData", "")));
        _checkRuntime(vm.computeCreateAddress(verifier, 1), "transact constraints");
        address consolidate = _create("ConsolidateVerifierP100T", abi.encode(_create("ConsolidateP100TData", "")));
        _checkRuntime(vm.computeCreateAddress(consolidate, 1), "consolidate constraints");
        address part0 = _create("RootTransact16P100Data0", "");
        address part1 = _create("RootTransact16P100Data1", "");
        address part2 = _create("RootTransact16P100Data2", "");
        address root = _create("RootVerifierTransact16P100", abi.encode(part0, part1, part2));
        address batch = _create("BatchSettlement", abi.encode(root));
        pool = SealPool(
            payable(_create("SealPool", abi.encode(verifier, hasher, aave, weth, batch, consolidate, manager)))
        );
        bytes memory arg = abi.encode(pool);
        intents = IntentAdapter(payable(_create("IntentAdapter", arg)));
        rfq = RfqAdapter(_create("RfqAdapter", arg));
        _create("DepositAdapter", arg);
        _create("CallAdapter", arg);
        converter = ConvertAdapter(payable(_create("ConvertAdapter", arg)));
        solver = SealRouteSolver(payable(_create("SealRouteSolver", abi.encode(intents))));
        address factory = _create("SealDepositAddressFactory", arg);
        _checkRuntime(address(SealDepositAddressFactory(factory).implementation()), "deposit address");
    }

    function _listing(address token, uint256 mode) private view returns (bytes memory) {
        assertFalse(pool.registered(pool.positionId(token, mode)));
        bytes memory data = abi.encodeCall(SealPool.registerPosition, (token, mode));
        return abi.encodePacked(uint8(0), address(pool), uint256(0), data.length, data);
    }

    // The deployment drivers use the profile's mode order, including WETH's order for native ETH.
    function _launchBatch() private view returns (bytes memory) {
        bytes memory calls;
        for (uint256 i; i < assets.length; ++i) {
            Asset memory asset = assets[i];
            if (asset.aaveFirst) calls = bytes.concat(calls, _listing(asset.token, 1));
            calls = bytes.concat(calls, _listing(asset.token, 0));
            if (asset.receipt != address(0) && !asset.aaveFirst) calls = bytes.concat(calls, _listing(asset.token, 1));
        }
        return abi.encodeCall(IForkMultiSend.multiSend, (calls));
    }

    function _execute(bytes memory data, bytes memory signatures) private returns (bool) {
        return manager.execTransaction(MULTISEND, 0, data, 1, 0, 0, 0, address(0), address(0), signatures);
    }

    function _activate() internal {
        assertEq(MULTISEND.codehash, 0xcdbdcec38d2f1c7d961b0029ff8416b7e86e9974d6f0e9c9580c7d17fcfb6663);
        bytes memory data = _launchBatch();
        uint256 nonce = manager.nonce();
        bytes32 hash = manager.getTransactionHash(MULTISEND, 0, data, 1, 0, 0, 0, address(0), address(0), nonce);
        address[] memory owners = manager.getOwners();
        uint256 quorum = manager.getThreshold();
        // Safe requires approved hashes in ascending owner address order.
        for (uint256 i = 1; i < quorum; ++i) {
            for (uint256 j = i; j > 0 && owners[j - 1] > owners[j]; --j) {
                (owners[j], owners[j - 1]) = (owners[j - 1], owners[j]);
            }
        }
        bytes memory signatures;
        for (uint256 i; i < quorum; ++i) {
            signatures = bytes.concat(signatures, abi.encodePacked(uint256(uint160(owners[i])), bytes32(0), uint8(1)));
            if (i + 1 == quorum) {
                vm.expectRevert();
                _execute(data, signatures);
                assertEq(manager.nonce(), nonce);
                assertFalse(pool.registered(pool.positionId(usdc, 1)));
            }
            vm.prank(owners[i]);
            manager.approveHash(hash);
        }
        assertTrue(_execute(data, signatures));
        assertEq(manager.nonce(), nonce + 1);
        for (uint256 i; i < assets.length; ++i) {
            Asset memory asset = assets[i];
            assertTrue(pool.registered(pool.positionId(asset.token, 0)));
            if (asset.receipt == address(0)) {
                if (asset.token != weth) assertFalse(pool.registered(pool.positionId(asset.token, 1)));
                continue;
            }
            assertTrue(pool.registered(pool.positionId(asset.token, 1)));
            address reserve = asset.token == address(0) ? weth : asset.token;
            assertEq(pool.aTokenOf(reserve), asset.receipt);
            assertEq(aave.getReserveData(reserve).aTokenAddress, asset.receipt);
            assertEq(IAaveAToken(asset.receipt).POOL(), address(aave));
            assertEq(IAaveAToken(asset.receipt).UNDERLYING_ASSET_ADDRESS(), reserve);
        }
    }
}
