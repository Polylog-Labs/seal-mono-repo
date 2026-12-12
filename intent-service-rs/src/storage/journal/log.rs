//! One self-contained file. A checkpoint holds all recoverable state. Later
//! frames contain only edits. Two authenticated copies of the committed end
//! are on separate pages. An append syncs its data before either copy can
//! refer to it, and syncs each copy before the caller may broadcast.
//!
//! A read never repairs the file. After an interrupted append the next write
//! replaces it with a checkpoint before reusing any space.

use super::{Data, crypto, delta::Delta, private_write};
use anyhow::{Context, Result, ensure};
use openssl::symm::{Cipher, decrypt_aead, encrypt_aead};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::ErrorKind,
    os::unix::fs::{FileExt, MetadataExt},
    path::Path,
};
use zeroize::Zeroizing;

const MAGIC: &[u8; 8] = b"SEALJNL2";
const PREFIX: usize = MAGIC.len() + 32; // fresh generation ID on every checkpoint
const NONCE: usize = 12;
const TAG: usize = 16;
const OVERHEAD: usize = NONCE + TAG;
const HEAD_SIZE: usize = 8 + TAG + OVERHEAD;
const FIRST: usize = 4096;
const SECOND: usize = FIRST * 2;
const START: usize = FIRST * 3;
const MAX_FRAME: usize = 256 * 1024 * 1024;
const MAX_FILE: usize = START + 4 + MAX_FRAME;
const MAX_EDITS: usize = 512;

type Prefix = [u8; PREFIX];
type Tag = [u8; TAG];

#[derive(Clone, Copy, PartialEq, Eq)]
struct Head {
    end: usize,
    tag: Tag,
}

const EMPTY: Head = Head {
    end: START,
    tag: [0; TAG],
};

// Compare the exact header we authenticated, including both commit markers.
// In v1 the first 28 bytes already contain the IV and tag of the whole file.
// A concurrent checkpoint always gets a fresh random generation ID.
pub(super) struct Log {
    revision: [u8; 32],
    cursor: Option<Cursor>,
}

impl Log {
    pub(super) fn require_checkpoint(&mut self) {
        self.cursor = None;
    }
}

fn revision(header: &[u8], size: usize) -> [u8; 32] {
    Sha256::new()
        .chain_update((size as u64).to_le_bytes())
        .chain_update(&header[..size.min(START)])
        .finalize()
        .into()
}

// The path may have been replaced by a checkpoint while we waited for its
// previous inode's lock. Never read or write on a detached descriptor.
fn current(file: &File, path: &Path) -> Result<fs::Metadata> {
    let meta = file.metadata()?;
    let named = fs::metadata(path)?;
    ensure!(
        meta.dev() == named.dev() && meta.ino() == named.ino(),
        "Journal replaced while acquiring lock"
    );
    Ok(meta)
}

#[derive(Clone, Copy)]
struct Cursor {
    prefix: Prefix,
    head: Head,
    edits: usize,
    compact_at: usize,
}

fn seal(key: &[u8; 32], aad: &[u8], plaintext: &[u8]) -> Result<Vec<u8>> {
    let random = crypto::random_key();
    let nonce = &random[..NONCE];
    let mut tag = [0; TAG];
    let ciphertext = encrypt_aead(
        Cipher::aes_256_gcm(),
        key,
        Some(nonce),
        aad,
        plaintext,
        &mut tag,
    )?;
    Ok([nonce, &tag, &ciphertext].concat())
}

fn unseal(key: &[u8; 32], aad: &[u8], bytes: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
    ensure!(
        (OVERHEAD..=MAX_FRAME).contains(&bytes.len()),
        "Invalid journal frame size"
    );
    Ok(Zeroizing::new(decrypt_aead(
        Cipher::aes_256_gcm(),
        key,
        Some(&bytes[..NONCE]),
        aad,
        &bytes[OVERHEAD..],
        &bytes[NONCE..OVERHEAD],
    )?))
}

fn cursor_aad(prefix: &Prefix, identity: &str) -> Vec<u8> {
    [prefix.as_slice(), b"head", identity.as_bytes()].concat()
}

// The byte offset and previous frame's authentication tag bind the order.
// The initial full snapshot is always the first frame in its generation.
fn frame_aad(prefix: &Prefix, identity: &str, parent: Head) -> Vec<u8> {
    [
        prefix.as_slice(),
        b"edit",
        &(parent.end as u64).to_le_bytes(),
        &parent.tag,
        identity.as_bytes(),
    ]
    .concat()
}

impl Head {
    fn encode(self, key: &[u8; 32], aad: &[u8]) -> Result<Vec<u8>> {
        let bytes = [&(self.end as u64).to_le_bytes()[..], &self.tag].concat();
        seal(key, aad, &bytes)
    }

    fn decode(key: &[u8; 32], aad: &[u8], bytes: &[u8]) -> Result<Self> {
        let plaintext = unseal(key, aad, bytes)?;
        let end = usize::try_from(u64::from_le_bytes(plaintext[..8].try_into()?))?;
        Ok(Self {
            end,
            tag: plaintext[8..].try_into()?,
        })
    }

    fn read(key: &[u8; 32], identity: &str, prefix: &Prefix, bytes: &[u8]) -> Result<(Self, bool)> {
        ensure!(bytes.len() >= START, "Missing journal header");
        let aad = cursor_aad(prefix, identity);
        let decode = |at| Self::decode(key, &aad, &bytes[at..at + HEAD_SIZE]);
        match (decode(FIRST), decode(SECOND)) {
            (Ok(a), Ok(b)) if a == b => Ok((a, true)),
            // The first copy is always replaced and synced before the second.
            (Ok(a), Ok(b)) if a.end > b.end => Ok((a, false)),
            (Ok(h), Err(_)) | (Err(_), Ok(h)) => Ok((h, false)),
            _ => anyhow::bail!("Invalid journal commit markers"),
        }
    }
}

fn frame(
    key: &[u8; 32],
    prefix: &Prefix,
    identity: &str,
    parent: Head,
    plaintext: &[u8],
) -> Result<(Vec<u8>, Head)> {
    ensure!(
        plaintext.len() <= MAX_FRAME - OVERHEAD,
        "Journal frame too large"
    );
    let sealed = seal(key, &frame_aad(prefix, identity, parent), plaintext)?;
    let head = Head {
        end: parent.end + 4 + sealed.len(),
        tag: sealed[NONCE..OVERHEAD].try_into()?,
    };
    Ok((
        [&(sealed.len() as u32).to_le_bytes()[..], &sealed].concat(),
        head,
    ))
}

fn read_frame(bytes: &[u8], offset: usize) -> Result<&[u8]> {
    let len = bytes
        .get(offset..offset + 4)
        .context("Missing journal frame length")?;
    let size = u32::from_le_bytes(len.try_into()?) as usize;
    ensure!(
        (OVERHEAD..=MAX_FRAME).contains(&size),
        "Invalid journal frame size"
    );
    bytes
        .get(offset + 4..offset + 4 + size)
        .context("Incomplete journal frame")
}

fn decode_frame(
    bytes: &[u8],
    key: &[u8; 32],
    prefix: &Prefix,
    identity: &str,
    parent: Head,
) -> Result<(Zeroizing<Vec<u8>>, Head)> {
    let sealed = read_frame(bytes, parent.end)?;
    let clear = unseal(key, &frame_aad(prefix, identity, parent), sealed)?;
    let head = Head {
        end: parent.end + 4 + sealed.len(),
        tag: sealed[NONCE..OVERHEAD].try_into()?,
    };
    Ok((clear, head))
}

// The original format is a single authenticated snapshot. Recovery must
// remain read-only until the first successful commit on the new version.
fn read_legacy_journal(bytes: &[u8], key: &[u8; 32], identity: &str) -> Result<Data> {
    let clear = unseal(key, identity.as_bytes(), bytes)?;
    Ok(serde_json::from_slice(&clear)?)
}

fn compact_at(base: usize) -> usize {
    // Avoid retaining many removed records in an idle journal. With a large
    // checkpoint, amortize compaction over at least one checkpoint of edits.
    (base * 2).clamp(4 * 1024 * 1024, MAX_FILE)
}

pub(super) fn open(path: &Path, key: &[u8; 32], identity: &str) -> Result<Option<(Data, Log)>> {
    let file = match File::open(path) {
        Ok(f) => f,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    file.lock_shared()?;
    let size = usize::try_from(current(&file, path)?.len())?;
    ensure!(
        (OVERHEAD..=MAX_FILE).contains(&size),
        "Invalid journal size"
    );
    let mut bytes = vec![0; size];
    file.read_exact_at(&mut bytes, 0)?;
    drop(file);
    let mut state = Log {
        revision: revision(&bytes, size),
        cursor: None,
    };
    if !bytes.starts_with(MAGIC) {
        return Ok(Some((read_legacy_journal(&bytes, key, identity)?, state)));
    }
    let prefix: Prefix = bytes
        .get(..PREFIX)
        .context("Missing journal generation")?
        .try_into()?;
    let (committed, matched) = Head::read(key, identity, &prefix, &bytes)?;
    ensure!(
        (START + 4 + OVERHEAD..=size).contains(&committed.end),
        "Invalid committed journal length"
    );
    let bytes = &bytes[..committed.end];
    let (first, mut current) = decode_frame(bytes, key, &prefix, identity, EMPTY)?;
    let mut data: Data = serde_json::from_slice(&first)?;
    drop(first);
    let base = current.end;
    let mut edits = 0;
    while current.end < committed.end {
        ensure!(edits < MAX_EDITS, "Too many incremental journal frames");
        let (edit, head) = decode_frame(bytes, key, &prefix, identity, current)?;
        serde_json::from_slice::<Delta>(&edit)?.apply(&mut data);
        current = head;
        edits += 1;
    }
    ensure!(
        current == committed,
        "Journal does not match its commit marker"
    );
    // A partially written tail has no authority to advance a nonce. The two
    // markers must agree before appending again, otherwise take a checkpoint.
    state.cursor = (matched && committed.end == size).then_some(Cursor {
        prefix,
        head: committed,
        edits,
        compact_at: compact_at(base),
    });
    Ok(Some((data, state)))
}

fn checkpoint(path: &Path, key: &[u8; 32], data: &Data, replace: bool) -> Result<Log> {
    let dir = path.parent().context("Invalid journal path")?;
    let mut prefix = [0; PREFIX];
    prefix[..MAGIC.len()].copy_from_slice(MAGIC);
    prefix[MAGIC.len()..].copy_from_slice(&crypto::random_key());
    let clear = Zeroizing::new(serde_json::to_vec(data)?);
    let (body, head) = frame(key, &prefix, &data.identity, EMPTY, &clear)?;
    let marker = head.encode(key, &cursor_aad(&prefix, &data.identity))?;
    let mut bytes = vec![0; START];
    bytes[..PREFIX].copy_from_slice(&prefix);
    for offset in [FIRST, SECOND] {
        bytes[offset..offset + HEAD_SIZE].copy_from_slice(&marker);
    }
    bytes.extend_from_slice(&body);
    let tmp = dir.join(format!(
        ".journal-{}.tmp",
        hex::encode(crypto::random_key())
    ));
    private_write(&tmp, &bytes)?;
    // A new journal has no inode to lock. Publish without clobbering a file
    // that another process may have created since our initial open.
    let published = if replace {
        fs::rename(&tmp, path)
    } else {
        fs::hard_link(&tmp, path)
    };
    if !replace || published.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    published?;
    File::open(dir)?.sync_all()?;
    Ok(Log {
        revision: revision(&bytes, head.end),
        cursor: Some(Cursor {
            prefix,
            head,
            edits: 0,
            compact_at: compact_at(head.end),
        }),
    })
}

pub(super) fn commit(
    path: &Path,
    key: &[u8; 32],
    state: Option<&Log>,
    old: &Data,
    new: &Data,
) -> Result<Log> {
    let Some(state) = state else {
        return checkpoint(path, key, new, false);
    };
    let file = OpenOptions::new().read(true).write(true).open(path)?;
    file.lock()?;
    let meta = current(&file, path)?;
    let size = usize::try_from(meta.len())?;
    let mut header = [0; START];
    file.read_exact_at(&mut header[..size.min(START)], 0)?;
    ensure!(
        revision(&header, size) == state.revision,
        "Journal changed since opening"
    );

    if old.identity != new.identity {
        // Link the verified original while holding the same lock as all
        // appenders. A deployment switch always replaces the journal inode.
        let archive = path.with_extension(format!(
            "deployment-{}-{}.bak",
            old.identity.replace(':', "-"),
            hex::encode(crypto::random_key())
        ));
        fs::hard_link(path, archive)?;
        File::open(path.parent().context("Invalid journal path")?)?.sync_all()?;
        return checkpoint(path, key, new, true);
    }
    let Some(state) = &state.cursor else {
        return checkpoint(path, key, new, true);
    };
    if meta.nlink() != 1 || state.edits >= MAX_EDITS {
        return checkpoint(path, key, new, true);
    }

    let changes = Delta::between(old, new);
    let plaintext = Zeroizing::new(serde_json::to_vec(&changes)?);
    if state.head.end + 4 + OVERHEAD + plaintext.len() > state.compact_at {
        return checkpoint(path, key, new, true);
    }
    let (body, head) = frame(key, &state.prefix, &new.identity, state.head, &plaintext)?;
    let marker = head.encode(key, &cursor_aad(&state.prefix, &new.identity))?;
    file.write_all_at(&body, state.head.end as u64)?;
    file.sync_all()?;
    for offset in [FIRST, SECOND] {
        file.write_all_at(&marker, offset as u64)?;
        file.sync_data()?;
        header[offset..offset + HEAD_SIZE].copy_from_slice(&marker);
    }
    Ok(Log {
        revision: revision(&header, head.end),
        cursor: Some(Cursor {
            head,
            edits: state.edits + 1,
            ..*state
        }),
    })
}

#[cfg(test)]
mod tests;
