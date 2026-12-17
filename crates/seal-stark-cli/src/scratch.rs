//! File-backed memory for the batch prover (docs/hash-based/SPEC.md §B.5).
//!
//! Aggregation holds many large, mostly cold arrays at once: committed low-degree extensions,
//! Merkle digest layers, traces. With a scratch directory enabled, the process allocator
//! ([`Allocator`]) places every allocation of at least [`MIN_BYTES`] in its own unnamed file in
//! that directory, mapped shared and read-write. The kernel can then write cold pages back to
//! the file and reclaim them under memory pressure, also inside a cgroup without swap, and
//! read them back on access. Smaller allocations go to mimalloc.
//!
//! The bytes a program sees are the same either way, so keys, proofs and calldata do not
//! depend on the setting (test `batch_bytes_do_not_depend_on_scratch`). Each mapping's file is
//! unlinked before it is used: it is gone when the mapping is freed or the process exits, and
//! nothing outside this process can open it.
//!
//! [`Scratch::open`] makes the directory: one per process under a base directory owned by the
//! user with mode 0700, so that no other user can create, read or replace files in it.

use std::alloc::{GlobalAlloc, Layout};
use std::ffi::CString;
use std::fs;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::ptr;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};

use anyhow::{Context, Result, bail, ensure};

use crate::args::Args;

unsafe extern "C" {
    fn mi_version() -> libc::c_int;
    fn mi_option_set(option: libc::c_int, value: libc::c_long);
}

/// Return freed pages to the system at once (mimalloc's `purge_delay` = 0), so that the
/// footprint follows the live data between layers. Call before the first allocation that
/// matters; mimalloc 3 numbers the option 15.
pub fn configure_heap() {
    // SAFETY: plain calls into the linked mimalloc.
    unsafe {
        if mi_version() / 10_000 == 3 {
            mi_option_set(15, 0);
        }
    }
}

/// `--scratch DIR|off` of the batch commands: where the prover's large arrays go
/// (default [`Scratch::default_base`]).
pub fn for_batch(a: &Args) -> Result<Option<Scratch>> {
    let scratch = match a.get("--scratch") {
        Some("off") => return Ok(None),
        Some(dir) => Scratch::open(&PathBuf::from(dir), NEED_BYTES)?,
        // The default is a convenience, not a requirement: a batch fits in memory too (lazy
        // root, vendor/PATCHES.md "Prover memory"), so a disk too full or in memory for scratch
        // leaves the large arrays on the heap instead of refusing the batch.
        None => match Scratch::open(&Scratch::default_base(), NEED_BYTES) {
            Ok(scratch) => scratch,
            Err(error) => {
                eprintln!("scratch: off ({error:#}); large arrays stay in memory");
                return Ok(None);
            }
        },
    };
    eprintln!("scratch: {}", scratch.dir.display());
    Ok(Some(scratch))
}

/// Free space a batch needs in the scratch directory: the most the files held at once in a
/// 16-slot `aggregate` with the lazy root (3.8 GiB, docs/hash-based/SPEC.md §B.5), with a
/// margin. The root proof dominates and has one shape for every slot count.
pub const NEED_BYTES: u64 = 6_000_000_000;

/// One line on stderr: what the scratch files held.
pub fn report() {
    let (written, _, peak) = bytes();
    if written > 0 {
        eprintln!(
            "scratch: {:.2} GB written, {:.2} GB mapped at most",
            written as f64 / 1e9,
            peak as f64 / 1e9
        );
    }
}

/// Allocations at least this large are file backed while scratch is enabled.
pub const MIN_BYTES: usize = 16 << 20;
/// Most file-backed allocations live at once; beyond it, allocations stay on the heap.
const SLOTS: usize = 4096;
/// The longest scratch directory path the allocator accepts (with room for the file name).
const PATH_MAX: usize = 1024;
const TEMPLATE: &[u8] = b"/m.XXXXXX\0";

/// The process allocator: mimalloc, or a file mapping for large allocations while enabled.
pub struct Allocator;

static ENABLED: AtomicBool = AtomicBool::new(false);
/// The scratch directory as a NUL-free byte string of length `DIR_LEN`, written once before
/// `ENABLED` is set and never changed afterwards.
static mut DIR: [u8; PATH_MAX] = [0; PATH_MAX];
static DIR_LEN: AtomicUsize = AtomicUsize::new(0);
/// Start addresses of live file mappings (0: free slot). Lengths come from each `Layout`.
static MAPS: [AtomicUsize; SLOTS] = [const { AtomicUsize::new(0) }; SLOTS];
static WRITTEN: AtomicU64 = AtomicU64::new(0);
static LIVE: AtomicU64 = AtomicU64::new(0);
static PEAK: AtomicU64 = AtomicU64::new(0);

/// Bytes mapped in total, mapped now, and the most mapped at once.
pub fn bytes() -> (u64, u64, u64) {
    (
        WRITTEN.load(Ordering::Relaxed),
        LIVE.load(Ordering::Relaxed),
        PEAK.load(Ordering::Relaxed),
    )
}

/// A new unlinked file of `len` bytes in the scratch directory, mapped shared; null on failure.
unsafe fn map(len: usize) -> *mut u8 {
    let n = DIR_LEN.load(Ordering::Acquire);
    let mut path = [0u8; PATH_MAX + 16];
    // SAFETY: DIR is written only before ENABLED is set (Acquire above pairs with Release).
    unsafe {
        let dir = &*ptr::addr_of!(DIR);
        path[..n].copy_from_slice(&dir[..n]);
    }
    path[n..n + TEMPLATE.len()].copy_from_slice(TEMPLATE);
    // SAFETY: `path` is a NUL-terminated template; the calls below only use what they return.
    unsafe {
        let fd = libc::mkstemp(path.as_mut_ptr().cast());
        if fd < 0 {
            return ptr::null_mut();
        }
        libc::unlink(path.as_ptr().cast());
        let p = if libc::ftruncate(fd, len as libc::off_t) == 0 {
            libc::mmap(
                ptr::null_mut(),
                len,
                libc::PROT_READ | libc::PROT_WRITE,
                libc::MAP_SHARED,
                fd,
                0,
            )
        } else {
            libc::MAP_FAILED
        };
        libc::close(fd);
        if p == libc::MAP_FAILED {
            ptr::null_mut()
        } else {
            p.cast()
        }
    }
}

/// Record a mapping; false if every slot is taken.
fn track(p: usize) -> bool {
    MAPS.iter().any(|slot| {
        slot.compare_exchange(0, p, Ordering::AcqRel, Ordering::Relaxed)
            .is_ok()
    })
}

/// Forget a mapping; false if `p` is not one.
fn untrack(p: usize) -> bool {
    MAPS.iter().any(|slot| {
        slot.compare_exchange(p, 0, Ordering::AcqRel, Ordering::Relaxed)
            .is_ok()
    })
}

/// The size from which allocations are file backed: [`MIN_BYTES`], or more with
/// `SEAL_SCRATCH_MIN_BYTES` (measurements). Fixed before scratch is enabled; mappings are told
/// apart from heap blocks by the tracking table, so `dealloc` only needs `MIN_BYTES`.
static THRESHOLD: AtomicUsize = AtomicUsize::new(MIN_BYTES);

fn wanted(layout: &Layout) -> bool {
    layout.size() >= THRESHOLD.load(Ordering::Relaxed)
        && layout.align() <= 4096
        && ENABLED.load(Ordering::Acquire)
}

impl Allocator {
    /// A file-backed allocation, or null to fall back to the heap.
    unsafe fn file_alloc(&self, layout: &Layout) -> *mut u8 {
        // SAFETY: only reads the published directory.
        let p = unsafe { map(layout.size()) };
        if p.is_null() {
            return p;
        }
        if !track(p as usize) {
            // SAFETY: `p` is a mapping of `layout.size()` bytes made above.
            unsafe { libc::munmap(p.cast(), layout.size()) };
            return ptr::null_mut();
        }
        let len = layout.size() as u64;
        WRITTEN.fetch_add(len, Ordering::Relaxed);
        let live = LIVE.fetch_add(len, Ordering::Relaxed) + len;
        PEAK.fetch_max(live, Ordering::Relaxed);
        p
    }
}

// SAFETY: every pointer is either mimalloc's or a tracked mapping of exactly `layout.size()`
// bytes; `dealloc` and `realloc` tell them apart by the tracking table, not by the setting.
unsafe impl GlobalAlloc for Allocator {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        if wanted(&layout) {
            // SAFETY: forwarded contract.
            let p = unsafe { self.file_alloc(&layout) };
            if !p.is_null() {
                return p;
            }
        }
        // SAFETY: forwarded contract.
        unsafe { mimalloc::MiMalloc.alloc(layout) }
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        if wanted(&layout) {
            // A fresh file reads as zeros.
            // SAFETY: forwarded contract.
            let p = unsafe { self.file_alloc(&layout) };
            if !p.is_null() {
                return p;
            }
        }
        // SAFETY: forwarded contract.
        unsafe { mimalloc::MiMalloc.alloc_zeroed(layout) }
    }

    unsafe fn dealloc(&self, p: *mut u8, layout: Layout) {
        if layout.size() >= MIN_BYTES && untrack(p as usize) {
            // SAFETY: a tracked mapping of exactly this size.
            unsafe { libc::munmap(p.cast(), layout.size()) };
            LIVE.fetch_sub(layout.size() as u64, Ordering::Relaxed);
        } else {
            // SAFETY: forwarded contract.
            unsafe { mimalloc::MiMalloc.dealloc(p, layout) }
        }
    }

    unsafe fn realloc(&self, p: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        let ours = layout.size() >= MIN_BYTES
            && MAPS.iter().any(|s| s.load(Ordering::Acquire) == p as usize);
        // SAFETY: `layout.align()` is valid and `new_size` is nonzero by the trait contract.
        let new = unsafe { Layout::from_size_align_unchecked(new_size, layout.align()) };
        if !ours && !wanted(&new) {
            // SAFETY: forwarded contract.
            return unsafe { mimalloc::MiMalloc.realloc(p, layout, new_size) };
        }
        // SAFETY: allocate, copy the common prefix, free the old block.
        unsafe {
            let q = self.alloc(new);
            if !q.is_null() {
                ptr::copy_nonoverlapping(p, q, layout.size().min(new_size));
                self.dealloc(p, layout);
            }
            q
        }
    }
}

/// The scratch directory of this process, removed when dropped.
pub struct Scratch {
    dir: PathBuf,
}

impl Scratch {
    /// The base directory scratch goes under when none is given: disk-backed temporary
    /// storage (`/var/tmp` on Linux, where `/tmp` is often in memory).
    pub fn default_base() -> PathBuf {
        if cfg!(target_os = "linux") {
            PathBuf::from("/var/tmp")
        } else {
            std::env::temp_dir()
        }
    }

    /// Make `base/seal-stark-<uid>` (mode 0700, owned by this user, cleared of anything a
    /// previous process left) and this process's directory in it, check that `need` bytes are
    /// free there, and route large allocations to it. Call once, before any large allocation.
    pub fn open(base: &Path, need: u64) -> Result<Self> {
        // SAFETY: getuid has no preconditions.
        let uid = unsafe { libc::getuid() };
        let owned = base.join(format!("seal-stark-{uid}"));
        match fs::DirBuilder::new().mode(0o700).create(&owned) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(e).with_context(|| format!("create {}", owned.display())),
        }
        let meta = fs::symlink_metadata(&owned)?;
        ensure!(
            meta.is_dir() && meta.uid() == uid && meta.permissions().mode() & 0o777 == 0o700,
            "scratch directory {} must be a directory owned by this user with mode 0700",
            owned.display()
        );
        // Earlier processes' directories hold only files that a crash left between creation
        // and unlinking; a live process's directory is in use, so only dead ones are removed.
        for entry in fs::read_dir(&owned)? {
            let entry = entry?;
            let name = entry.file_name();
            let pid = name
                .to_str()
                .and_then(|n| n.strip_prefix("run-"))
                .and_then(|p| p.parse::<i32>().ok());
            // SAFETY: kill with signal 0 only checks for the process.
            let alive = pid.is_some_and(|p| unsafe { libc::kill(p, 0) } == 0);
            if !alive {
                let path = entry.path();
                let _ = if entry.file_type()?.is_dir() {
                    fs::remove_dir_all(&path)
                } else {
                    fs::remove_file(&path)
                };
            }
        }
        let dir = owned.join(format!("run-{}", std::process::id()));
        fs::DirBuilder::new()
            .mode(0o700)
            .create(&dir)
            .with_context(|| format!("create {}", dir.display()))?;
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700))?;
        let free = free_bytes(&dir)?;
        if free < need {
            let _ = fs::remove_dir(&dir);
            bail!(
                "scratch directory {} has {:.1} GB free; aggregation needs about {:.1} GB \
                 (choose another with --scratch DIR)",
                base.display(),
                free as f64 / 1e9,
                need as f64 / 1e9
            );
        }
        if in_memory(&dir) {
            let _ = fs::remove_dir(&dir);
            bail!(
                "scratch directory {} is in memory (tmpfs); choose a disk directory with --scratch DIR",
                base.display()
            );
        }
        let bytes = dir.as_os_str().as_bytes();
        ensure!(
            bytes.len() + TEMPLATE.len() <= PATH_MAX && !bytes.contains(&0),
            "scratch path too long"
        );
        ensure!(
            !ENABLED.load(Ordering::Acquire),
            "scratch memory is already enabled"
        );
        // SAFETY: the directory is written once, before ENABLED is published.
        unsafe {
            let d = &mut *ptr::addr_of_mut!(DIR);
            d[..bytes.len()].copy_from_slice(bytes);
        }
        DIR_LEN.store(bytes.len(), Ordering::Release);
        if let Some(n) = std::env::var("SEAL_SCRATCH_MIN_BYTES")
            .ok()
            .and_then(|v| v.parse::<usize>().ok())
        {
            THRESHOLD.store(n.max(MIN_BYTES), Ordering::Relaxed);
        }
        ENABLED.store(true, Ordering::Release);
        Ok(Self { dir })
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        // Mappings outlive the directory entry; their files are already unlinked.
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn free_bytes(dir: &Path) -> Result<u64> {
    let c = CString::new(dir.as_os_str().as_bytes())?;
    // SAFETY: `s` is written by statvfs before it is read.
    unsafe {
        let mut s: libc::statvfs = std::mem::zeroed();
        ensure!(
            libc::statvfs(c.as_ptr(), &mut s) == 0,
            "statvfs {}",
            dir.display()
        );
        // statvfs counter widths differ across macOS and Linux. Multiply before narrowing.
        let bytes = u128::from(s.f_bavail) * u128::from(s.f_frsize);
        u64::try_from(bytes).context("scratch filesystem size exceeds u64 bytes")
    }
}

#[cfg(target_os = "linux")]
fn in_memory(dir: &Path) -> bool {
    let tmpfs_magic = 0x0102_1994;
    let Ok(c) = CString::new(dir.as_os_str().as_bytes()) else {
        return false;
    };
    // SAFETY: `s` is written by statfs before it is read.
    unsafe {
        let mut s: libc::statfs = std::mem::zeroed();
        libc::statfs(c.as_ptr(), &mut s) == 0 && s.f_type == tmpfs_magic
    }
}

#[cfg(not(target_os = "linux"))]
fn in_memory(_: &Path) -> bool {
    false
}
