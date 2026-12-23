//! A separate directory and file format, with no dependency on live account
//! files. Lock a stable sibling because write_private replaces the state inode.
use std::{
    fs::{self, File},
    io,
    path::PathBuf,
    time::Duration,
};

use anyhow::Result;
use serde_json::json;

use super::{Problem, State, valid_name};
use crate::util::{write_private, writer_lock};

pub(super) struct Store {
    path: PathBuf,
    _lock: File,
}

fn file_error() -> Problem {
    Problem::new(
        "sandbox_io",
        "Cannot access local sandbox state. Check SEAL_HOME and directory permissions.",
    )
}

fn invalid_state() -> Problem {
    Problem::new(
        "invalid_sandbox",
        "Cannot read this sandbox version or its saved balances. Use a different profile to start fresh.",
    )
}

impl Store {
    pub fn open(name: &str, create: bool, timeout: Duration) -> Result<Self> {
        if !valid_name(name, 64) {
            return Err(Problem::new(
                "invalid_profile",
                "Use 1–64 ASCII letters, digits, underscores or hyphens for the profile name.",
            )
            .field("profile")
            .usage()
            .into());
        }
        let home = std::env::var_os("SEAL_HOME")
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".seal")))
            .filter(|path| path.is_absolute())
            .ok_or_else(|| {
                Problem::new(
                    "home_required",
                    "Set SEAL_HOME to an absolute directory for local sandbox profiles.",
                )
            })?;
        let dir = home.join("sandboxes");
        let path = dir.join(format!("{name}.json"));
        if create {
            let mut dirs = fs::DirBuilder::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                dirs.mode(0o700);
            }
            dirs.recursive(true)
                .create(&dir)
                .map_err(|_| file_error())?;
        } else if !path.try_exists().map_err(|_| file_error())? {
            return Err(Problem::new(
                "profile_not_found",
                format!("Unknown sandbox. Start it with `seal sandbox init {name}`."),
            )
            .field("profile")
            .next(json!({"action":"sandbox.init","name":name}))
            .into());
        }
        let lock = writer_lock(&path.with_extension("lock"), timeout).map_err(|e| {
            if e.kind() == io::ErrorKind::WouldBlock {
                let mut problem = Problem::new(
                    "wallet_busy",
                    "Another process is using this sandbox. Retry the same request.",
                );
                problem.retryable = true;
                problem
            } else {
                file_error()
            }
        })?;
        match path.symlink_metadata() {
            Ok(_) if create => return Err(Problem::new("profile_exists",
                format!("This profile already exists. Use `seal --profile {name} balance` or choose another name."))
                .field("profile").next(json!({"action":"balance","profile":name})).into()),
            Ok(metadata) if !metadata.is_file() => return Err(file_error().into()),
            Ok(_) => {},
            Err(e) if create && e.kind() == io::ErrorKind::NotFound => {},
            Err(_) => return Err(file_error().into()),
        }
        Ok(Self { path, _lock: lock })
    }

    pub fn read(&self, name: &str) -> Result<State> {
        let bytes = fs::read(&self.path).map_err(|_| file_error())?;
        let state: State = serde_json::from_slice(&bytes).map_err(|_| invalid_state())?;
        if !state.valid(name) {
            return Err(invalid_state().into());
        }
        Ok(state)
    }

    pub fn save(&self, state: &State) -> Result<()> {
        let bytes = serde_json::to_vec(state)?;
        write_private(&self.path, &bytes).map_err(|_| file_error().into())
    }
}
