//! Decode the shipped Solidity opening tables and compare their claims with
//! the executable root verifier's layout for each production key.

use std::collections::BTreeSet;
use std::fs;
use std::path::Path;

use p3_field::{PrimeCharacteristicRing, PrimeField32, TwoAdicField};
use seal_agg::evm::{Layout, RootKey};
use seal_core::F;

fn constant(source: &str, name: &str) -> usize {
    let prefix = format!("uint256 constant {name} = ");
    source
        .lines()
        .find_map(|line| line.strip_prefix(&prefix))
        .and_then(|v| v.strip_suffix(';'))
        .unwrap_or_else(|| panic!("missing {name}"))
        .parse()
        .unwrap()
}

struct Descriptors {
    constants: String,
    bytes: Vec<u8>,
}

impl Descriptors {
    fn read(dir: &Path, name: &str) -> Self {
        let constants = fs::read_to_string(dir.join(format!("{name}Constants.sol"))).unwrap();
        let data = fs::read_to_string(dir.join(format!("{name}Data.sol"))).unwrap();
        let mut bytes = Vec::new();
        for (i, part) in data.split("bytes memory d = hex\"").skip(1).enumerate() {
            let (hex, _) = part.split_once("\";").unwrap();
            let hex = hex.strip_prefix("00").expect("runtime STOP byte");
            assert_eq!(hex.len(), 2 * constant(&constants, &format!("DATA{i}_LEN")));
            bytes.extend(
                (0..hex.len())
                    .step_by(2)
                    .map(|j| u8::from_str_radix(&hex[j..j + 2], 16).unwrap()),
            );
        }
        assert_eq!(bytes.len(), constant(&constants, "DATA_LEN"));
        Self { constants, bytes }
    }

    fn records<const N: usize>(&self, name: &str) -> Vec<[usize; N]> {
        let offset = constant(&self.constants, name);
        let len = constant(&self.constants, &format!("{name}_LEN"));
        assert_eq!(len % (4 * N), 0);
        self.bytes[offset..offset + len]
            .chunks_exact(4 * N)
            .map(|record| {
                std::array::from_fn(|i| {
                    u32::from_be_bytes(record[4 * i..4 * i + 4].try_into().unwrap()) as usize
                })
            })
            .collect()
    }
}

#[test]
fn deployed_root_opening_descriptors_match_both_keys() {
    let contracts =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../seal-pool/packages/contracts");
    for (name, file) in [("RootTransact16P100", "root16.key")] {
        let key = RootKey::from_bytes(
            &fs::read(contracts.join("test/fixtures/seal/batch").join(file)).unwrap(),
        )
        .unwrap();
        let layout = Layout::new(&key);
        let data = Descriptors::read(
            &contracts.join("src/contracts/seal/verifiers/generated"),
            name,
        );
        let heights = data.records::<1>("D_HEIGHT");
        let mats = data.records::<3>("D_MAT");
        let claims = data.records::<6>("D_CLAIM");
        let groups = data.records::<2>("D_GROUP");
        for (name, len) in [
            ("NUM_HEIGHTS", heights.len()),
            ("NUM_MATS", mats.len()),
            ("NUM_CLAIMS", claims.len()),
            ("NUM_GROUPS", groups.len()),
        ] {
            assert_eq!(constant(&data.constants, name), len);
        }
        let expected: BTreeSet<_> = layout.rounds.iter().flatten().map(|m| [m.log_h]).collect();
        assert_eq!(heights, expected.into_iter().rev().collect::<Vec<_>>());
        let mut matrix = 0;
        let mut claim = 0;
        let mut lane_base = 0;
        let mut used = BTreeSet::new();
        for (r, round) in layout.rounds.iter().enumerate() {
            for (m, mat) in round.iter().enumerate() {
                let row = layout.rows[r][m].absolute(layout.per_query, 0);
                assert_eq!(mats[matrix], [row, mat.width, lane_base]);
                for (p, &next) in mat.points.iter().enumerate() {
                    let [value, width, h, row_ref, group, next_flag] = claims[claim];
                    assert_eq!(
                        [value, width, row_ref, next_flag],
                        [layout.claim[r][m][p], mat.width, matrix, p]
                    );
                    assert_eq!(p, usize::from(next));
                    assert_eq!(heights[h], [mat.log_h]);
                    let multiplier = if next {
                        F::two_adic_generator(key.tables[mat.table].log_n)
                    } else {
                        F::ONE
                    };
                    assert_eq!(groups[group], [multiplier.as_canonical_u32() as usize, h]);
                    used.insert(group);
                    claim += 1;
                }
                matrix += 1;
                lane_base += mat.width;
            }
        }
        assert_eq!(matrix, mats.len());
        assert_eq!(claim, claims.len());
        assert_eq!(used.len(), groups.len());
    }
}
