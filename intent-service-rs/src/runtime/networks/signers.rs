//! Only scoped production signers cross the launcher boundary. No key is a
//! command argument, inherited environment variable or temporary worker file.
use super::StartupFailure;
use alloy::signers::local::Secp256k1Signer;
use anyhow::{Context, Result, ensure};
use std::{collections::BTreeMap, fmt::Write, io::Read};
use zeroize::Zeroizing;

const ROLES: [&str; 3] = [
    "SEAL_EXECUTOR_PRIVATE_KEY",
    "SEAL_SOLVER_PRIVATE_KEY",
    "SEAL_RESERVE_PRIVATE_KEY",
];
const INVALID: StartupFailure = StartupFailure(
    "Use one literal private key per role in the repository .env. Choose MAINNET or individual ETHEREUM and BASE entries for that role.",
);

fn input() -> Result<Zeroizing<String>> {
    let mut text = Zeroizing::new(String::new());
    std::io::stdin().take(8193).read_to_string(&mut text)?;
    ensure!(text.len() <= 8192 && !text.contains('$'), INVALID);
    Ok(text)
}

/// Resolve the shared and chain-specific names once, including for restarts.
/// The launcher has already removed unrelated settings such as deployer keys.
pub(super) fn repository() -> Result<BTreeMap<u64, Zeroizing<String>>> {
    let text = input()?;
    let mut keys = BTreeMap::<u64, Zeroizing<String>>::new();
    let mut seen = std::collections::BTreeSet::new();
    for entry in dotenvy::from_read_iter(text.as_bytes()) {
        let (name, value) = entry.context(INVALID)?;
        let value = Zeroizing::new(value);
        let (scope, suffix) = name
            .strip_prefix("SEAL_")
            .and_then(|s| s.split_once('_'))
            .context(INVALID)?;
        let chains: &[u64] = match scope {
            "MAINNET" => &[1, 8453],
            "ETHEREUM" => &[1],
            "BASE" => &[8453],
            _ => anyhow::bail!(INVALID),
        };
        let role = format!("SEAL_{suffix}");
        ensure!(ROLES.contains(&role.as_str()), INVALID);
        let signer = value.parse::<Secp256k1Signer>().context(INVALID)?;
        for &chain in chains {
            ensure!(seen.insert((chain, role.clone())), INVALID);
            writeln!(
                keys.entry(chain).or_default(),
                "{role}=0x{}",
                hex::encode(signer.to_bytes())
            )?;
        }
    }
    ensure!(!keys.is_empty(), INVALID);
    Ok(keys)
}

/// Load only this worker's signers. Allow an exact match while moving a key
/// from its old location, but never silently override a saved signing identity.
pub(super) fn apply(chain: u64, saved: &mut BTreeMap<String, String>) -> Result<()> {
    let text = input()?;
    if text.is_empty() {
        return Ok(());
    }
    ensure!(matches!(chain, 1 | 8453), INVALID);
    for entry in dotenvy::from_read_iter(text.as_bytes()) {
        let (role, value) = entry.context(INVALID)?;
        ensure!(ROLES.contains(&role.as_str()), INVALID);
        let signer = value.parse::<Secp256k1Signer>().context(INVALID)?;
        if let Some(old) = saved.get(&role) {
            ensure!(
                old.parse::<Secp256k1Signer>().context(INVALID)?.address() == signer.address(),
                StartupFailure(
                    "Repository and worker signer keys disagree. Preserve the existing identity and check the network files."
                )
            );
        }
        saved.insert(role, value);
    }
    dotenvy::from_read_override(text.as_bytes()).context(INVALID)?;
    Ok(())
}
