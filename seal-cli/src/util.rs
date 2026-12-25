//! Small helpers: OS randomness, private files and the clock.

use std::{
    fs,
    io::{self, Write as _},
    path::Path,
    time::{Duration, Instant},
};

use anyhow::{Context, Result};
use rand::{Rng as _, rngs::StdRng};

/// A generator seeded from the operating system, for the prover's dummy inputs and blindings
/// (docs/hash-based/SPEC.md §1.2, "Never derived").
pub fn rng() -> StdRng {
    rand::make_rng()
}

/// `N` bytes from the operating system.
pub fn random_bytes<const N: usize>() -> [u8; N] {
    let mut out = [0u8; N];
    rng().fill_bytes(&mut out);
    out
}

#[cfg(unix)]
fn private_create_options(options: &mut fs::OpenOptions) {
    use std::os::unix::fs::OpenOptionsExt;
    options.mode(0o600);
}

#[cfg(not(unix))]
fn private_create_options(_: &mut fs::OpenOptions) {}

/// Lock a stable sibling of the data file. An atomic save replaces the
/// data file's inode, so locking that file itself would lose exclusion.
pub fn writer_lock(path: &Path, timeout: Duration) -> io::Result<fs::File> {
    let mut options = fs::OpenOptions::new();
    options.create(true).truncate(false).write(true);
    private_create_options(&mut options);
    let lock = options.open(path)?;
    let start = Instant::now();
    while let Err(error) = fs2::FileExt::try_lock_exclusive(&lock) {
        if error.raw_os_error() != fs2::lock_contended_error().raw_os_error() {
            return Err(error);
        }
        let remaining = timeout.saturating_sub(start.elapsed());
        if remaining.is_zero() {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        std::thread::sleep(remaining.min(Duration::from_millis(20)));
    }
    Ok(lock)
}

/// Writes `bytes` to `path` readable by the owner only, through a temporary file renamed over it,
/// so a crash never leaves half a file.
pub fn write_private(path: &Path, bytes: &[u8]) -> Result<()> {
    let directory = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let name = path
        .file_name()
        .context("a file path")?
        .to_string_lossy()
        .into_owned();
    let temporary = directory.join(format!(".{name}.{}.tmp", hex::encode(random_bytes::<6>())));
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    private_create_options(&mut options);
    let mut file = options
        .open(&temporary)
        .with_context(|| format!("cannot write {}", temporary.display()))?;
    file.write_all(bytes)?;
    file.sync_all()?;
    drop(file);
    fs::rename(&temporary, path).with_context(|| format!("cannot write {}", path.display()))?;
    // On the relayer host the wallet must survive a restart after a leg leaves the process.
    // The file sync above covers the bytes. Sync the replacement directory entry too.
    #[cfg(target_os = "linux")]
    fs::File::open(directory)
        .and_then(|dir| dir.sync_all())
        .with_context(|| format!("cannot sync {}", directory.display()))?;
    Ok(())
}

/// Writes a new file readable by the owner only; an existing file is never replaced.
pub fn write_new_private(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    private_create_options(&mut options);
    let mut file = options
        .open(path)
        .with_context(|| format!("{} exists or cannot be created", path.display()))?;
    file.write_all(bytes)?;
    file.sync_all()?;
    // A payment file is written before the transaction that pays it is sent: its directory entry
    // must survive a restart too.
    #[cfg(target_os = "linux")]
    fs::File::open(
        path.parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(Path::new(".")),
    )
    .and_then(|dir| dir.sync_all())
    .with_context(|| format!("cannot sync the directory of {}", path.display()))?;
    Ok(())
}
