//! Chain-specific Uniswap deployments and the small gas wallets used by run-all.
use super::*;
use crate::config::Config;

pub(crate) const BASE_USDC: Address =
    alloy::primitives::address!("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913");
const BASE_WETH: Address =
    alloy::primitives::address!("0x4200000000000000000000000000000000000006");
const BASE_ROUTER: Address =
    alloy::primitives::address!("0x2626664c2603336E57B271c5C0b26F421741e481");
const BASE_QUOTER: Address =
    alloy::primitives::address!("0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a");
const BASE_WSTETH: Address =
    alloy::primitives::address!("0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452");

/// Runtime hashes at the deployment profiles' fork blocks. The router and quoter embed
/// different immutables on each chain.
pub(crate) fn code_hashes(chain: u64) -> (B256, B256) {
    if chain == 8453 {
        (
            alloy::primitives::b256!(
                "38bd640f47df62b2fd5a6755a63f4976ad847dc9b946ae0d145d21d16bb124e4"
            ),
            alloy::primitives::b256!(
                "ceb5b8bc35e09fc64b1c48c6b920e0d2e37d5710e4f3ef214e1a81f75acee51e"
            ),
        )
    } else {
        (
            SWAP_ROUTER02_CODE_HASH,
            alloy::primitives::b256!(
                "06148f47d0f41a68d3bc970030a7150e5d608cfbc28d372440a2e41ce543d92b"
            ),
        )
    }
}

#[derive(Clone, Copy)]
pub(crate) struct GasWallet {
    pub floor_usd: u64,
    pub target_usd: u64,
    pub reserve_usd: u64,
    pub filler_floor_usd: u64,
    pub filler_target_usd: u64,
}

impl GasWallet {
    pub fn wei(self, amount_usd: u64, eth_usd: U256) -> Result<U256> {
        muldiv(dollars(amount_usd), U256::from(ETH), eth_usd, false)
    }
}

impl Policy {
    pub(crate) fn for_chain(chain: u64) -> Self {
        if chain != 8453 {
            return Self::default();
        }
        let to_weth = |fee| {
            vec![Hop {
                fee,
                token: BASE_WETH,
            }]
        };
        Self {
            router: BASE_ROUTER,
            quoter: BASE_QUOTER,
            weth: BASE_WETH,
            tokens: BTreeMap::from([
                (
                    BASE_USDC,
                    Token {
                        symbol: "USDC".into(),
                        decimals: 6,
                        usd: vec![feed("0x7e860098F58bBFC8648a4311b374B1D669a2bc6B", 95_040)],
                        path: to_weth(500),
                    },
                ),
                (
                    BASE_WSTETH,
                    Token {
                        symbol: "wstETH".into(),
                        decimals: 18,
                        usd: vec![
                            Feed {
                                address: address("0x43a5C292A453A3bF3606fa856197f09D7B74251a"),
                                decimals: 18,
                                max_age_seconds: 95_040,
                            },
                            feed("0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70", 1_320),
                        ],
                        path: to_weth(100),
                    },
                ),
            ]),
            ..Self::default()
        }
    }

    /// The automatic policy belongs to this process only. Never persist it into the
    /// operator's single-network configuration or infer it from an arbitrary chain ID.
    pub(crate) fn gas_wallet(config: &Config) -> Result<Self> {
        let (wallet, minimum, claim) = match config.chain_id {
            1 => (
                GasWallet {
                    floor_usd: 30,
                    target_usd: 50,
                    reserve_usd: 12,
                    filler_floor_usd: 5,
                    filler_target_usd: 12,
                },
                3,
                8,
            ),
            8453 => (
                GasWallet {
                    floor_usd: 8,
                    target_usd: 15,
                    reserve_usd: 3,
                    filler_floor_usd: 1,
                    filler_target_usd: 3,
                },
                1,
                1,
            ),
            _ => anyhow::bail!("Automatic gas wallets require Ethereum or Base"),
        };
        let mut policy = Self::for_chain(config.chain_id);
        // Keep the existing single-network treasury allowlist unchanged.
        if config.chain_id == 1 {
            policy.tokens.insert(
                address("0x1aBaEA1f7C830bD89Acc67eC4af516284b1bC33c"),
                Token {
                    symbol: "EURC".into(),
                    decimals: 6,
                    usd: vec![feed("0x04F84020Fdf10d9ee64D1dcC2986EDF2F556DA11", 95_040)],
                    path: vec![
                        Hop {
                            fee: 500,
                            token: ETHEREUM_USDC,
                        },
                        Hop {
                            fee: 500,
                            token: policy.weth,
                        },
                    ],
                },
            );
        }
        policy.gas_wallet = Some(wallet);
        policy
            .tokens
            .retain(|token, _| config.positions.iter().any(|p| p.token == *token));
        policy.min_swap_usd = minimum;
        policy.min_batch_usd = minimum;
        policy.max_swap_usd = wallet.target_usd;
        policy.poll_seconds = 60;
        policy.claim_fee_notes = true;
        policy.min_claim_usd = claim;
        policy.claim_interval_hours = 1;
        policy.pool_from_block = config.deployment_block;
        policy.max_fee_per_gas_wei = uint(&policy.max_fee_per_gas_wei)?
            .min(uint(&config.max_fee_per_gas_wei)?)
            .to_string();
        Ok(policy)
    }

    pub(crate) fn floor(&self, eth_usd: U256) -> Result<U256> {
        match self.gas_wallet {
            Some(wallet) => wallet.wei(wallet.floor_usd, eth_usd),
            None => self.executor.floor(),
        }
    }

    /// When the solver needs a refill, convert enough earned fees to cover its transfer
    /// without spending the executor's floor. Otherwise a near-empty solver and an executor
    /// just above the floor could both wait indefinitely for another paid relay.
    pub(crate) fn refill_floor(&self, snapshot: &Snapshot) -> Result<U256> {
        let floor = self.floor(snapshot.eth_usd)?;
        if self.gas_wallet.is_some()
            && let Some(held) = snapshot.filler
        {
            let (low, target) = self.filler_band(snapshot.eth_usd)?;
            if held < low {
                return Ok(floor.saturating_add(target - held));
            }
        }
        Ok(floor)
    }

    /// The solver spends its own ETH. Keep the two automatic wallets and their fee
    /// accounts within a combined $95 target at the price used for this pass.
    pub(crate) fn filler_band(&self, eth_usd: U256) -> Result<(U256, U256)> {
        match self.gas_wallet {
            Some(wallet) => Ok((
                wallet.wei(wallet.filler_floor_usd, eth_usd)?,
                wallet.wei(wallet.filler_target_usd, eth_usd)?,
            )),
            None => Ok((self.filler.floor()?, self.filler.target()?)),
        }
    }

    /// Bound the quote itself, not just the final calldata. A large fee collection
    /// should not become a large hot ETH balance. Small inputs wait for more fees.
    pub(crate) fn swap_amount(
        &self,
        balance: U256,
        remaining_wei: U256,
        decimals: u8,
        price: U256,
        eth_usd: U256,
    ) -> Result<U256> {
        if self.gas_wallet.is_none() {
            return Ok(balance);
        }
        let amount = muldiv(
            usd(remaining_wei, 18, eth_usd)?,
            U256::from(10).pow(U256::from(decimals)),
            price,
            false,
        )?
        .min(balance);
        Ok(
            if usd(amount, decimals, price)? < dollars(self.min_swap_usd) {
                U256::ZERO
            } else {
                amount
            },
        )
    }

    /// `amount`, or less when an earlier attempt already approved enough for a swap. Quotes and
    /// caps move every pass: paying for a reset and a new approval each time one failed would
    /// spend the gas this wallet is short of.
    pub(crate) fn within_allowance(
        &self,
        amount: U256,
        allowance: U256,
        decimals: u8,
        price: U256,
    ) -> Result<U256> {
        if self.gas_wallet.is_none()
            || allowance >= amount
            || usd(allowance, decimals, price)? < dollars(self.min_swap_usd)
        {
            return Ok(amount);
        }
        Ok(allowance)
    }
}

impl Batch {
    /// Worst-case gas units used for the profitability check, before approving anything.
    pub(crate) fn swap_gas(&self, policy: &Policy) -> u64 {
        let legs = self
            .legs
            .iter()
            .map(|leg| (leg.token, 1))
            .collect::<Vec<_>>();
        batch_gas(policy, &legs, !self.pull.is_zero(), 0)
    }

    pub(crate) fn amounts(&self, weth: Address) -> BTreeMap<Address, U256> {
        let mut amounts = BTreeMap::<Address, U256>::new();
        for leg in &self.legs {
            *amounts.entry(leg.token).or_default() += leg.amount;
        }
        if !self.pull.is_zero() {
            amounts.insert(weth, self.pull);
        }
        amounts
    }
}

#[cfg(test)]
mod tests;
