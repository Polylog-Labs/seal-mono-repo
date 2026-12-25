//! The action hashes the adapters bind into a proof's context, computed here exactly as the
//! contracts compute them. They are never read from the RPC: a provider that answered with the
//! hash of another owner's conversion or intent would get the proof to pay that owner.

use alloy::{
    primitives::{Address, B256, U256, keccak256},
    sol_types::SolValue,
};
use seal_core::domains::INTENT_DOMAIN;

use crate::abi::IntentTerms;

/// `ConvertAdapter.CONVERT_DOMAIN = keccak256("pq3.convert")`'s preimage (SPEC §4.11).
const CONVERT_DOMAIN: &str = "pq3.convert";

/// `ConvertAdapter.convertHash`: `keccak256(abi.encode(CONVERT_DOMAIN, block.chainid, adapter,
/// toPosition, ownerPrecommitment))`.
pub fn convert_hash(chain_id: u64, adapter: Address, to_position: U256, owner: B256) -> B256 {
    keccak256(
        (
            keccak256(CONVERT_DOMAIN),
            U256::from(chain_id),
            adapter,
            to_position,
            owner,
        )
            .abi_encode_params(),
    )
}

/// `IntentAdapter.intentHash`: `keccak256(abi.encode(INTENT_DOMAIN, block.chainid, adapter,
/// terms))`, the intent's id.
pub fn intent_hash(chain_id: u64, adapter: Address, terms: &IntentTerms) -> B256 {
    keccak256(
        (
            keccak256(INTENT_DOMAIN),
            U256::from(chain_id),
            adapter,
            terms.clone(),
        )
            .abi_encode_params(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloy::primitives::{address, b256};

    /// `(1 << 160) | token`: the Aave position of `token`.
    fn aave(token: Address) -> U256 {
        (U256::from(1) << 160) | U256::from_be_slice(token.as_slice())
    }

    /// Vectors of the Solidity expression in `ConvertAdapter.convertHash`, evaluated by solc
    /// (`chisel eval 'keccak256(abi.encode(keccak256("pq3.convert"), uint256(CHAIN), ADAPTER,
    /// TO_POSITION, OWNER))'`).
    #[test]
    fn convert_hashes_match_the_adapter() {
        let adapter = address!("0x0000000000000000000000000000000000c0ffee");
        for (chain, to, owner, hash) in [
            (
                1,
                aave(address!("0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48")),
                b256!("0x7721dfcf1daabcde256684d2bcdacb77ddc1b997ce84d3626856696c12903618"),
                b256!("0x9c3b7b7554b10adc1a45bfb432a2b7de957b91574217722a8158d20947421ad1"),
            ),
            (
                1,
                U256::ZERO,
                b256!("0x6ecba1b22d5e247d4465913e4ea485413b89ce6834e884bd65657312226498ca"),
                b256!("0x0255d76ec3d0dcdc2ed2c3c298509fb353f40ce7421f835bad690aa524a164de"),
            ),
            (
                8453,
                aave(address!("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913")),
                b256!("0x6ecba1b22d5e247d4465913e4ea485413b89ce6834e884bd65657312226498ca"),
                b256!("0x2aa768a1d71319636a9826f4b91b2ea1ae242a8cc58eed39a54673a54793be39"),
            ),
        ] {
            assert_eq!(convert_hash(chain, adapter, to, owner), hash);
        }
    }

    /// The intent of the pool's real-proof fixture, whose hash `SealPoolReal.t.sol` checks
    /// against `IntentAdapter.intentHash`, and the same terms on Base (`chisel eval` as above).
    #[test]
    fn intent_hashes_match_the_adapter() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../seal-pool/packages/contracts/test/fixtures/seal/pool-real-p100t.json");
        let fixture: serde_json::Value =
            serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        let intent = &fixture["intent"];
        let words: Vec<U256> = serde_json::from_value(intent["terms"].clone()).unwrap();
        let small = |k: usize| u128::try_from(words[k]).unwrap();
        let time = |k: usize| u64::try_from(words[k]).unwrap();
        let terms = IntentTerms {
            sellPosition: words[0],
            sellShares: small(1),
            buyPosition: words[2],
            startAmount: small(3),
            endAmount: small(4),
            auctionStart: time(5),
            auctionEnd: time(6),
            expiresAt: time(7),
            receivePrecommitment: B256::from(words[8]),
            nonce: B256::from(words[9]),
        };
        let adapter: Address = serde_json::from_value(intent["recipient"].clone()).unwrap();
        let hash: B256 = serde_json::from_value(intent["intentHash"].clone()).unwrap();
        let chain = fixture["chainId"].as_u64().unwrap();
        assert_eq!(intent_hash(chain, adapter, &terms), hash);
        assert_eq!(
            intent_hash(8453, adapter, &terms),
            b256!("0xcee29f7255083412e59382a1c68f960fa609ead15d3577ae3a3bb11c0ee4bad4")
        );
    }
}
