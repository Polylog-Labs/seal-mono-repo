# Networks & Assets

Each network has separate balances and deployments. Your SEAL payment address is the same on every network. SEAL does not bridge assets automatically. A demo configuration or qualified deployment profile does not establish live mainnet availability.

## Support by network

| Environment                        | Assets                                                 | Earn                                              | Swap                                                                            |
| ---------------------------------- | ------------------------------------------------------ | ------------------------------------------------- | ------------------------------------------------------------------------------- |
| Ethereum sandbox                   | USDC, USDT, WETH, WBTC, wstETH, DAI, EURC, PYUSD, XAUT | Illustrative Aave yield for all nine              | Configured demo routes; fallback estimates are labeled                          |
| Base sandbox                       | Native USDC, WETH, wstETH                              | Illustrative Aave yield                           | Configured demo routes                                                          |
| Ethereum launch profile | WETH, wstETH, USDC, USDT, WBTC | Aave V3 vaults for WETH, USDC and USDT | Pairs can route through WETH |
| Sepolia testnet | ETH, USDC, USDT, WETH, DAI, WBTC | A mock Aave V3 market at fixed test rates, including ETH via WETH | Uniswap V3 when a route has liquidity |

Base USDT and WBTC are not configured. Native wstETH retains its staking exposure separately from Aave supply yield.
