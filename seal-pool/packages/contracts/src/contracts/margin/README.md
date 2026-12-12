# Wallet-funded margin

`SealPublicMarginAdapter` manages isolated Aave accounts for wallet-funded spot margin and Lido yield loops. Each account has a controller and nonce. Its first action determines whether it trades or loops. Aave tracks collateral, variable debt, and liquidation risk at the account address.

Margin and loop opens bind the maximum debt, swap input, and flash fee. They can also bind a minimum post-action health factor. The adapter pays close and unloop proceeds to the controller, with a signed minimum. A staking route needs both WETH and wstETH configured.

These contracts are optional. The hash-based pool, its verifiers, and their Sepolia deployment do not depend on them. The margin accounts use assets from the controller's public wallet. The controller can send a transaction directly or sign it for a relayer.

`MarginExtensionFork.t.sol` exercises an open and close against Aave and Uniswap, a Lido loop and unwind, and rollback of an open outside its swap budget. Run it with `ETH_RPC_URL` set to a mainnet RPC.
