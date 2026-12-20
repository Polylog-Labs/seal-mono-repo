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

import {RfqAdapter} from "../adapters/RfqAdapter.sol";

/// @dev Immutable data with a leading STOP so the page cannot execute its payload.
contract RfqCalldataPage {
    constructor(bytes memory data) {
        bytes memory runtime = abi.encodePacked(bytes1(0), data);
        assembly ("memory-safe") {
            return(add(runtime, 32), mload(runtime))
        }
    }
}

/// @notice Split the transport of a large RFQ across public-mempool transactions.
/// @dev Uploads create inert data pages. Both note spends still execute atomically in the
///      original adapter, which validates their proofs, terms, deadline, and nullifiers.
contract RfqCalldata {
    uint256 public constant PAGE_BYTES = 8192;
    uint256 public constant MAX_PAGES = 16;
    uint256 public constant MAX_TAIL_BYTES = 120_000;

    RfqAdapter public immutable adapter;

    event PagePublished(address indexed page);

    error InvalidPage();
    error InvalidSettlement();

    constructor(RfqAdapter adapter_) {
        if (address(adapter_).code.length == 0) revert InvalidSettlement();
        adapter = adapter_;
    }

    /// @notice Publish a prefix fragment for a later settlement.
    function publish(bytes calldata data) external returns (address page) {
        if (data.length == 0 || data.length > PAGE_BYTES) revert InvalidPage();
        page = address(new RfqCalldataPage(data));
        // The page constructor only returns inert code. The event needs the newly created address.
        // forge-lint: disable-next-line
        emit PagePublished(page);
    }

    /// @notice Reassemble the adapter calldata from the ordered prefix pages and tail.
    function settle(address[] calldata pages, bytes calldata tail) external {
        if (pages.length == 0 || pages.length > MAX_PAGES || tail.length > MAX_TAIL_BYTES) {
            revert InvalidSettlement();
        }
        bytes memory input = _assemble(pages, tail);
        // Only the leading four bytes select the destination function.
        // forge-lint: disable-next-line(unsafe-typecast)
        if (bytes4(input) != RfqAdapter.settle.selector) revert InvalidSettlement();
        // Preserve the adapter's original error for simulation and settlement.
        (bool success, bytes memory result) = address(adapter).call(input);
        if (!success) {
            assembly ("memory-safe") {
                revert(add(result, 32), mload(result))
            }
        }
    }

    /// Validate every page length before allocating the full call. Skip each leading STOP.
    function _assemble(address[] calldata pages, bytes calldata tail) private view returns (bytes memory input) {
        uint256 size = tail.length;
        for (uint256 i; i < pages.length; ++i) {
            uint256 length = pages[i].code.length;
            // A missing or oversized fragment invalidates the entire call.
            // forge-lint: disable-next-line
            if (length < 2 || length > PAGE_BYTES + 1) revert InvalidPage();
            size += length - 1;
        }
        input = new bytes(size);
        uint256 offset = 0;
        for (uint256 i; i < pages.length; ++i) {
            address page = pages[i];
            uint256 length = page.code.length - 1;
            assembly ("memory-safe") {
                extcodecopy(page, add(add(input, 32), offset), 1, length)
            }
            offset += length;
        }
        assembly ("memory-safe") {
            calldatacopy(add(add(input, 32), offset), tail.offset, tail.length)
        }
    }
}
