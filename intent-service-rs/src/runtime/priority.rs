//! Production requests on either chain hold shared leases from admission through execution.
//! Sepolia probes the same file without retaining a lock. A crash releases all of a worker's
//! leases. The file exists only inside one supervisor's private runtime directory.
use std::{
    fs::{File, OpenOptions},
    io,
    path::PathBuf,
    sync::OnceLock,
};

pub(crate) struct Priority {
    path: PathBuf,
    production: bool,
}

static PRIORITY: OnceLock<Priority> = OnceLock::new();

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
        OpenOptions::new().read(true).write(true).open(&self.path)
    }

    // Keep a separate descriptor per request. Dropping one must never unlock another.
    fn enter(&self) -> io::Result<Option<File>> {
        if !self.production {
            return Ok(None);
        }
        let lease = self.file()?;
        lease.lock_shared()?;
        Ok(Some(lease))
    }

    fn waiting(&self) -> bool {
        !self.production && !self.file().is_ok_and(|probe| probe.try_lock().is_ok())
    }
}

/// Held by a queued command even if its HTTP client disconnects. Single-network operation is
/// unchanged. A broken coordinator must not interrupt the recovery of a signed transaction.
pub(crate) fn enter() -> io::Result<Option<File>> {
    PRIORITY.get().map_or(Ok(None), Priority::enter)
}

pub(crate) fn waiting() -> bool {
    PRIORITY.get().is_some_and(Priority::waiting)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn either_chain_delays_testnet_until_the_last_request_finishes() {
        let file = tempfile::NamedTempFile::new().unwrap();
        let worker = |production| Priority {
            path: file.path().to_path_buf(),
            production,
        };
        let (ethereum, base, sepolia) = (worker(true), worker(true), worker(false));
        assert!(!sepolia.waiting());
        assert!(sepolia.enter().unwrap().is_none());
        let first = ethereum.enter().unwrap();
        assert!(sepolia.waiting());
        let second = ethereum.enter().unwrap();
        let other = base.enter().unwrap();
        assert!(!ethereum.waiting() && !base.waiting());
        drop(first);
        drop(other);
        assert!(sepolia.waiting());
        drop(second);
        assert!(!sepolia.waiting());
        let base_only = base.enter().unwrap();
        assert!(sepolia.waiting());
        drop(base_only);
        assert!(!sepolia.waiting());
        drop(file);
        assert!(sepolia.waiting());
        assert!(ethereum.enter().is_err());
    }
}
