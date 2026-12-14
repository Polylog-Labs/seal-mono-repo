// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

/*
                                                         @@@
                                                 @@@@@@@@@@@@@@@@@@@
                                             @@@@@%+-:.........-=#@@@@@
                                          @@@@@+....................*@@@@
                                        @@@@#......$$$$......$$$$.....=@@@@
                                       @@@#.......$$$$$......$$$$$......*@@@
                                      @@@:.........$$$$.......$$$$.......:@@@
                                     @@%............................@.....=@@@
                                    @@%....................@........@......+@@
                                   @@@.........@...........@@.......@.......%@@
                                   @@=.........@@..........@@@.....@@.......-@@@
                                  @@@...........@@@@......@@.@@@@@@@.........#@@
                                  @@%.:--..........@@@@@@@@..................=@@
                                  @@%.---:...................................-@@@
                                  @@@.:--....................................-@@@
                                  @@@-...................................+#%%%@@@
                                   @@*.......................-+***#**++@@#=:::-=#@@@@
                                   @@@..................:+@@@@%%%##%%%@@:.........:#@@@
                                   @@@-..............:*@@%************%@=............%@@
  @@@@@                            @@@.............:@@@****************#@@*:..........+@@
@@@%*%@@@@     @@@@@@@@@           @@=............@@%***********+--*******%@@+.........*@@
@@-.....=@@@@@@@-....-@@         @@@+..:-.......-@@************=.-.-********%@#........:@@
@@-.......*@@#........@@@       @@@-.:---:.....-@@************:..-..:+********@@+.......%@
@@*........**........=@@      @@@*...----.....:@@************:...-....+********#@@%+:.:%@@
 @@#................+@@@    @@@%:.....:.......#@#**********+.....-.....+********+*#%@@@@@
  @@@+............*@@@    @@@@-...:--........:@@**********=......-......=***********%@@
    @@@+........-@@@    @@@@=...:----:.......:@%*********=.....=+**+:....=**********#@@
      @@%.......*@@   @@@@=....:-----...:-...-@%********-.=++*********++=.-**********@@
       @@-.......*@@@@@#:...::..---....:--...:@%*******+=-+*************+=+********+*@@
       @@#................---:..........:....:@@*********+..:-+******=:..+*********+#@@
        @@+..........:--:.....---...........+@@@%#*******++:....-+-....:+***********%@@
         @@-........----.....:-:................-*@@%***++**-....-....=************#@@@
         @@@=.......................................+@@#*+***+...-...+***********+*@@@
          @@@+........................................-@@******:.-.:**************@@@
            @@%:.......................#................+@%*****===*************%@@@
             @@@%-.....................%@:...............=@%******************%@@@
               @@@@#=...................%@+...............%@***************#@@@@
                  @@@@@@%*+===---===+*#%@@@@+............=@@%#****+***#%@@@@@@
                       @@@@@@@@@@@@@@@@@@  @@@@*=::.::-*@@@@@@@@@@@@@@@@@@
                                              @@@@@@@@@@@

                            SEAL POOL - Built by Polylog Labs
*/

import {SealPool} from "../pool/SealPool.sol";
import {TransactPV} from "../verifiers/TransactPV.sol";

interface ICallToken {
    function balanceOf(address) external view returns (uint256);
    function approve(address spender, uint256 amount) external returns (bool);
}

/// Executes one proof-authorized call and credits its entire output to a private note.
/// Each first nullifier has its own ERC-1167 executor. The target never acts with the
/// authority of the pool, the factory or any other executor.
contract CallAdapter {
    struct Action {
        address target;
        uint256 gasLimit;
        uint256 outputPosition;
        uint256 minAssets;
        uint256 minShares;
        bytes32 precommitment;
        bytes32 depositHint;
        bytes data;
    }

    address private immutable factory = address(this);
    SealPool public immutable pool;
    bytes32 public constant CALL_DOMAIN = keccak256("pq3.call.v1");

    error InvalidAction();
    error CallFailed();
    error InsufficientOutput();
    error TokenApprovalFailed();

    constructor(SealPool pool_) {
        if (address(pool_).code.length == 0) revert InvalidAction();
        pool = pool_;
    }

    receive() external payable {}

    function actionHash(Action calldata action) public view returns (bytes32) {
        bytes memory payload = abi.encode(action);
        bytes32 payloadHash;
        assembly ("memory-safe") { payloadHash := keccak256(add(payload, 32), mload(payload)) }
        bytes memory encoded = abi.encode(CALL_DOMAIN, block.chainid, factory, pool, payloadHash);
        bytes32 result;
        assembly ("memory-safe") { result := keccak256(add(encoded, 32), mload(encoded)) }
        return result;
    }

    function _initCode() private view returns (bytes memory) {
        return abi.encodePacked(
            hex"3d602d80600a3d3981f3", hex"363d3d373d3d3d363d73", factory, hex"5af43d82803e903d91602b57fd5bf3"
        );
    }

    function executor(bytes32 firstNullifier) public view returns (address) {
        return address(
            uint160(uint256(keccak256(abi.encodePacked(hex"ff", factory, firstNullifier, keccak256(_initCode())))))
        );
    }

    /// authorization is the canonical transactForAction calldata produced by the client.
    function execute(
        Action calldata action,
        bytes calldata authorization
    ) external returns (bytes32 commitment, uint256 shares) {
        if (
            address(this) != factory || authorization.length < 4 + (TransactPV.N + 7) * 32
                || bytes4(authorization[:4]) != SealPool.transactForAction.selector
                || bytes32(authorization[4 + (TransactPV.N + 3) * 32:4 + (TransactPV.N + 4) * 32]) != actionHash(action)
                || action.target.code.length == 0 || action.minAssets == 0 || action.minShares == 0
                || action.outputPosition >> 160 > 1 || action.gasLimit == 0
        ) revert InvalidAction();
        // transactForAction(bytes,uint256[124],address,uint256,bytes32,bytes32,bytes32,uint256)
        // The inline PV array starts after the selector and the offset to the proof.
        uint256[124] calldata pv;
        assembly ("memory-safe") { pv := add(authorization.offset, 36) }
        bytes32 salt = TransactPV.nullifier(pv, 0);
        if (pool.nullifierSpent(salt)) revert InvalidAction();
        bytes memory code = _initCode();
        address instance;
        assembly ("memory-safe") { instance := create2(0, add(code, 32), mload(code), salt) }
        if (instance == address(0)) revert InvalidAction();
        return CallAdapter(payable(instance)).run(action, authorization, address(uint160(TransactPV.positionId(pv))));
    }

    function run(
        Action calldata action,
        bytes calldata authorization,
        address input
    ) external returns (bytes32 commitment, uint256 shares) {
        if (msg.sender != factory || address(this) == factory) revert InvalidAction();
        address output = address(uint160(action.outputPosition));
        uint256 beforeIn = _balance(input);
        uint256 beforeOut = input == output ? beforeIn : _balance(output);
        (bool ok,) = address(pool).call(authorization);
        if (!ok) revert InvalidAction();
        uint256 amount = _balance(input) - beforeIn;
        if (amount == 0) revert InvalidAction();
        if (input != address(0)) _approve(input, action.target, amount);
        address target = action.target;
        uint256 value = input == address(0) ? amount : 0;
        uint256 limit = action.gasLimit;
        bytes memory data = action.data;
        // Ignore arbitrary return data. The credited amount is determined by actual balances.
        assembly ("memory-safe") {
            ok := call(limit, target, value, add(data, 32), mload(data), 0, 0)
        }
        if (!ok) revert CallFailed();
        if (input != address(0)) _approve(input, action.target, 0);
        if (input != output && _balance(input) != beforeIn) revert InvalidAction();
        uint256 assets = _balance(output) - beforeOut;
        if (assets < action.minAssets) revert InsufficientOutput();
        if (output != address(0)) _approve(output, address(pool), assets);
        (commitment, shares) = pool.deposit{value: output == address(0) ? assets : 0}(
            output, assets, action.precommitment, action.outputPosition >> 160, action.depositHint
        );
        if (shares < action.minShares || _balance(output) != beforeOut) {
            revert InsufficientOutput();
        }
        if (output != address(0)) _approve(output, address(pool), 0);
    }

    function _balance(address token) private view returns (uint256) {
        return token == address(0) ? address(this).balance : ICallToken(token).balanceOf(address(this));
    }

    // A fresh executor grants each allowance from zero and clears it after use.
    function _approve(address token, address spender, uint256 amount) private {
        (bool ok, bytes memory ret) = token.call(abi.encodeCall(ICallToken.approve, (spender, amount)));
        if (!ok || (ret.length != 0 && (ret.length != 32 || abi.decode(ret, (uint256)) != 1))) {
            revert TokenApprovalFailed();
        }
    }
}
