//! Production requests on either chain hold shared leases from admission through execution.
//! Sepolia probes the same file without retaining a lock. A crash releases all of a worker's
//! leases. The empty file stays beside the networks' environments, where no temporary-file
//! cleaner removes it, and is created again if it is missing. A file that cannot be used delays
//! nothing: priority is a courtesy between networks, and no request may fail for it.
use std::{
    fs::{File, OpenOptions, TryLockError},
    io,
    os::unix::fs::OpenOptionsExt,
    path::PathBuf,
    sync::OnceLock,
};

pub(crate) struct Priority {
    path: PathBuf,
    production: bool,
}

static PRIORITY: OnceLock<Priority> = OnceLock::new();

/// The lock file's name in the directory of the three environments.
pub(super) const FILE: &str = ".priority";

pub(super) fn join(path: PathBuf, chain: u64) -> anyhow::Result<()> {
    anyhow::ensure!(matches!(chain, 1 | 8453 | 11155111), "Unknown worker chain");
    let priority = Priority {
        path,
        production: chain != 11155111,
    };
    priority.file()?;
    PRIORITY
        .set(priority)
        .map_err(|_| anyhow::anyhow!("Worker priority already set"))
}

impl Priority {
    fn file(&self) -> io::Result<File> {
        OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .open(&self.path)
    }

    // Keep a separate descriptor per request. Dropping one must never unlock another.
    fn enter(&self) -> Option<File> {
        if !self.production {
            return None;
        }
        let lease = self.file().and_then(|file| {
            file.lock_shared()?;
            Ok(file)
        });
        if let Err(error) = &lease {
            super::direct::log(
                "production priority unavailable",
                serde_json::json!({"error": error.to_string()}),
            );
        }
        lease.ok()
    }

    /// Only a lease another worker holds delays Sepolia.
    fn waiting(&self) -> bool {
        !self.production
            && self
                .file()
                .is_ok_and(|probe| matches!(probe.try_lock(), Err(TryLockError::WouldBlock)))
    }
}

/// Held by a queued command even if its HTTP client disconnects. Single-network operation is
/// unchanged. A broken coordinator must not interrupt the recovery of a signed transaction.
pub(crate) fn enter() -> Option<File> {
    PRIORITY.get().and_then(Priority::enter)
}

pub(crate) fn waiting() -> bool {
    PRIORITY.get().is_some_and(Priority::waiting)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn either_chain_delays_testnet_until_the_last_request_finishes() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join(FILE);
        let worker = |production| Priority {
            path: path.clone(),
            production,
        };
        let (ethereum, base, sepolia) = (worker(true), worker(true), worker(false));
        assert!(!sepolia.waiting());
        assert!(sepolia.enter().is_none());
        let first = ethereum.enter();
        assert!(first.is_some() && sepolia.waiting());
        let second = ethereum.enter();
        let other = base.enter();
        assert!(!ethereum.waiting() && !base.waiting());
        drop(first);
        drop(other);
        assert!(sepolia.waiting());
        drop(second);
        assert!(!sepolia.waiting());
        let base_only = base.enter();
        assert!(sepolia.waiting());
        drop(base_only);
        assert!(!sepolia.waiting());
        // A file removed while the workers run is created again by the next request.
        std::fs::remove_file(&path).unwrap();
        assert!(!sepolia.waiting());
        std::fs::remove_file(&path).unwrap();
        let again = ethereum.enter();
        assert!(again.is_some() && sepolia.waiting());
        drop(again);
        // Without its directory there is no priority, and no worker stops.
        drop(directory);
        assert!(ethereum.enter().is_none());
        assert!(!sepolia.waiting());
    }
}
