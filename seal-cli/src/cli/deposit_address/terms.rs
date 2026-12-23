//! SPEC section 4.12. Match the app's deterministic address and independently
//! check the factory quote before returning a destination.
use alloy::{
    primitives::{Address, B256, U256, keccak256},
    signers::local::Secp256k1Signer,
    sol_types::SolValue,
};
use anyhow::{Result, anyhow, ensure};
use hkdf::Hkdf;
use k256::{
    Scalar, WideBytes,
    elliptic_curve::{bigint::U512, ops::ReduceNonZero},
};
use seal_core::keys::DepositAddress;
use serde_json::{Value, json};
use sha2::Sha256;
use zeroize::Zeroizing;

use crate::{
    abi::SealDepositAddressFactory::DepositTerms,
    wallet::{Keys, b256},
};

const MAX_FEE_BPS: u16 = 200;

/// The terms are permanent. Use the same schedules as exchangeDepositFees
/// in apps/web/src/exchange-deposit.ts. An unknown asset has no schedule.
pub(super) fn max_fee(symbol: &str, decimals: u8) -> Option<u128> {
    let unit = 10u128.checked_pow(decimals.into())?;
    match symbol {
        "USDC" | "USDT" | "DAI" | "USDS" | "PYUSD" => unit.checked_mul(3),
        "ETH" | "WETH" if decimals >= 3 => Some(unit / 1000),
        _ => None,
    }
}

pub(super) struct Destination {
    pub index: u32,
    pub factory: Address,
    pub address: Address,
    pub terms: DepositTerms,
}

impl Destination {
    pub fn derive(
        keys: &Keys,
        chain: u64,
        factory: Address,
        position: U256,
        max_fee: u128,
        index: u32,
    ) -> Result<Self> {
        Self::from_schedule(
            keys,
            DepositAddress {
                chain_id: chain,
                factory: factory.0.0,
                position: position.to_be_bytes(),
                max_fee,
                max_fee_bps: MAX_FEE_BPS,
                index,
            },
        )
    }

    fn from_schedule(keys: &Keys, schedule: DepositAddress) -> Result<Self> {
        let position = U256::from_be_bytes(schedule.position);
        let factory = Address::from(schedule.factory);
        let index = schedule.index;
        ensure!(
            position.bit_len() <= 160,
            "Deposit addresses require an idle position."
        );
        ensure!(index < 1 << 31, "Invalid deposit address index.");
        let Keys::Words {
            account,
            deposit_key,
            ..
        } = keys
        else {
            return Err(anyhow!("Deposit addresses require a recovery account."));
        };
        let nonce = schedule.nonce(deposit_key);
        let owner = account.deposit_owner(&nonce).map_err(|e| anyhow!("{e}"))?;
        let terms = DepositTerms {
            position,
            precommitment: b256(&owner.pre()),
            hint: B256::from(account.domain.deposit_hint(&nonce)),
            maxFee: schedule.max_fee,
            maxFeeBps: schedule.max_fee_bps,
            rescuer: rescuer(deposit_key, schedule.chain_id, factory, &nonce)?,
        };
        Ok(Self {
            index,
            factory,
            address: address_of(factory, &terms),
            terms,
        })
    }

    pub fn cap(&self, amount: U256) -> U256 {
        // The percentage bound rounds down. Divide first so even a read of an
        // unexpectedly large public balance cannot overflow.
        let bps = U256::from(self.terms.maxFeeBps);
        let unit = U256::from(10_000);
        (amount / unit * bps + amount % unit * bps / unit).min(U256::from(self.terms.maxFee))
    }

    /// The relayer needs only the terms made public by a sweep. Never give
    /// it an index, account identifier, intended amount, or private key.
    pub fn registration(&self) -> Value {
        let t = &self.terms;
        json!({"terms":{
            "position": B256::from(t.position), "precommitment": t.precommitment, "hint": t.hint,
            "maxFee":t.maxFee.to_string(),"maxFeeBps":t.maxFeeBps, "rescuer":t.rescuer,
        }})
    }
}

/// The SDK's depositAddressRescuer using k256's nonzero scalar reduction.
/// Only the public recovery address leaves this function.
fn rescuer(key: &[u8; 32], chain: u64, factory: Address, nonce: &[u8; 16]) -> Result<Address> {
    let info = format!("rescuer|{chain}|{factory:#x}|d:{}", hex::encode(nonce));
    let mut wide = Zeroizing::new([0u8; 64]);
    Hkdf::<Sha256>::new(Some(b"seal.deposit-address"), key)
        .expand(info.as_bytes(), &mut wide[..])
        .map_err(|_| anyhow!("Cannot derive the address recovery key."))?;
    let scalar = Zeroizing::new(<Scalar as ReduceNonZero<U512>>::reduce_nonzero_bytes(
        WideBytes::from_slice(&wide[..]),
    ));
    let bytes = Zeroizing::new(<[u8; 32]>::from(scalar.to_bytes()));
    Ok(Secp256k1Signer::from_slice(&bytes[..])?.address())
}

/// Same immutable-argument clone as the relayer's domain::deposit_address::address_of.
fn address_of(factory: Address, terms: &DepositTerms) -> Address {
    let args = terms.abi_encode();
    let mut code = Vec::with_capacity(args.len() + 55);
    code.push(0x61);
    code.extend_from_slice(&((args.len() + 45) as u16).to_be_bytes());
    code.extend_from_slice(&alloy::primitives::hex!(
        "3d81600a3d39f3363d3d373d3d3d363d73"
    ));
    code.extend_from_slice(factory.create(1).as_slice());
    code.extend_from_slice(&alloy::primitives::hex!("5af43d82803e903d91602b57fd5bf3"));
    code.extend_from_slice(&args);
    factory.create2(B256::ZERO, keccak256(code))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn same_idle_address_as_the_typescript_sdk() {
        // depositAddress.test.ts derives the idle version of this recovery
        // vector, which was originally issued for a lending position.
        let v: Value = serde_json::from_str(include_str!(
            "../../../../crates/seal-core/testdata/keys.json"
        ))
        .unwrap();
        let a = &v["depositAddresses"][0];
        let chain = v["chainId"].as_u64().unwrap();
        let words = v["accounts"][v["secretsOfAccount"].as_u64().unwrap() as usize]["phrase"]
            .as_str()
            .unwrap();
        let keys =
            Keys::from_words(words, chain, v["pool"].as_str().unwrap().parse().unwrap()).unwrap();
        let factory: Address = a["factory"].as_str().unwrap().parse().unwrap();
        let position = a["position"].as_str().unwrap().parse::<U256>().unwrap();
        let max = a["maxFee"].as_str().unwrap().parse().unwrap();
        let index = a["index"].as_u64().unwrap() as u32;
        let derive = |id: U256| {
            Destination::from_schedule(
                &keys,
                DepositAddress {
                    chain_id: chain,
                    factory: factory.0.0,
                    position: id.to_be_bytes(),
                    max_fee: max,
                    max_fee_bps: 50,
                    index,
                },
            )
        };
        assert!(derive(position).is_err());
        let address = derive(position & ((U256::from(1) << 160) - U256::from(1))).unwrap();
        assert_eq!(
            address.address.to_checksum(None),
            "0x7eDf51015ee637313cE4D5C71746546C0Fd935CD"
        );
        assert_eq!(
            address.registration()["terms"].as_object().unwrap().len(),
            6
        );
        assert_eq!(address.cap(U256::from(199)), U256::ZERO);
        assert_eq!(address.cap(U256::from(200)), U256::from(1));
        assert_eq!(address.cap(U256::MAX), U256::from(max));
    }

    #[test]
    fn fees_follow_the_app_schedule() {
        assert_eq!(max_fee("USDC", 6), Some(3_000_000));
        assert_eq!(max_fee("DAI", 18), Some(3_000_000_000_000_000_000));
        assert_eq!(max_fee("ETH", 18), Some(1_000_000_000_000_000));
        assert_eq!(max_fee("WETH", 2), None);
        assert_eq!(max_fee("USDT", 255), None);
        assert_eq!(max_fee("WBTC", 8), None);
    }
}
