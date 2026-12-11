//! What the reference solver sends to `SealRouteSolver` (docs/hash-based/SPEC.md §4.10): one
//! intent and the route that pays for it.
//!
//! During a fill the adapter pays the solver contract the sold tokens (ETH natively), the contract
//! runs the route, and the adapter takes what the auction asks plus its fill fee: a route that
//! leaves the contract less of the bought token than that reverts the fill. Each swap here names
//! the least it must return: what the intent owes, plus the gas its fill costs in the bought token
//! and the solver's margin. A swap that returns less reverts the fill, so a price moved against
//! the solver, by the market or by a sandwich, can take at most the solver's margin from a fill
//! that succeeds: a mined fill always covers its gas. A fill that reverts still pays for the gas
//! it used, so the runtime simulates each fill right before sending it.
//!
//! One intent per transaction: two proofs exceed what one transaction carries comfortably, and one
//! bad intent must never revert another's fill (#357).
//!
//! ETH is token 0. Selling ETH, the first swap takes it as the router's ETH input (the step
//! carries `value`, and `SwapRouter02` wraps it). Buying ETH, the last swap pays WETH to the router
//! itself, and the router unwraps all of it to the solver contract, which sends the adapter what
//! it owes. An Aave position pays out and accepts its underlying token.

use alloy::{
    primitives::{Address, Bytes, U256, aliases::U24},
    sol,
    sol_types::SolCall,
};
use anyhow::Result;

use super::{
    auction::{Intent, RouteCall, fillCall},
    quote::muldiv,
};

sol! {
    struct ExactInputSingleParams {
        address tokenIn; address tokenOut; uint24 fee; address recipient;
        uint256 amountIn; uint256 amountOutMinimum; uint160 sqrtPriceLimitX96;
    }
    function exactInputSingle(ExactInputSingleParams params) payable returns (uint256 amountOut);
    /// `SwapRouter02`: sends the router's whole WETH balance, unwrapped, to `recipient`.
    function unwrapWETH9(uint256 amountMinimum, address recipient) payable;
    // Uniswap V3 `QuoterV2`. Not a view: it reverts internally and is only ever `eth_call`ed.
    struct QuoteExactInputSingleParams {
        address tokenIn; address tokenOut; uint256 amountIn; uint24 fee; uint160 sqrtPriceLimitX96;
    }
    function quoteExactInputSingle(QuoteExactInputSingleParams params) returns (
        uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate
    );
    /// WETH9.
    function deposit() payable;
    function withdraw(uint256 wad);
}

/// `SwapRouter02`'s `Constants.ADDRESS_THIS`: a swap paid to it leaves the output in the router.
pub const ADDRESS_THIS: Address = Address::with_last_byte(2);
/// `wei` of network cost in base units of a token with `decimals` places, at USD prices with 18
/// decimals per whole native token and per whole token. Rounded up, so a fill is never thought
/// cheaper than it is.
pub fn gas_in_token(wei: U256, native_usd: U256, token_usd: U256, decimals: u8) -> Result<U256> {
    let usd = muldiv(wei, native_usd, U256::from(10).pow(U256::from(18)), true)?;
    muldiv(
        usd,
        U256::from(10).pow(U256::from(decimals)),
        token_usd,
        true,
    )
}

/// What `amount` base units of a token with `decimals` places are worth, in USD with 18
/// decimals. Rounded down, so a purchase is never thought larger than it is.
pub fn usd_value(amount: U256, token_usd: U256, decimals: u8) -> Result<U256> {
    muldiv(
        amount,
        token_usd,
        U256::from(10).pow(U256::from(decimals)),
        false,
    )
}

/// The contract that fills, the router its swaps go through, and the chain's WETH, which stands
/// for ETH in every pool.
#[derive(Clone, Copy, Debug)]
pub struct Venue {
    pub solver: Address,
    pub router: Address,
    pub weth: Address,
}

impl Venue {
    /// The token a pool trades for `token`: WETH for ETH (token 0).
    pub fn pooled(&self, token: Address) -> Address {
        if token.is_zero() { self.weth } else { token }
    }
}

/// The second pool of a two-hop swap: the sold tokens go to `token` through the first pool, and
/// exactly `amount` of `token`, what the first pool was quoted to return for the whole amount,
/// goes on through the `fee` pool to the bought token.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Via {
    pub token: Address,
    pub fee: U24,
    pub amount: U256,
}

/// One swap: all of `amount` of `sell` into `buy` (token 0 is ETH) through the pool of fee tier
/// `fee`, or through that pool into `via` and on, returning at least `minimum` or reverting.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Swap {
    pub sell: Address,
    pub buy: Address,
    pub amount: U256,
    pub fee: U24,
    pub via: Option<Via>,
    pub minimum: U256,
}

/// Calls that run `swap` inside the solver contract.
///
/// One token needs none: the sold tokens are the bought tokens. ETH and WETH are one wrap or
/// unwrap. Otherwise each pool is one `exactInputSingle` step, which lets the router pull exactly
/// what that step sells (or, selling ETH, carries it as `value`). A two-hop swap's first step must
/// return at least what its second sells, so a price moved against it reverts the fill; one moved
/// in its favour leaves the difference, in the middle token, in the contract. Buying ETH, the last
/// step pays the router, and an `unwrapWETH9` of at least `minimum` sends all of it to the
/// contract as ETH. The contract grants each step's allowance just before the call and resets it
/// to zero just after, and refuses any step that would approve on its own. Only `SwapRouter02`'s
/// `exactInputSingle` and `unwrapWETH9` are used, so any router with them serves.
pub fn route(venue: &Venue, swap: &Swap) -> Vec<RouteCall> {
    let (sell, buy) = (swap.sell, swap.buy);
    if sell == buy {
        return Vec::new();
    }
    if venue.pooled(sell) == venue.pooled(buy) {
        // ETH and WETH: wrap or unwrap exactly the amount.
        let data = if sell.is_zero() {
            depositCall {}.abi_encode()
        } else {
            withdrawCall { wad: swap.amount }.abi_encode()
        };
        return vec![RouteCall {
            target: venue.weth,
            data: data.into(),
            token: Address::ZERO,
            allowance: U256::ZERO,
            value: if sell.is_zero() {
                swap.amount
            } else {
                U256::ZERO
            },
        }];
    }
    // The pools a swap goes through, each paying the next step, and the last the contract or, for
    // ETH, the router.
    let unwraps = buy.is_zero();
    let last = if unwraps { ADDRESS_THIS } else { venue.solver };
    let mut calls = match swap.via {
        None => vec![step(
            venue,
            (sell, buy, swap.fee),
            swap.amount,
            swap.minimum,
            last,
        )],
        Some(via) => vec![
            step(
                venue,
                (sell, via.token, swap.fee),
                swap.amount,
                via.amount,
                venue.solver,
            ),
            step(
                venue,
                (via.token, buy, via.fee),
                via.amount,
                swap.minimum,
                last,
            ),
        ],
    };
    if unwraps {
        calls.push(RouteCall {
            target: venue.router,
            data: unwrapWETH9Call {
                amountMinimum: swap.minimum,
                recipient: venue.solver,
            }
            .abi_encode()
            .into(),
            token: Address::ZERO,
            allowance: U256::ZERO,
            value: U256::ZERO,
        });
    }
    calls
}

/// One `exactInputSingle` of `amount` through the `(token in, token out, fee)` pool, paying
/// `recipient` at least `minimum`. ETH in is sent as `value`; ERC-20 in is pulled under the step's
/// allowance.
fn step(
    venue: &Venue,
    (sell, buy, fee): (Address, Address, U24),
    amount: U256,
    minimum: U256,
    recipient: Address,
) -> RouteCall {
    let call = exactInputSingleCall {
        params: ExactInputSingleParams {
            tokenIn: venue.pooled(sell),
            tokenOut: venue.pooled(buy),
            fee,
            recipient,
            amountIn: amount,
            amountOutMinimum: minimum,
            sqrtPriceLimitX96: Default::default(),
        },
    };
    let eth = sell.is_zero();
    RouteCall {
        target: venue.router,
        data: call.abi_encode().into(),
        token: if eth { Address::ZERO } else { sell },
        allowance: if eth { U256::ZERO } else { amount },
        value: if eth { amount } else { U256::ZERO },
    }
}

/// The quoter call that prices `amount` of `sell` into `buy` (pool tokens) at fee tier `fee`.
pub fn quote(sell: Address, buy: Address, amount: U256, fee: U24) -> quoteExactInputSingleCall {
    quoteExactInputSingleCall {
        params: QuoteExactInputSingleParams {
            tokenIn: sell,
            tokenOut: buy,
            amountIn: amount,
            fee,
            sqrtPriceLimitX96: Default::default(),
        },
    }
}

/// A market swap's auction (`POST /relay/intents/quote`): the credits an intent may ask so that a
/// solver fills it at once. The route returns `buy_amount`; the fill costs `network_cost` of it
/// and the adapter's fee of `fee_bps` comes on top of the credit (`owed`). The auction starts at
/// what is left of the quote, `startAmount = (buy − cost) / (1 + fee)`, and falls to what is left
/// after a slippage band of `slippage_bps`, so a price that moves a little still fills. `None`
/// when the network cost takes all of it.
pub fn swap_terms(
    buy_amount: U256,
    network_cost: U256,
    fee_bps: u16,
    slippage_bps: u64,
) -> Result<Option<(u128, u128)>> {
    let bps = U256::from(10_000u64);
    let with_fee = bps + U256::from(fee_bps);
    let low = muldiv(buy_amount, bps - U256::from(slippage_bps), bps, false)?;
    let credit = |total: U256| -> Result<Option<u128>> {
        let Some(left) = total
            .checked_sub(network_cost)
            .filter(|left| !left.is_zero())
        else {
            return Ok(None);
        };
        let credit = muldiv(left, bps, with_fee, false)?;
        Ok(u128::try_from(credit).ok().filter(|credit| *credit > 0))
    };
    Ok(match (credit(buy_amount)?, credit(low)?) {
        (Some(start), Some(end)) => Some((start, end)),
        _ => None,
    })
}

/// Calldata for `SealRouteSolver.fill` of `intent` alone, through the route of `swap`. An empty
/// route is still an array, so the adapter always calls the solver back.
pub fn fill(venue: &Venue, intent: &Intent, swap: &Swap) -> Bytes {
    fillCall {
        intents: vec![intent.clone()],
        route: route(venue, swap),
    }
    .abi_encode()
    .into()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::auction::tests::real;
    use alloy::primitives::{hex, keccak256};

    const USDC: Address = Address::repeat_byte(0x0C);
    const WETH: Address = Address::repeat_byte(0x0E);
    const DAI: Address = Address::repeat_byte(0x0D);
    const ETH: Address = Address::ZERO;

    fn venue() -> Venue {
        Venue {
            solver: Address::repeat_byte(0x50),
            router: Address::repeat_byte(0x60),
            weth: WETH,
        }
    }

    fn swap(sell: Address, buy: Address, amount: u64, minimum: u64) -> Swap {
        Swap {
            sell,
            buy,
            amount: U256::from(amount),
            fee: U24::from(500),
            via: None,
            minimum: U256::from(minimum),
        }
    }

    fn selector(signature: &str) -> [u8; 4] {
        keccak256(signature)[..4].try_into().unwrap()
    }

    /// SwapRouter02's, WETH9's and QuoterV2's selectors from the Uniswap deployment.
    #[test]
    fn calls_match_the_external_abis() {
        // The original SwapRouter adds a deadline and has another selector.
        assert_eq!(exactInputSingleCall::SELECTOR, hex!("04e45aaf"));
        assert_eq!(unwrapWETH9Call::SELECTOR, hex!("49404b7c"));
        assert_eq!(quoteExactInputSingleCall::SELECTOR, hex!("c6a5026a"));
        assert_eq!(
            quoteExactInputSingleCall::SELECTOR,
            selector("quoteExactInputSingle((address,address,uint256,uint24,uint160))")
        );
        assert_eq!(depositCall::SELECTOR, hex!("d0e30db0"));
        assert_eq!(withdrawCall::SELECTOR, hex!("2e1a7d4d"));
    }

    /// Gas in ETH converts to any token through both USD prices, rounded up; a purchase's worth
    /// is rounded down.
    #[test]
    fn gas_converts_to_the_bought_token_at_the_oracle_prices() {
        let usd = |dollars: u64| U256::from(dollars) * U256::from(10).pow(U256::from(18));
        let gwei = U256::from(10).pow(U256::from(9));
        // 0.015 ETH at $2,000 is $30: 30 USDC, or 0.015 WETH.
        let wei = U256::from(15_000_000u64) * gwei;
        assert_eq!(
            gas_in_token(wei, usd(2000), usd(1), 6).unwrap(),
            U256::from(30_000_000u64)
        );
        assert_eq!(gas_in_token(wei, usd(2000), usd(2000), 18).unwrap(), wei);
        // A cost below one base unit still costs one.
        assert_eq!(
            gas_in_token(U256::from(1), usd(2000), usd(1), 6).unwrap(),
            U256::from(1)
        );
        assert!(gas_in_token(wei, usd(2000), U256::ZERO, 6).is_err());
        assert_eq!(
            usd_value(U256::from(12_345_678u64), usd(1), 6).unwrap(),
            U256::from(12_345_678u64) * U256::from(10).pow(U256::from(12))
        );
    }

    #[test]
    fn positions_on_one_token_need_no_route() {
        assert!(route(&venue(), &swap(USDC, USDC, 1_000_000, 0)).is_empty());
        assert!(route(&venue(), &swap(ETH, ETH, 1_000_000, 0)).is_empty());
    }

    #[test]
    fn an_erc20_swap_lets_the_router_pull_exactly_what_it_sells_and_pays_the_solver() {
        let amount = U256::from(3_000_000_000u64);
        let mut wanted = swap(USDC, DAI, 3_000_000_000, 999);
        wanted.fee = U24::from(3000);
        let calls = route(&venue(), &wanted);
        assert_eq!(calls.len(), 1);
        // No approval step: the contract refuses those, and grants the step's allowance itself.
        assert_eq!(calls[0].target, venue().router);
        assert_eq!((calls[0].token, calls[0].allowance), (USDC, amount));
        assert!(calls[0].value.is_zero());
        let swap = exactInputSingleCall::abi_decode(&calls[0].data)
            .unwrap()
            .params;
        assert_eq!((swap.tokenIn, swap.tokenOut), (USDC, DAI));
        assert_eq!(swap.fee, U24::from(3000));
        assert_eq!(swap.recipient, venue().solver);
        assert_eq!(swap.amountIn, amount);
        assert_eq!(swap.amountOutMinimum, U256::from(999));
        assert!(swap.sqrtPriceLimitX96.is_zero());
    }

    /// Selling ETH: the router's ETH input, as `value`, with no allowance.
    #[test]
    fn selling_eth_sends_it_as_the_router_input() {
        let calls = route(&venue(), &swap(ETH, USDC, 5_000, 7));
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].target, venue().router);
        assert_eq!(
            (calls[0].token, calls[0].allowance, calls[0].value),
            (Address::ZERO, U256::ZERO, U256::from(5_000))
        );
        let swap = exactInputSingleCall::abi_decode(&calls[0].data)
            .unwrap()
            .params;
        assert_eq!((swap.tokenIn, swap.tokenOut), (WETH, USDC));
        assert_eq!(swap.recipient, venue().solver);
    }

    /// Buying ETH: the swap pays the router, which unwraps all of it to the solver contract.
    #[test]
    fn buying_eth_unwraps_the_whole_output_to_the_solver() {
        let calls = route(&venue(), &swap(USDC, ETH, 5_000, 7));
        assert_eq!(calls.len(), 2);
        let first = exactInputSingleCall::abi_decode(&calls[0].data)
            .unwrap()
            .params;
        assert_eq!((first.tokenIn, first.tokenOut), (USDC, WETH));
        assert_eq!(first.recipient, ADDRESS_THIS);
        assert_eq!(first.amountOutMinimum, U256::from(7));
        assert_eq!(
            (calls[0].token, calls[0].allowance),
            (USDC, U256::from(5_000))
        );
        assert_eq!(calls[1].target, venue().router);
        assert_eq!(
            (calls[1].token, calls[1].allowance),
            (Address::ZERO, U256::ZERO)
        );
        let unwrap = unwrapWETH9Call::abi_decode(&calls[1].data).unwrap();
        assert_eq!(unwrap.amountMinimum, U256::from(7));
        assert_eq!(unwrap.recipient, venue().solver);
    }

    #[test]
    fn eth_and_weth_wrap_and_unwrap() {
        let wrap = route(&venue(), &swap(ETH, WETH, 9, 0));
        assert_eq!(
            (wrap[0].target, wrap[0].value, wrap[0].data.to_vec()),
            (WETH, U256::from(9), depositCall {}.abi_encode())
        );
        let unwrap = route(&venue(), &swap(WETH, ETH, 9, 0));
        assert_eq!(unwrap[0].value, U256::ZERO);
        assert_eq!(
            withdrawCall::abi_decode(&unwrap[0].data).unwrap().wad,
            U256::from(9)
        );
    }

    /// Byte for byte what `abi.encodeCall(IUniswapV3SwapRouter02.exactInputSingle, (params))` gives.
    #[test]
    fn the_swap_is_encoded_as_seven_static_words() {
        let calls = route(&venue(), &swap(USDC, DAI, 0x1234, 0x99));
        let word = |tail: &str| format!("{tail:0>64}");
        let expected = [
            "04e45aaf".to_owned(),
            word(&"0c".repeat(20)),
            word(&"0d".repeat(20)),
            word("1f4"),
            word(&"50".repeat(20)),
            word("1234"),
            word("99"),
            word("0"),
        ]
        .concat();
        assert_eq!(hex::encode(&calls[0].data), expected);
    }

    /// A route through a middle token is two exact-input steps on the same router: the first
    /// sells everything into the middle token for at least what the second sells, and the second
    /// sells exactly that for the swap's minimum. Selling ETH through a middle token, the first
    /// step carries the ETH; buying ETH, the last pays the router, which unwraps.
    #[test]
    fn a_two_hop_swap_is_two_steps_through_the_middle_token() {
        let via = Some(Via {
            token: USDC,
            fee: U24::from(500),
            amount: U256::from(990),
        });
        let mut wanted = swap(DAI, WETH, 1_000, 3);
        wanted.fee = U24::from(3000);
        wanted.via = via;
        let calls = route(&venue(), &wanted);
        let steps: Vec<_> = calls
            .iter()
            .map(|call| {
                let swap = exactInputSingleCall::abi_decode(&call.data).unwrap().params;
                assert_eq!((call.target, call.token), (venue().router, swap.tokenIn));
                assert_eq!(call.allowance, swap.amountIn);
                (
                    swap.tokenIn,
                    swap.tokenOut,
                    swap.fee.to::<u32>(),
                    swap.amountIn,
                    swap.amountOutMinimum,
                    swap.recipient,
                )
            })
            .collect();
        let solver = venue().solver;
        assert_eq!(
            steps,
            [
                (DAI, USDC, 3000, U256::from(1_000), U256::from(990), solver),
                (USDC, WETH, 500, U256::from(990), U256::from(3), solver),
            ]
        );
        let mut eth_in = swap(ETH, DAI, 1_000, 3);
        eth_in.via = via;
        let calls = route(&venue(), &eth_in);
        assert_eq!((calls[0].value, calls[0].token), (U256::from(1_000), ETH));
        assert_eq!((calls[1].value, calls[1].token), (U256::ZERO, USDC));
        let mut eth_out = swap(DAI, ETH, 1_000, 3);
        eth_out.via = via;
        let calls = route(&venue(), &eth_out);
        assert_eq!(calls.len(), 3);
        let second = exactInputSingleCall::abi_decode(&calls[1].data)
            .unwrap()
            .params;
        assert_eq!((second.tokenOut, second.recipient), (WETH, ADDRESS_THIS));
        assert!(unwrapWETH9Call::abi_decode(&calls[2].data).is_ok());
    }

    /// What an owner is credited plus the adapter's fee never exceeds what the route returns less
    /// the network cost, at the start and at the floor of the auction.
    #[test]
    fn a_market_swap_leaves_the_solver_its_cost_at_both_ends_of_the_auction() {
        let (start, end) = swap_terms(U256::from(1_000_000u64), U256::from(20_000u64), 25, 50)
            .unwrap()
            .unwrap();
        // (1,000,000 − 20,000) / 1.0025 and (995,000 − 20,000) / 1.0025.
        assert_eq!((start, end), (977_556, 972_568));
        let owed = |credit: u128| credit + credit * 25 / 10_000;
        assert!(owed(start) <= 1_000_000 - 20_000);
        assert!(owed(end) <= 995_000 - 20_000);
        assert_eq!(
            swap_terms(U256::from(100u64), U256::ZERO, 0, 0).unwrap(),
            Some((100, 100))
        );
        // A cost that takes everything leaves no swap.
        assert_eq!(
            swap_terms(U256::from(1_000u64), U256::from(1_000u64), 0, 50).unwrap(),
            None
        );
        assert_eq!(
            swap_terms(U256::from(1_000u64), U256::from(996u64), 0, 50).unwrap(),
            None
        );
    }

    #[test]
    fn a_fill_carries_one_intent_and_its_route_unchanged() {
        let real = real();
        let intent = real
            .wire
            .check(real.chain_id, real.pool, real.adapter, real.now)
            .unwrap()
            .intent;
        let wanted = swap(USDC, ETH, 77, 5);
        let data = fill(&venue(), &intent, &wanted);
        let decoded = fillCall::abi_decode(&data).unwrap();
        assert_eq!(decoded.intents.len(), 1);
        assert_eq!(decoded.intents[0], intent);
        let built = route(&venue(), &wanted);
        assert_eq!(decoded.route.len(), built.len());
        for (sent, built) in decoded.route.iter().zip(&built) {
            assert_eq!(
                (
                    sent.target,
                    &sent.data,
                    sent.token,
                    sent.allowance,
                    sent.value
                ),
                (
                    built.target,
                    &built.data,
                    built.token,
                    built.allowance,
                    built.value
                )
            );
        }
        let empty =
            fillCall::abi_decode(&fill(&venue(), &intent, &swap(USDC, USDC, 9, 0))).unwrap();
        assert!(empty.route.is_empty());
    }
}
