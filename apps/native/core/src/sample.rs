//! A sample transfer witness for benchmarks and tests: two funded notes of one key at leaves 0 and
//! 1, paying 300 to a fresh precommitment with a private fee note of 2. The same witness as
//! `crates/seal-wasm/src/tests_witness.rs` and scripts/hash-based/test-wasm.sh, on a local chain
//! (31337), so it proves nothing about real funds.

use rand::SeedableRng;
use rand::rngs::StdRng;
use seal_client::codec::digest_hex;
use seal_client::notes::{NoteFile, Position};
use seal_core::note::{Owner, pk, random_digest, random_sk};

pub fn transfer_witness() -> String {
    let mut rng = StdRng::seed_from_u64(0x5ea1);
    let sk = random_sk(&mut rng);
    let pos = Position {
        token: [0x0a; 20],
        mode: 0,
    };
    let note = |shares: u128, rng: &mut StdRng| NoteFile {
        sk,
        owner: Owner::new(pk(&sk), rng),
        note: Some((pos, shares)),
        pending: None,
        deposit_hint: None,
    };
    let (a, b) = (note(1000, &mut rng), note(500, &mut rng));
    let leaves = format!(
        "0 {} {}",
        digest_hex(&a.cm().expect("a funded note")),
        digest_hex(&b.cm().expect("a funded note"))
    );
    format!(
        r#"{{"in": [{}, {}], "inIndex": [0, 1], "leaves": ["{leaves}"], "toPre": "{}",
        "toShares": "300", "feePre": "{}", "feeShares": "2", "chainId": 31337,
        "pool": "0x00000000000000000000000000000000000e4001",
        "relayer": "0x00000000000000000000000000000000000e4002", "expiry": 1800003600}}"#,
        a.json(),
        b.json(),
        digest_hex(&random_digest(&mut rng)),
        digest_hex(&random_digest(&mut rng)),
    )
}
