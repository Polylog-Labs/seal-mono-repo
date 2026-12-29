//! Each worker can keep its operator settings apart from its wallet and database credentials.
//! Both files stay private. The short file may name only its fixed sibling, never another wallet.
use super::{StartupFailure, assigns, env_text, executor_lock, replace_private, with_settings};
use crate::config::Config;
use anyhow::{Context, Result, ensure};
use std::{
    collections::BTreeMap,
    fs,
    io::Write,
    os::unix::fs::{MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
};
use zeroize::Zeroizing;

const PRIVATE: &str = "SEAL_PRIVATE_FILE";
const SETTINGS: &[&str] = &[
    "SEAL_BIND",
    "SEAL_DEPLOYMENT_RUN",
    "SEAL_RELAYER_ORIGIN",
    "SEAL_RPC_URL",
    "SEAL_SOLVER_PRIVATE_RPC_URL",
];
type Values = BTreeMap<String, String>;

fn read(path: &Path) -> Result<(u32, Zeroizing<String>)> {
    let info = fs::symlink_metadata(path).context(StartupFailure(
        "Cannot read the environment file. Restore the existing .env or set INTENT_ENV_FILE to its private path.",
    ))?;
    ensure!(
        info.is_file() && info.permissions().mode() & 0o077 == 0,
        StartupFailure("Environment file must be a regular private file (chmod 600).")
    );
    Ok((info.uid(), Zeroizing::new(fs::read_to_string(path)?)))
}

fn parse(text: &str) -> Result<Values> {
    dotenvy::from_read_iter(text.as_bytes())
        .collect::<Result<_, _>>()
        .context(StartupFailure(
            "Environment file has invalid syntax. Check its KEY=value entries.",
        ))
}

fn sibling(path: &Path) -> Result<PathBuf> {
    ensure!(
        matches!(
            path.file_name().and_then(|name| name.to_str()),
            Some("ethereum.env" | "base.env" | "sepolia.env")
        ),
        StartupFailure("SEAL_PRIVATE_FILE is only for ethereum.env, base.env and sepolia.env.")
    );
    Ok(path.with_extension("private.env"))
}

// A broken link is still an occupied name. Do not initialize or publish over one.
fn occupied(path: &Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.into()),
    }
}

/// A missing settings file must never turn into a new identity over a saved wallet.
pub(super) fn require_unsplit(path: &Path) -> Result<()> {
    if let Ok(wallet) = sibling(path) {
        ensure!(
            !occupied(&wallet)?,
            StartupFailure(
                "A private wallet file already exists. Restore its matching environment and configuration."
            )
        );
    }
    Ok(())
}

/// Recovery backups and the service itself get one self-contained environment.
fn combine(settings: &str, wallet: &str) -> Result<Zeroizing<String>> {
    let mut text = Zeroizing::new(with_settings(settings, &[], &[PRIVATE])?);
    text.push_str(wallet);
    Ok(text)
}

struct Environment {
    managed: PathBuf,
    text: Zeroizing<String>,
    values: Values,
}

impl Environment {
    fn open(path: &Path) -> Result<Self> {
        let (owner, text) = read(path)?;
        let mut values = parse(&text)?;
        let Some(name) = values.remove(PRIVATE) else {
            return Ok(Self {
                managed: path.to_owned(),
                text,
                values,
            });
        };
        let managed = sibling(path)?;
        ensure!(
            managed.file_name().and_then(|n| n.to_str()) == Some(&name)
                && values.keys().all(|key| SETTINGS.contains(&key.as_str())),
            StartupFailure(
                "Use the matching NAME.private.env and only network settings in NAME.env."
            )
        );
        let (wallet_owner, wallet) = read(&managed)?;
        let keys = parse(&wallet)?;
        ensure!(
            owner == wallet_owner
                && keys
                    .keys()
                    .all(|key| key != PRIVATE && !SETTINGS.contains(&key.as_str())),
            StartupFailure(
                "Check the private file's owner. Keep network settings only in NAME.env."
            )
        );
        values.extend(keys);
        let text = combine(&text, &wallet)?;
        ensure!(
            parse(&text)? == values,
            StartupFailure("Use literal values in the two environment files.")
        );
        Ok(Self {
            managed,
            text,
            values,
        })
    }
}

pub fn private_env(path: &Path) -> Result<Values> {
    Ok(Environment::open(path)?.values)
}

pub fn load_env(path: &Path) -> Result<()> {
    dotenvy::from_read_override(snapshot(path)?.as_bytes()).context(StartupFailure(
        "Cannot load environment variables. Check the private environment file syntax.",
    ))
}

pub(crate) fn snapshot(path: &Path) -> Result<Zeroizing<String>> {
    Ok(Environment::open(path)?.text)
}

/// Writers of generated keys, PostgreSQL settings and recovery state edit the managed file.
pub(crate) fn managed_path(path: &Path) -> Result<PathBuf> {
    Ok(Environment::open(path)?.managed)
}

pub(super) fn save_key(path: &Path, name: &str, key: &str) -> Result<()> {
    let managed = managed_path(path)?;
    let (_, mut text) = read(&managed)?;
    if !text.is_empty() && !text.ends_with('\n') {
        text.push('\n');
    }
    text.push_str(&format!("{name}={key}\n"));
    replace_private(&managed, text.as_bytes())
}

pub(crate) struct Simplification {
    _lock: fs::File,
    path: PathBuf,
    change: Option<Split>,
}

struct Split {
    original: Zeroizing<String>,
    short: Zeroizing<String>,
    private: Zeroizing<String>,
}

impl Simplification {
    pub(crate) fn prepare(path: &Path, config: &Config) -> Result<Self> {
        let lock = executor_lock(config)?;
        lock.try_lock().context(StartupFailure(
            "Stop the relayer before running simplify-env.",
        ))?;
        let env = Environment::open(path)?;
        let mut plan = Self {
            _lock: lock,
            path: path.to_owned(),
            change: None,
        };
        if env.managed != path {
            return Ok(plan);
        }
        let wallet = sibling(path)?;
        let mut settings = Values::new();
        // Keep comments (which can include old credentials) and unknown settings private.
        // Verify that separating the files won't change the effective configuration.
        let mut private = Zeroizing::new(String::new());
        for line in env.text.split_inclusive('\n') {
            if let Some(&key) = SETTINGS.iter().find(|key| assigns(line, key)) {
                ensure!(
                    !line.contains('$') && !settings.contains_key(key),
                    StartupFailure(
                        "Use one literal value per network setting before running simplify-env."
                    )
                );
                settings.insert(
                    key.into(),
                    env.values
                        .get(key)
                        .context("Missing network setting")?
                        .clone(),
                );
            } else {
                private.push_str(line);
            }
        }
        settings.insert(
            PRIVATE.into(),
            wallet.file_name().unwrap().to_string_lossy().into_owned(),
        );
        let short = Zeroizing::new(env_text(settings.clone()).context(StartupFailure(
            "Use single-line network settings without embedded single quotes.",
        ))?);
        ensure!(
            parse(&short)? == settings
                && parse(&private)?
                    .keys()
                    .all(|key| !SETTINGS.contains(&key.as_str()))
                && parse(&combine(&short, &private)?)? == env.values,
            StartupFailure("Could not separate these settings without changing their values.")
        );
        if occupied(&wallet)? {
            // A previous run may have finished the first atomic write before it stopped.
            let (owner, saved) = read(&wallet)?;
            ensure!(
                owner == fs::symlink_metadata(path)?.uid() && saved == private,
                StartupFailure("Different private file already exists. No keys were replaced.")
            );
        }
        plan.change = Some(Split {
            original: env.text,
            short,
            private,
        });
        Ok(plan)
    }

    pub(crate) fn save(self) -> Result<()> {
        let Some(Split {
            original,
            short,
            private,
        }) = self.change
        else {
            return Ok(());
        };
        let wallet = sibling(&self.path)?;
        let directory = self
            .path
            .parent()
            .context("Missing environment directory")?;
        if !occupied(&wallet)? {
            let mut file = tempfile::NamedTempFile::new_in(directory)?;
            ensure!(
                file.as_file().metadata()?.uid() == fs::symlink_metadata(&self.path)?.uid(),
                StartupFailure("Run simplify-env as the environment files' owner.")
            );
            file.write_all(private.as_bytes())?;
            file.as_file().sync_all()?;
            file.persist_noclobber(&wallet)?;
            fs::File::open(directory)?.sync_all()?;
        }
        let (owner, current) = read(&self.path)?;
        let (wallet_owner, saved) = read(&wallet)?;
        ensure!(
            owner == wallet_owner && current == original && saved == private,
            StartupFailure("Environment changed. Review the private files before retrying.")
        );
        replace_private(&self.path, short.as_bytes())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::journal::private_write;

    #[test]
    fn generated_signers_stay_in_the_private_file() -> Result<()> {
        let root = tempfile::tempdir()?;
        let short = root.path().join("sepolia.env");
        let private = sibling(&short)?;
        let settings = b"SEAL_PRIVATE_FILE=sepolia.private.env\nSEAL_BIND=127.0.0.1:8789\n";
        private_write(&short, settings)?;
        private_write(&private, b"# retained without a final newline")?;
        save_key(&short, "SEAL_SOLVER_PRIVATE_KEY", "first")?;
        save_key(&short, "SEAL_RESERVE_PRIVATE_KEY", "second")?;
        assert_eq!(fs::read(&short)?, settings);
        let keys = private_env(&private)?;
        assert_eq!(keys["SEAL_SOLVER_PRIVATE_KEY"], "first");
        assert_eq!(keys["SEAL_RESERVE_PRIVATE_KEY"], "second");
        assert_eq!(private_env(&short)?["SEAL_BIND"], "127.0.0.1:8789");
        Ok(())
    }
}
