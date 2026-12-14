//! Ethereum ERC-20 market orders. Only these locally encoded swaps can reach the
//! callback. Multicall batches read-only quotes at the same block as previewRedeem.
use super::{Head, Pricing, Routes, Venue, solver};
use crate::domain::{
    auction::{Intent, RouteCall, fillCall},
    deposit_address::{Call3, MULTICALL3, aggregate3Call},
    quote::muldiv,
};
use alloy::{
    primitives::{Address, B256, Bytes, U256, aliases::U24, keccak256},
    sol,
    sol_types::SolCall,
};
use anyhow::{Result, ensure};
use futures_util::{StreamExt, stream};
use serde::Deserialize;
use serde_json::json;
use std::sync::LazyLock;

sol! {
    function quoteExactInput(bytes path, uint256 amountIn) returns (
        uint256 amountOut, uint160[] sqrtPriceX96AfterList, uint32[] initializedTicksCrossedList, uint256 gasEstimate
    );
    struct ExactInputParams { bytes path; address recipient; uint256 amountIn; uint256 amountOutMinimum; }
    function exactInput(ExactInputParams params) payable returns (uint256);
    interface Stable {
        function get_dy(int128 i, int128 j, uint256 dx) view returns (uint256);
        function exchange(int128 i, int128 j, uint256 dx, uint256 min_dy) returns (uint256);
    }
    interface Crypto {
        function get_dy(uint256 i, uint256 j, uint256 dx) view returns (uint256);
        function exchange(uint256 i, uint256 j, uint256 dx, uint256 min_dy) returns (uint256);
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Policy {
    router: Address,
    quoter: Address,
    via: Vec<Address>,
    fees: Vec<u32>,
    base_gas: u64,
    v3_gas: u64,
    hop_gas: u64,
    stable_gas: u64,
    crypto_gas: u64,
    curve: Vec<Pool>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Pool {
    address: Address,
    coins: Vec<Address>,
    code_hash: B256,
    stable: bool,
}
static POLICY: LazyLock<Policy> = LazyLock::new(|| {
    serde_json::from_str(include_str!(
        "../../../../config/intent-routing.ethereum.json"
    ))
    .expect("checked Ethereum route policy")
});

/// Default settings are enabled only by the Ethereum operator, after binding
/// the local adapter and callback to the selected deployment.
pub(crate) fn ethereum_defaults(
    contract: Address,
    cap: String,
    endpoint: String,
) -> crate::config::Solver {
    crate::config::Solver {
        contract,
        swap_router: POLICY.router,
        wrapped_native: Some(POLICY.via[0]),
        pool_fee: 500,
        poll_seconds: 4,
        max_fee_per_gas_wei: cap,
        quoter: Some(POLICY.quoter),
        fee_tiers: POLICY.fees.clone(),
        via: POLICY.via.clone(),
        mock_market: None,
        min_notional_usd: 250,
        min_gas_margin_bps: 500,
        private_rpc_url: Some(endpoint),
        public_fallback_blocks: 5,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Path {
    V3 {
        fee: U24,
        via: Option<(Address, U24)>,
    },
    Curve {
        pool: Address,
        stable: bool,
        i: u8,
        j: u8,
    },
}

#[derive(Debug, Clone, Copy)]
struct Leg {
    sell: Address,
    buy: Address,
    input: U256,
    path: Path,
    output: U256,
}
impl Leg {
    fn packed(self) -> Bytes {
        let mut path = self.sell.to_vec();
        if let Path::V3 { fee, via } = self.path {
            path.extend(fee.to_be_bytes::<3>());
            if let Some((hub, second)) = via {
                path.extend(hub.as_slice());
                path.extend(second.to_be_bytes::<3>());
            }
        }
        path.extend(self.buy.as_slice());
        path.into()
    }

    fn quote(self) -> Call3 {
        let dx = self.input;
        let (target, data) = match self.path {
            Path::V3 { .. } => (
                POLICY.quoter,
                quoteExactInputCall {
                    path: self.packed(),
                    amountIn: dx,
                }
                .abi_encode(),
            ),
            Path::Curve {
                pool,
                stable: true,
                i,
                j,
            } => (
                pool,
                Stable::get_dyCall {
                    i: i.into(),
                    j: j.into(),
                    dx,
                }
                .abi_encode(),
            ),
            Path::Curve {
                pool,
                stable: false,
                i,
                j,
            } => (
                pool,
                Crypto::get_dyCall {
                    i: U256::from(i),
                    j: U256::from(j),
                    dx,
                }
                .abi_encode(),
            ),
        };
        Call3 {
            target,
            allowFailure: true,
            callData: data.into(),
        }
    }

    fn step(self, venue: Venue, minimum: U256) -> RouteCall {
        let dx = self.input;
        let (target, data) = match self.path {
            Path::V3 { .. } => (
                venue.router,
                exactInputCall {
                    params: ExactInputParams {
                        path: self.packed(),
                        recipient: venue.solver,
                        amountIn: dx,
                        amountOutMinimum: minimum,
                    },
                }
                .abi_encode(),
            ),
            Path::Curve {
                pool,
                stable: true,
                i,
                j,
            } => (
                pool,
                Stable::exchangeCall {
                    i: i.into(),
                    j: j.into(),
                    dx,
                    min_dy: minimum,
                }
                .abi_encode(),
            ),
            Path::Curve {
                pool,
                stable: false,
                i,
                j,
            } => (
                pool,
                Crypto::exchangeCall {
                    i: U256::from(i),
                    j: U256::from(j),
                    dx,
                    min_dy: minimum,
                }
                .abi_encode(),
            ),
        };
        RouteCall {
            target,
            data: data.into(),
            token: self.sell,
            allowance: dx,
            value: U256::ZERO,
        }
    }

    fn gas(self) -> u64 {
        match self.path {
            Path::V3 { via, .. } => POLICY.v3_gas + if via.is_some() { POLICY.hop_gas } else { 0 },
            Path::Curve { stable: true, .. } => POLICY.stable_gas,
            Path::Curve { .. } => POLICY.crypto_gas,
        }
    }

    // Both legs have identical endpoints and at most one distinct intermediate.
    fn independent(self, other: Self) -> bool {
        match (self.path, other.path) {
            (
                Path::V3 {
                    fee: a,
                    via: Some((x, b)),
                },
                Path::V3 {
                    fee: c,
                    via: Some((y, d)),
                },
            ) => x != y || (a != c && b != d),
            (a, b) => a != b,
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub(super) struct Route {
    first: Leg,
    second: Option<Leg>,
}

impl Route {
    pub(super) fn gas(self) -> u64 {
        POLICY.base_gas + self.first.gas() + self.second.map_or(0, Leg::gas)
    }
    pub(super) fn output(self) -> U256 {
        self.first.output + self.second.map_or(U256::ZERO, |l| l.output)
    }
    fn steps(self, venue: Venue, floor: U256) -> Result<Vec<RouteCall>> {
        let Some(second) = self.second else {
            return Ok(vec![self.first.step(venue, floor)]);
        };
        let first_min = muldiv(floor, self.first.output, self.output(), false)?;
        Ok(vec![
            self.first.step(venue, first_min),
            second.step(venue, floor - first_min),
        ])
    }
    pub(super) fn fill(self, venue: Venue, intent: &Intent, floor: U256) -> Result<Bytes> {
        Ok(fillCall {
            intents: vec![intent.clone()],
            route: self.steps(venue, floor)?,
        }
        .abi_encode()
        .into())
    }
}

async fn quotes(routes: &Routes, legs: Vec<Leg>, head: &Head) -> Vec<Leg> {
    let mut batches = stream::iter(
        legs.chunks(16)
            .map(|chunk| async move {
                let calls = chunk.iter().map(|l| l.quote()).collect();
                let result = routes
                    .rpc
                    .call(MULTICALL3, aggregate3Call { calls }, head)
                    .await?;
                ensure!(result.len() == chunk.len(), "Incomplete route quotes");
                let mut good = Vec::new();
                for (leg, reply) in chunk.iter().zip(result) {
                    if !reply.success || reply.returnData.len() < 32 {
                        continue;
                    }
                    // Both quote types return the amount in their first word.
                    let output = U256::from_be_slice(&reply.returnData[..32]);
                    if !output.is_zero() && output <= U256::from(u128::MAX) {
                        good.push(Leg { output, ..*leg });
                    }
                }
                Ok::<_, anyhow::Error>(good)
            })
            .collect::<Vec<_>>(),
    )
    .buffered(3);
    let mut results = Vec::new();
    while let Some(batch) = batches.next().await {
        // A provider can reject just one expensive batch. Keep complete replies
        // from other batches and require both exact quotes before splitting.
        if let Ok(good) = batch {
            results.extend(good);
        }
    }
    results
}

fn rank(paths: &mut [Route], cost: Option<(U256, Pricing)>) -> Result<()> {
    let mut scores = Vec::new();
    for &path in paths.iter() {
        let gas = if let Some((price, p)) = cost {
            solver::gas_in_token(
                price.saturating_mul(U256::from(path.gas())),
                p.native,
                p.token,
                p.decimals,
            )?
        } else {
            U256::ZERO
        };
        scores.push((path, path.output().saturating_sub(gas)));
    }
    scores.sort_by_key(|(path, net)| {
        (
            std::cmp::Reverse(*net),
            path.gas(),
            std::cmp::Reverse(path.output()),
        )
    });
    for (slot, (route, _)) in paths.iter_mut().zip(scores) {
        *slot = route;
    }
    Ok(())
}

impl Routes {
    pub(super) fn ethereum_market(&self, sell: Address, buy: Address) -> bool {
        matches!(self.config.chain_id, 1 | 31337 | 31339)
            && !sell.is_zero()
            && !buy.is_zero()
            && sell != buy
            && self.venue.router == POLICY.router
            && self.quoter == Some(POLICY.quoter)
            && self.venue.weth == POLICY.via[0]
    }

    pub(super) async fn market_paths(
        &mut self,
        sell: Address,
        buy: Address,
        amount: U256,
        cost: Option<(U256, Pricing)>,
        head: &Head,
    ) -> Result<Vec<Route>> {
        self.at(head);
        let mut paths: Vec<_> = POLICY
            .fees
            .iter()
            .map(|&f| U24::from(f))
            .filter(|fee| self.tiers.contains(fee))
            .map(|fee| Path::V3 { fee, via: None })
            .collect();
        for pool in &POLICY.curve {
            let index = |token| pool.coins.iter().position(|&c| c == token).map(|i| i as u8);
            let (Some(i), Some(j)) = (index(sell), index(buy)) else {
                continue;
            };
            if !self.answers.curve.contains_key(&pool.address) {
                let code = self
                    .rpc
                    .request("eth_getCode", json!([pool.address, head.at()]))
                    .await;
                let valid = code
                    .ok()
                    .and_then(|v| v.as_str()?.parse::<Bytes>().ok())
                    .is_some_and(|code| keccak256(code) == pool.code_hash);
                self.answers.curve.insert(pool.address, valid);
            }
            if self.answers.curve[&pool.address] {
                paths.push(Path::Curve {
                    pool: pool.address,
                    stable: pool.stable,
                    i,
                    j,
                });
            }
        }
        let mut sizes = vec![amount];
        let half = amount / U256::from(2);
        if !half.is_zero() {
            sizes.push(half);
            if amount - half != half {
                sizes.push(amount - half)
            }
        }
        let mut probes = Vec::new();
        let hubs: Vec<_> = self
            .via
            .iter()
            .copied()
            .filter(|&h| h != sell && h != buy)
            .collect();
        for &input in &sizes {
            for &path in &paths {
                let leg = Leg {
                    sell,
                    buy,
                    path,
                    input,
                    output: U256::ZERO,
                };
                probes.push(leg);
                if matches!(path, Path::V3 { .. }) {
                    probes.extend(hubs.iter().map(|&buy| Leg { buy, ..leg }));
                }
            }
        }
        let mut priced = quotes(self, probes, head).await;
        let mut via = Vec::new();
        for &input in &sizes {
            for &hub in &hubs {
                let mut first = None;
                for &leg in &priced {
                    if leg.input == input
                        && leg.buy == hub
                        && first.is_none_or(|l: Leg| leg.output > l.output)
                    {
                        first = Some(leg)
                    }
                }
                if let Some(Leg {
                    path: Path::V3 { fee, .. },
                    ..
                }) = first
                {
                    for &path in &paths {
                        if let Path::V3 { fee: second, .. } = path {
                            via.push(Leg {
                                sell,
                                buy,
                                input,
                                path: Path::V3 {
                                    fee,
                                    via: Some((hub, second)),
                                },
                                output: U256::ZERO,
                            });
                        }
                    }
                }
            }
        }
        priced.retain(|leg| leg.buy == buy);
        priced.extend(quotes(self, via, head).await);
        let mut choices: Vec<_> = priced
            .iter()
            .filter(|l| l.input == amount)
            .map(|&first| Route {
                first,
                second: None,
            })
            .collect();
        for &first in priced.iter().filter(|l| l.input == half) {
            for &other in priced
                .iter()
                .filter(|l| l.input == amount - half && first.independent(**l))
            {
                choices.push(Route {
                    first,
                    second: Some(other),
                });
            }
        }
        rank(&mut choices, cost)?;
        // Refine just the best disjoint pair, in a single batch, including
        // asymmetric splits. Rounding belongs to the second leg.
        if amount >= U256::from(10)
            && let Some(Route {
                first,
                second: Some(second),
            }) = choices.iter().find(|r| r.second.is_some()).copied()
        {
            let mut grid = Vec::new();
            for i in [1, 2, 3, 4, 6, 7, 8, 9] {
                let input = muldiv(amount, U256::from(i), U256::from(10), false)?;
                grid.push(Leg { input, ..first });
                grid.push(Leg {
                    input: amount - input,
                    ..second
                });
            }
            {
                let refined = quotes(self, grid, head).await;
                for &a in refined.iter().filter(|a| a.path == first.path) {
                    if let Some(&b) = refined
                        .iter()
                        .find(|b| b.path == second.path && b.input == amount - a.input)
                    {
                        choices.push(Route {
                            first: a,
                            second: Some(b),
                        });
                    }
                }
                rank(&mut choices, cost)?;
            }
        }
        // Limit proof verification work to a split, a Curve pool and a V3 path.
        let mut seen = [false; 3];
        choices.retain(|r| {
            let kind = if r.second.is_some() {
                0
            } else if matches!(r.first.path, Path::Curve { .. }) {
                1
            } else {
                2
            };
            !std::mem::replace(&mut seen[kind], true)
        });
        Ok(choices)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn leg(path: Path, input: u64, output: u64) -> Leg {
        Leg {
            sell: POLICY.via[1],
            buy: POLICY.via[2],
            input: U256::from(input),
            output: U256::from(output),
            path,
        }
    }
    fn uni(fee: u32) -> Path {
        Path::V3 {
            fee: U24::from(fee),
            via: None,
        }
    }
    fn curve() -> Path {
        Path::Curve {
            pool: POLICY.curve[1].address,
            stable: true,
            i: 0,
            j: 1,
        }
    }
    #[test]
    fn one_thousand_usdc_flips_venue_when_gas_doubles() {
        let price = Pricing {
            native: U256::from(1458_000000000000000000u128),
            token: U256::from(10).pow(U256::from(18)),
            decimals: 6,
        };
        let mut choices = [
            Route {
                first: leg(uni(100), 1_000_000_000, 1_000_330_542),
                second: None,
            },
            Route {
                first: leg(curve(), 1_000_000_000, 1_000_384_086),
                second: None,
            },
        ];
        rank(&mut choices, Some((U256::from(1_000_000_000u64), price))).unwrap();
        assert_eq!(choices[0].first.path, curve());
        rank(&mut choices, Some((U256::from(2_000_000_000u64), price))).unwrap();
        assert_eq!(choices[0].first.path, uni(100));
    }
    #[test]
    fn no_double_counting_on_either_hop() {
        let via = |a: u32, b: u32| {
            leg(
                Path::V3 {
                    fee: U24::from(a),
                    via: Some((POLICY.via[0], U24::from(b))),
                },
                5,
                10,
            )
        };
        let a = via(100, 500);
        assert!(!a.independent(via(100, 3000)));
        assert!(!a.independent(via(3000, 500)));
        assert!(a.independent(via(500, 100)));
        assert!(!leg(curve(), 1, 1).independent(leg(curve(), 2, 2)));
    }
    #[test]
    fn split_encodes_exact_allowances_and_assigns_all_rounding_to_the_last_minimum() {
        let venue = Venue {
            solver: Address::repeat_byte(1),
            router: POLICY.router,
            weth: POLICY.via[0],
        };
        let first = leg(
            Path::V3 {
                fee: U24::from(500),
                via: Some((venue.weth, U24::from(100))),
            },
            33,
            32,
        );
        let second = leg(curve(), 68, 67);
        let steps = Route {
            first,
            second: Some(second),
        }
        .steps(venue, U256::from(98))
        .unwrap();
        let a = exactInputCall::abi_decode(&steps[0].data).unwrap().params;
        let b = Stable::exchangeCall::abi_decode(&steps[1].data).unwrap();
        assert_eq!(a.amountOutMinimum + b.min_dy, U256::from(98));
        assert_eq!(a.amountIn, steps[0].allowance);
        assert_eq!(b.dx, steps[1].allowance);
        assert_eq!(steps[0].allowance + steps[1].allowance, U256::from(101));
        assert_eq!(a.recipient, venue.solver);
        assert_eq!(a.path.len(), 66);
        assert_eq!((b.i, b.j), (0, 1));
        assert_eq!(steps[1].target, POLICY.curve[1].address);
        assert!(
            steps
                .iter()
                .all(|s| s.token == first.sell && s.value.is_zero())
        );
    }
}
