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

import {Create2} from "@oz/utils/Create2.sol";
import {MinimalProxy} from "../libraries/MinimalProxy.sol";
import {Position} from "../libraries/Position.sol";
import {SealPool} from "../pool/SealPool.sol";
import {TransactPV} from "../verifiers/TransactPV.sol";

interface ICallToken {
    function balanceOf(address) external view returns (uint256);
    function approve(address spender, uint256 amount) external returns (bool);
}

/// @notice Execute one proof-authorized call and deposit its entire output into a private note.
/// @dev Each first nullifier has an isolated ERC-1167 executor. The target receives only
/// that executor's authority, with an allowance limited to the current withdrawal.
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

    // The selector and proof offset precede the inline public values. Relayer and fee precede
    // the action hash, followed by memo hash, hint and expiry.
    uint256 private constant VALUES_OFFSET = 4 + 32;
    uint256 private constant ACTION_HASH_OFFSET = VALUES_OFFSET + (TransactPV.N + 2) * 32;
    uint256 private constant ACTION_HASH_END = ACTION_HASH_OFFSET + 32;
    uint256 private constant HEAD_LENGTH = ACTION_HASH_END + 3 * 32;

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

    /// @notice Bind the action to this chain, factory and pool.
    function actionHash(Action calldata action) public view returns (bytes32) {
        // forge-lint: disable-next-line(asm-keccak256)
        bytes32 payloadHash = keccak256(abi.encode(action));
        // forge-lint: disable-next-line(asm-keccak256)
        return keccak256(abi.encode(CALL_DOMAIN, block.chainid, factory, pool, payloadHash));
    }

    /// @notice Predict the recipient bound into the withdrawal proof.
    function executor(bytes32 firstNullifier) public view returns (address) {
        // forge-lint: disable-next-line(asm-keccak256)
        return Create2.computeAddress(firstNullifier, keccak256(MinimalProxy.initCode(factory)), factory);
    }

    /// @notice Deploy the proof's executor and settle the action atomically.
    /// @param authorization Encoded SealPool.transactForAction call for this action.
    function execute(
        Action calldata action,
        bytes calldata authorization
    ) external returns (bytes32 commitment, uint256 shares) {
        if (address(this) != factory) revert InvalidAction();
        uint256[76] calldata values = _validateAction(action, authorization);
        bytes32 firstNullifier = TransactPV.nullifier(values, 0);
        if (pool.nullifierSpent(firstNullifier)) revert InvalidAction();

        address instance = MinimalProxy.deploy(MinimalProxy.initCode(factory), firstNullifier);
        if (instance == address(0)) revert InvalidAction();
        address input = Position.token(TransactPV.positionId(values));
        return CallAdapter(payable(instance)).run(action, authorization, input);
    }

    function _validateAction(
        Action calldata action,
        bytes calldata authorization
    ) private view returns (uint256[76] calldata values) {
        if (authorization.length < HEAD_LENGTH) revert InvalidAction();
        if (bytes4(authorization[:4]) != SealPool.transactForAction.selector) revert InvalidAction();
        bytes32 boundHash = bytes32(authorization[ACTION_HASH_OFFSET:ACTION_HASH_END]);
        if (boundHash != actionHash(action)) revert InvalidAction();
        if (action.target.code.length == 0) revert InvalidAction();
        if (action.minAssets == 0 || action.minShares == 0) revert InvalidAction();
        if (Position.mode(action.outputPosition) > Position.AAVE) revert InvalidAction();
        if (action.gasLimit == 0) revert InvalidAction();

        // The length check covers the inline array. The pool decodes the dynamic proof.
        uint256 offset = VALUES_OFFSET;
        assembly ("memory-safe") {
            values := add(authorization.offset, offset)
        }
    }

    /// @notice Withdraw, call the target and redeposit the proceeds in the executor's context.
    /// @dev Only the factory can invoke an executor. Pre-existing balances must remain intact.
    function run(
        Action calldata action,
        bytes calldata authorization,
        address input
    ) external returns (bytes32 commitment, uint256 shares) {
        if (msg.sender != factory || address(this) == factory) revert InvalidAction();
        address output = Position.token(action.outputPosition);
        uint256 inputBefore = _balance(input);
        uint256 outputBefore = input == output ? inputBefore : _balance(output);

        // Only the factory can run this single-use executor. Measure just this withdrawal.
        // forge-lint: disable-next-line
        (bool authorized,) = address(pool).call(authorization);
        if (!authorized) revert InvalidAction();
        uint256 amount = _balance(input) - inputBefore;
        if (amount == 0) revert InvalidAction();
        _callTarget(action, input, amount);

        // When the assets coincide, any returned input is part of the new note.
        if (input != output && _balance(input) != inputBefore) revert InvalidAction();
        return _depositOutput(action, output, outputBefore);
    }

    function _callTarget(Action calldata action, address input, uint256 amount) private {
        address target = action.target;
        if (input != address(0)) _approve(input, target, amount);
        uint256 value = input == address(0) ? amount : 0;
        uint256 gasLimit = action.gasLimit;
        bytes memory data = action.data;
        bool success;
        // Ignore arbitrary return data. Only the balance delta determines the output.
        assembly ("memory-safe") {
            success := call(gasLimit, target, value, add(data, 32), mload(data), 0, 0)
        }
        if (!success) revert CallFailed();
        if (input != address(0)) _approve(input, target, 0);
    }

    function _depositOutput(
        Action calldata action,
        address output,
        uint256 outputBefore
    ) private returns (bytes32 commitment, uint256 shares) {
        uint256 assets = _balance(output) - outputBefore;
        if (assets < action.minAssets) revert InsufficientOutput();
        if (output != address(0)) _approve(output, address(pool), assets);
        // The executor must retain exactly its pre-existing output balance.
        // forge-lint: disable-next-item
        (commitment, shares) = pool.deposit{value: output == address(0) ? assets : 0}(
            output, assets, action.precommitment, Position.mode(action.outputPosition), action.depositHint
        );
        if (shares < action.minShares || _balance(output) != outputBefore) revert InsufficientOutput();
        if (output != address(0)) _approve(output, address(pool), 0);
    }

    function _balance(address token) private view returns (uint256) {
        return token == address(0) ? address(this).balance : ICallToken(token).balanceOf(address(this));
    }

    // Fresh executors grant each allowance from zero and clear it immediately after use.
    // This path accepts empty return data without the pool's code check or zero-first retry.
    function _approve(address token, address spender, uint256 amount) private {
        // The factory creates a separate executor per nullifier, so a nested action uses separate balances.
        // forge-lint: disable-next-line
        (bool success, bytes memory result) = token.call(abi.encodeCall(ICallToken.approve, (spender, amount)));
        if (!success) revert TokenApprovalFailed();
        if (result.length == 0) return;
        if (result.length != 32 || abi.decode(result, (uint256)) != 1) revert TokenApprovalFailed();
    }
}
