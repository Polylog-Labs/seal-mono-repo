//! The same standalone Agent Skill is published by the docs site. No
//! download, credential, shell invocation or wallet access during install.
use std::{env, fs, io::ErrorKind, path::PathBuf};

use anyhow::Result;
use clap::Subcommand;
use serde_json::{Value, json};

use super::Problem;
use crate::util::write_new_private;

const NAME: &str = "seal-wallet";
const SKILL: &str = include_str!("../../../docs/public/skills/seal-wallet/SKILL.md");

#[derive(Subcommand)]
pub(super) enum Action {
    /// Print the complete bundled SKILL.md for inspection, offline
    Show,
    /// Install the bundled skill for the current user without overwriting existing files
    Install {
        /// Parent skills directory. Defaults to ~/.agents/skills for Codex
        #[arg(long, value_name = "PATH")]
        dir: Option<PathBuf>,
    },
}

fn destination(dir: Option<PathBuf>) -> Result<PathBuf> {
    let root = match dir {
        Some(path) if !path.as_os_str().is_empty() => path,
        Some(_) => {
            return Err(Problem::new(
                "invalid_directory",
                "Choose a skills directory with --dir PATH.",
            )
            .field("dir")
            .usage()
            .into());
        }
        None => env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .ok_or_else(|| {
                Problem::new(
                    "home_required",
                    "Choose the agent's skills directory with --dir PATH.",
                )
                .field("dir")
                .usage()
            })?
            .join(".agents/skills"),
    };
    Ok(root.join(NAME))
}

fn unavailable() -> Problem {
    Problem::new("skill_destination_unavailable","Could not write the skill. Check directory permissions or choose another skills directory with --dir PATH.").field("dir")
}

pub(super) fn run(action: &Action) -> Result<Value> {
    let Action::Install { dir } = action else {
        return Ok(json!({"action":"skill.show","name":NAME,"markdown":SKILL}));
    };
    let folder = destination(dir.clone())?;
    let file = folder.join("SKILL.md");
    fs::create_dir_all(folder.parent().expect("skill parent")).map_err(|_| unavailable())?;
    let stage = match fs::create_dir(&folder) {
        Ok(()) => {
            write_new_private(&file, SKILL.as_bytes()).map_err(|_| unavailable())?;
            "installed"
        }
        Err(err) if err.kind() == ErrorKind::AlreadyExists => {
            // An existing, locally edited skill belongs to the user. Never
            // overwrite it or follow a link to another installation.
            if !fs::symlink_metadata(&folder).is_ok_and(|m| m.is_dir())
                || !fs::symlink_metadata(&file)
                    .is_ok_and(|m| m.is_file() && m.len() == SKILL.len() as u64)
                || !fs::read(&file).is_ok_and(|bytes| bytes == SKILL.as_bytes())
            {
                return Err(Problem::new("skill_conflict","The seal-wallet folder already exists with different contents. Inspect it and compare with `seal skill show`. Nothing was replaced.").field("dir").into());
            }
            "already_installed"
        }
        Err(_) => return Err(unavailable().into()),
    };
    Ok(json!({"action":"skill.install","name":NAME,"file":file,"stage":stage,"walletAccess":false}))
}
