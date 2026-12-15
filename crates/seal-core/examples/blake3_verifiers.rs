use seal_core::{
    config::P100T,
    evm::verifier_sol::{Target, generate},
};
use std::{env, fs, path::PathBuf};
fn main() {
    let out = PathBuf::from(env::args().nth(1).expect("output directory"));
    fs::create_dir_all(out.join("generated")).unwrap();
    fs::write(
        out.join("generated/Blake3Zeros.sol"),
        seal_core::evm::blake3_sol::zeros(),
    )
    .unwrap();
    if let Some(fixture) = env::args().nth(2) {
        fs::write(
            PathBuf::from(&fixture).with_file_name("domains.json"),
            seal_core::domains::vectors_json(),
        )
        .unwrap();
        fs::write(fixture, seal_core::evm::blake3_sol::vectors()).unwrap();
    }
    for target in [Target::Transact, Target::Consolidate] {
        let verifier = generate(target, &P100T);
        println!("{} {} data bytes", target.stem(), verifier.data.len());
        for (name, src) in verifier.files {
            assert!(!src.contains("{{"));
            fs::write(out.join(name), src).unwrap();
        }
    }
}
