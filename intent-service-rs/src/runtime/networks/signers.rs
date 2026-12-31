//! Only scoped production signers cross the launcher boundary. No key is a
//! command argument, inherited environment variable or temporary worker file.
use super::StartupFailure;
use alloy::{primitives::Address, signers::local::Secp256k1Signer};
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

/// A single worker receives only its own signers. Public addresses are enough
/// to decide which configuration to use before loading any environment.
pub(super) struct Keys {
    text: Zeroizing<String>,
    addresses: BTreeMap<String, Address>,
}

impl Keys {
    pub fn read(chain: u64) -> Result<Self> {
        let text = input()?;
        ensure!(text.is_empty() || matches!(chain, 1 | 8453), INVALID);
        let mut addresses = BTreeMap::new();
        for entry in dotenvy::from_read_iter(text.as_bytes()) {
            let (role, value) = entry.context(INVALID)?;
            ensure!(ROLES.contains(&role.as_str()), INVALID);
            let signer = value.parse::<Secp256k1Signer>().context(INVALID)?;
            ensure!(addresses.insert(role, signer.address()).is_none(), INVALID);
        }
        Ok(Self { text, addresses })
    }

    pub fn pair(&self) -> Option<(Address, Address)> {
        Some((
            *self.addresses.get(ROLES[0])?,
            *self.addresses.get(ROLES[1])?,
        ))
    }

    pub fn reserve(&self) -> Option<Address> {
        self.addresses.get(ROLES[2]).copied()
    }

    pub fn conflicts(&self, saved: &BTreeMap<String, String>) -> Result<bool> {
        for role in &ROLES[..2] {
            if let (Some(new), Some(old)) = (self.addresses.get(*role), saved.get(*role))
                && old.parse::<Secp256k1Signer>().context(INVALID)?.address() != *new
            {
                return Ok(true);
            }
        }
        Ok(false)
    }

    pub fn apply(&self, saved: &mut BTreeMap<String, String>) -> Result<()> {
        for (role, address) in ROLES.iter().zip([
            "SEAL_EXECUTOR_ADDRESS",
            "SEAL_SOLVER_ADDRESS",
            "SEAL_RESERVE_ADDRESS",
        ]) {
            if let Some(expected) = saved.get(address) {
                let actual = self.addresses.get(*role).copied().or_else(|| {
                    saved
                        .get(*role)?
                        .parse::<Secp256k1Signer>()
                        .ok()
                        .map(|s| s.address())
                });
                ensure!(
                    actual == Some(expected.parse::<Address>().context(INVALID)?),
                    StartupFailure(
                        "The worker needs its original signing keys. Check the operator .env and use a separate directory for a new identity."
                    )
                );
            }
        }
        for entry in dotenvy::from_read_iter(self.text.as_bytes()) {
            let (role, value) = entry.context(INVALID)?;
            if let Some(old) = saved.get(&role) {
                ensure!(
                    old.parse::<Secp256k1Signer>().context(INVALID)?.address()
                        == self.addresses[&role],
                    StartupFailure(
                        "Repository and worker signer keys disagree. Preserve the existing identity and check the network files."
                    )
                );
            }
            saved.insert(role, value);
        }
        dotenvy::from_read_override(self.text.as_bytes()).context(INVALID)?;
        Ok(())
    }
}
