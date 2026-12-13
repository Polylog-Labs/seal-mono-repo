# Networks & Assets

Each network has separate balances and deployments. Your SEAL payment address is the same on every network. SEAL does not bridge assets automatically. A demo configuration or qualified deployment profile does not establish live mainnet availability.

## Support by network

| Environment                        | Assets                                                 | Earn                                              | Swap                                                                            |
| ---------------------------------- | ------------------------------------------------------ | ------------------------------------------------- | ------------------------------------------------------------------------------- |
| Ethereum sandbox                   | USDC, USDT, WETH, WBTC, wstETH, DAI, EURC, PYUSD, XAUT | Illustrative Aave yield for all nine              | Configured demo routes; fallback estimates are labeled                          |
| Base sandbox                       | Native USDC, WETH, wstETH                              | Illustrative Aave yield                           | Configured demo routes                                                          |
| Ethereum launch profile | WETH, wstETH, USDC, USDT, WBTC | Aave V3 vaults for WETH, USDC and USDT | Pairs can route through WETH |
| Sepolia testnet | ETH, USDC, USDT, DAI, WBTC | USDC, USDT, DAI, WBTC | Mock pools between test tokens, Uniswap V3 for ETH when liquidity is available |

Sepolia ETH is idle only. The [deployment table](../protocol/DEPLOYMENTS.md#assets-and-positions) lists the token addresses, supported modes and fixed test rates.

Base USDT and WBTC are not configured. Native wstETH retains its staking exposure separately from Aave supply yield.
