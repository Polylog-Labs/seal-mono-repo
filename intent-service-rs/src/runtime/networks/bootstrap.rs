//! Prepare a first run in isolation. Nothing selects the new wallet until the
//! supervisor has checked all three workers. Existing wallets stay intact.
use super::{NETWORKS, StartupFailure, signers::Keys};
use crate::{
    config::Config,
    runtime::{reset, standalone, submitter},
};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    env, fs,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};
use tempfile::TempDir;

const PRESERVE: StartupFailure = StartupFailure(
    "Repository and worker signer keys disagree. Keep the existing keys and journal. Use a separate INTENT_NETWORKS_DIR for a new operator.",
);
const PAIR: StartupFailure = StartupFailure(
    "Set distinct SEAL_MAINNET_EXECUTOR_PRIVATE_KEY and SEAL_MAINNET_SOLVER_PRIVATE_KEY in the private .env, or supply both roles per chain.",
);

/// PublicNode's anonymous Ethereum endpoint requires a token for the pool's
/// historical logs. Use the reviewed catalog's archive fallback for a fresh
/// worker only. Never redirect a custom RPC, a rehearsal or a saved setting.
fn ethereum_archive(catalog: &Value, previous: &Settings) -> Option<&'static str> {
    const ARCHIVE: &str = "https://mainnet.gateway.tenderly.co";
    (!previous.contains_key("SEAL_RPC_URL")
        && catalog["local"] != true
        && catalog["rpcUrl"] == "https://ethereum-rpc.publicnode.com"
        && catalog["rpcFallbacks"]
            .as_array()?
            .iter()
            .any(|url| url == ARCHIVE))
    .then_some(ARCHIVE)
}

pub(super) struct Profile {
    pub source: PathBuf,
    pub destination: PathBuf,
    staging: Option<TempDir>,
    check: bool,
}

impl Profile {
    fn existing(path: &Path) -> Self {
        Self {
            source: path.into(),
            destination: path.into(),
            staging: None,
            check: false,
        }
    }

    pub fn preview(&self) -> bool {
        self.check && self.staging.is_some()
    }

    pub fn publish(&mut self) -> Result<()> {
        ensure!(!self.check, "Preflight cannot start a worker");
        if let Some(staging) = self.staging.take() {
            let parent = self
                .destination
                .parent()
                .context("Missing networks directory")?;
            // Publish without overwriting a concurrent startup. Keep the state
            // directory first so an interruption can never orphan a saved env.
            let _ = staging.keep();
            fs::hard_link(&self.source, &self.destination).context(StartupFailure(
                "Could not install the new worker environment. Check for another launcher and retry.",
            ))?;
            fs::File::open(parent)?.sync_all()?;
            fs::remove_file(&self.source)?;
            eprintln!("Saved new worker in {}", self.destination.display());
        }
        Ok(())
    }
}

pub(super) fn present(path: &Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            ensure!(
                !meta.is_symlink(),
                StartupFailure("Unexpected link in the networks directory.")
            );
            Ok(true)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.into()),
    }
}

type Settings = BTreeMap<String, String>;

/// A generated, unused identity can be left in place as a fallback for
/// manual recovery. Never abandon a started worker or a partially lost one.
fn unused(saved: &Settings, chain: u64) -> Result<Value> {
    let path = Path::new(saved.get("SEAL_JOURNAL_PATH").context(PRESERVE)?);
    let state = path.parent().context(PRESERVE)?;
    ensure!(
        state.is_dir()
            && !present(path)?
            && !reset::pending(path)
            && !present(&state.join("fee-account"))?
            && !present(&state.join("postgres/data/postmaster.pid"))?
            && !present(&state.join("postgres/data/postmaster.opts"))?,
        PRESERVE
    );
    let file = saved.get("SEAL_RELAYER_CONFIG").context(PRESERVE)?;
    let policy: Value = serde_json::from_slice(&fs::read(file)?)?;
    let config = Config::parse(Config::resolve(policy.clone())?)?;
    ensure!(
        config.chain_id == chain && saved.contains_key("SEAL_EXECUTOR_PRIVATE_KEY"),
        PRESERVE
    );
    standalone::check_identity(saved, &config).context(PRESERVE)?;
    Ok(policy)
}

pub(super) async fn profile(
    path: &Path,
    chain: u64,
    keys: &Keys,
    command: &str,
    runtime: &Path,
) -> Result<Profile> {
    let index = NETWORKS
        .iter()
        .position(|&(_, id)| id == chain)
        .context(PAIR)?;
    let name = NETWORKS[index].0;
    let base = path.parent().context(PAIR)?;
    let check = command == "check-worker";
    let operators = base.join("operators");
    let alternate = operators.join(format!("{name}.env"));
    let prefix = format!(".wallet-{name}-");
    let mut previous = Settings::new();
    let mut policy = None;
    let destination = if present(path)? {
        if chain == 11155111 {
            return Ok(Profile::existing(path));
        }
        if present(&operators)? {
            if present(&alternate)? {
                return Ok(Profile::existing(&alternate));
            }
            // Losing the pointer to a previously selected wallet must never
            // reopen the old identity or create a fresh journal for the same key.
            ensure!(
                !present(&alternate.with_extension("private.env"))?,
                PRESERVE
            );
            for item in fs::read_dir(&operators)? {
                ensure!(
                    !item?
                        .file_name()
                        .as_encoded_bytes()
                        .starts_with(prefix.as_bytes()),
                    StartupFailure(
                        "Restore the missing operators environment from backup before restarting."
                    )
                );
            }
        }
        if keys.pair().is_none() {
            return Ok(Profile::existing(path));
        }
        previous = standalone::private_env(path)?;
        if !keys.conflicts(&previous)? {
            return Ok(Profile::existing(path));
        }
        policy = Some(unused(&previous, chain)?);
        eprintln!(
            "Using the supplied {name} signers with a new wallet. Keeping the unused worker and its database."
        );
        alternate
    } else {
        ensure!(!present(&path.with_extension("private.env"))?, PRESERVE);
        path.to_owned()
    };
    ensure!(command != "simplify-worker", PRESERVE);
    let pair = keys.pair();
    ensure!(chain == 11155111 || pair.is_some_and(|(a, b)| a != b), PAIR);

    let parent = destination.parent().context(PAIR)?;
    if !check && !present(parent)? {
        use std::os::unix::fs::DirBuilderExt;
        fs::DirBuilder::new()
            .mode(0o700)
            .recursive(true)
            .create(parent)?;
    }
    let staging = tempfile::Builder::new()
        .prefix(&prefix)
        .permissions(fs::Permissions::from_mode(0o700))
        .tempdir_in(if check { runtime } else { parent })?;
    let source = staging.path().join(format!("{name}.env"));
    let run = match previous.get("SEAL_DEPLOYMENT_RUN") {
        Some(dir) => PathBuf::from(dir),
        None => env::current_dir()?.join("config").join(name),
    };
    let mut init = Command::new(env::current_exe()?);
    init.current_dir(staging.path())
        .env_clear()
        .env("SEAL_DEPLOYMENT_RUN", &run)
        .env("SEAL_BIND", format!("127.0.0.1:{}", 8787 + index))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .arg("--env")
        .arg(&source)
        .arg("init");
    if let Some((executor, _)) = pair {
        init.arg("--executor-address").arg(executor.to_string());
    }
    ensure!(
        init.status()?.success(),
        StartupFailure(
            "Could not initialize the new worker. Check the deployment files and permissions."
        )
    );
    let generated = standalone::private_env(&source)?;
    let file = Path::new(&generated["SEAL_RELAYER_CONFIG"]);
    let mut config: Value = serde_json::from_slice(&fs::read(file)?)?;
    if let Some(mut old) = policy {
        // Copy policy only. The new journal, credentials and database are independent.
        old["executor"] = config["executor"].take();
        old["submissionKey"] = config["submissionKey"].take();
        config = old;
    } else if chain != 11155111 {
        config["mode"] = json!("profitable");
    }
    standalone::replace_private(file, &serde_json::to_vec_pretty(&config)?)?;

    let mut settings = Vec::new();
    for field in [
        "SEAL_BIND",
        "SEAL_RELAYER_ORIGIN",
        "SEAL_RPC_URL",
        "SEAL_SOLVER_PRIVATE_RPC_URL",
    ] {
        if let Some(value) = previous.get(field) {
            settings.push((field, value.clone()));
        }
    }
    if chain == 1
        && config["solver"].is_null()
        && !previous.contains_key("SEAL_SOLVER_PRIVATE_RPC_URL")
    {
        let catalog: Value = serde_json::from_slice(&fs::read(run.join("mainnet-config.json"))?)?;
        if let Some(archive) = ethereum_archive(&catalog, &previous) {
            settings.push(("SEAL_RPC_URL", archive.into()));
        }
        let url = if catalog["local"] == true {
            generated["SEAL_RPC_URL"].clone()
        } else {
            submitter::PRIVATE_RPC.into()
        };
        settings.push(("SEAL_SOLVER_PRIVATE_RPC_URL", url));
    }
    if let Some((_, solver)) = pair {
        settings.push(("SEAL_SOLVER_ADDRESS", solver.to_string()));
    }
    let mut remove = Vec::new();
    if previous.is_empty() {
        // The catalog's hosted relayer belongs to its operator, not this installation.
        remove.push("SEAL_RELAYER_ORIGIN");
    }
    if let Some(reserve) = keys.reserve() {
        settings.push(("SEAL_RESERVE_ADDRESS", reserve.to_string()));
        remove.push("SEAL_RESERVE_PRIVATE_KEY");
    }
    let text = standalone::with_settings(&fs::read_to_string(&source)?, &settings, &remove)?;
    standalone::replace_private(&source, text.as_bytes())?;
    if check {
        eprintln!("First run will create a private PostgreSQL database for {name}.");
    } else {
        standalone::provision_postgres(&source).await?;
    }
    Ok(Profile {
        source,
        destination,
        staging: Some(staging),
        check,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_new_ethereum_worker_can_select_the_catalog_archive() {
        let fresh = Settings::new();
        let mut catalog = json!({
            "rpcUrl": "https://ethereum-rpc.publicnode.com",
            "rpcFallbacks": ["https://mainnet.gateway.tenderly.co"]
        });
        assert_eq!(
            ethereum_archive(&catalog, &fresh),
            Some("https://mainnet.gateway.tenderly.co")
        );
        let saved = Settings::from([("SEAL_RPC_URL".into(), "https://my-node.example".into())]);
        assert!(ethereum_archive(&catalog, &saved).is_none());
        catalog["local"] = json!(true);
        assert!(ethereum_archive(&catalog, &fresh).is_none());
        catalog["local"] = json!(false);
        catalog["rpcFallbacks"] = json!(["https://other.example"]);
        assert!(ethereum_archive(&catalog, &fresh).is_none());
        catalog["rpcFallbacks"] = json!(["https://mainnet.gateway.tenderly.co"]);
        catalog["rpcUrl"] = json!("https://my-node.example");
        assert!(ethereum_archive(&catalog, &fresh).is_none());
    }
}
