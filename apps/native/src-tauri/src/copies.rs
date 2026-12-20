//! Encrypted generations in SEAL's private application directory. New names
//! include the full account ID. The original eight-character names remain readable.
use std::fs;
use std::io::{ErrorKind, Write};
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, SystemTime};

const KEPT_COPIES: usize = 30;
const MAX_COPY_BYTES: usize = 16 << 20;
const PREFIX: &str = "seal-account-";
static MUTATION: Mutex<()> = Mutex::new(());

fn valid_id(id: &str) -> bool {
    id.len() == 40 && id.bytes().all(|c| c.is_ascii_hexdigit())
}

fn read_legacy_id(id: &str) -> bool {
    id.len() == 8 && id.bytes().all(|c| c.is_ascii_hexdigit())
}

fn copy_id(name: &str) -> Option<&str> {
    let (id, generation) = name
        .strip_prefix(PREFIX)?
        .strip_suffix(".json")?
        .split_once('-')?;
    (name.len() <= 200
        && (valid_id(id) || read_legacy_id(id))
        && generation
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
        && !generation.contains("..")
        && generation
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b)))
    .then_some(id)
}

fn message(error: std::io::Error) -> String {
    error.to_string()
}

pub fn read(dir: &Path, name: &str) -> Result<Option<String>, String> {
    copy_id(name).ok_or("Not an account copy name.")?;
    let path = dir.join(name);
    match path.symlink_metadata() {
        Ok(meta) if meta.is_file() && meta.len() <= MAX_COPY_BYTES as u64 => {
            fs::read_to_string(path).map(Some).map_err(message)
        }
        Ok(_) => Err("Not an account copy.".into()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(message(error)),
    }
}

/// Newest first.
pub fn list(dir: &Path) -> Result<Vec<String>, String> {
    Ok(dated(dir)?.into_iter().map(|(_, name)| name).collect())
}

/// Newest first. File names break ties on filesystems with coarse timestamps.
fn dated(dir: &Path) -> Result<Vec<(SystemTime, String)>, String> {
    let mut found = Vec::new();
    for entry in fs::read_dir(dir).map_err(message)? {
        let entry = entry.map_err(message)?;
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if copy_id(&name).is_none() || !entry.file_type().map_err(message)?.is_file() {
            continue;
        }
        match entry.metadata() {
            Ok(meta) => found.push((meta.modified().map_err(message)?, name)),
            Err(error) if error.kind() == ErrorKind::NotFound => continue,
            Err(error) => return Err(message(error)),
        }
    }
    found.sort_unstable_by(|a, b| b.cmp(a));
    Ok(found)
}

pub fn write(dir: &Path, name: &str, text: &str) -> Result<(), String> {
    let account = copy_id(name)
        .filter(|id| valid_id(id))
        .ok_or("Not an account copy name.")?;
    if text.is_empty() || text.len() > MAX_COPY_BYTES {
        return Err("The account copy has an invalid size.".into());
    }
    let _guard = MUTATION
        .lock()
        .map_err(|_| "Account storage unavailable.")?;
    let mut file = tempfile::Builder::new()
        .prefix(&format!(".{PREFIX}{account}-"))
        .suffix(".json.partial")
        .tempfile_in(dir)
        .map_err(message)?;
    file.write_all(text.as_bytes()).map_err(message)?;
    // File times order the copies, so they only increase: after a clock correction, a new copy is
    // dated just past the newest one instead of before it.
    if let Some((newest, _)) = dated(dir)?.first() {
        let after = *newest + Duration::from_millis(1);
        file.as_file()
            .set_modified(after.max(SystemTime::now()))
            .map_err(message)?;
    }
    file.as_file().sync_all().map_err(message)?;
    // Even if a second process wrote this name in the meantime, never overwrite it.
    if let Err(error) = file.persist_noclobber(dir.join(name)) {
        if error.error.kind() != ErrorKind::AlreadyExists {
            return Err(message(error.error));
        }
        if read(dir, name)?.as_deref() != Some(text) {
            return Err("The backup generation already contains different data.".into());
        }
    }
    // Always preserve the generation just acknowledged, even a retry of an older one.
    for old in list(dir)?
        .into_iter()
        .filter(|other| {
            other != name && copy_id(other).is_some_and(|id| id.eq_ignore_ascii_case(account))
        })
        .skip(KEPT_COPIES - 1)
    {
        remove_file(&dir.join(old))?;
    }
    Ok(())
}

fn remove_file(path: &Path) -> Result<(), String> {
    match fs::remove_file(path) {
        Err(error) if error.kind() != ErrorKind::NotFound => Err(message(error)),
        _ => Ok(()),
    }
}

pub fn forget(dir: &Path, account: Option<&str>, include_legacy: bool) -> Result<(), String> {
    if account.is_some_and(|id| !valid_id(id)) {
        return Err("Not an account.".into());
    }
    let _guard = MUTATION
        .lock()
        .map_err(|_| "Account storage unavailable.")?;
    for entry in fs::read_dir(dir).map_err(message)? {
        let entry = entry.map_err(message)?;
        if !entry.file_type().map_err(message)?.is_file() {
            continue;
        }
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        let candidate = name
            .strip_prefix('.')
            .and_then(|s| s.strip_suffix(".partial"))
            .unwrap_or(&name);
        let Some(id) = copy_id(candidate) else {
            continue;
        };
        if account.is_none_or(|target| {
            id.eq_ignore_ascii_case(target)
                || (include_legacy && read_legacy_id(id) && id.eq_ignore_ascii_case(&target[..8]))
        }) {
            remove_file(&entry.path())?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const FIRST: &str = "0123456789abcdef0123456789abcdef01234567";
    const SECOND: &str = "0123456789abcdef0123456789abcdef01234568";

    fn name(id: &str, version: usize) -> String {
        format!("{PREFIX}{id}-mac-2026-11-07T10-00-00.000Z-{version:064x}.json")
    }

    #[test]
    fn keeps_foreign_files_and_reads_the_original_writer() {
        let folder = tempfile::tempdir().unwrap();
        let dir = folder.path();
        let legacy = name(&FIRST[..8], 0);
        fs::write(dir.join(&legacy), "earlier").unwrap();
        fs::write(dir.join(format!(".{legacy}.partial")), "interrupted").unwrap();
        let unrelated = dir.join(format!("{PREFIX}{FIRST}-readme.txt"));
        fs::write(&unrelated, "mine").unwrap();
        assert_eq!(read(dir, &legacy).unwrap().as_deref(), Some("earlier"));
        assert!(write(dir, &legacy, "changed").is_err());
        write(dir, &name(FIRST, 1), "new").unwrap();
        write(dir, &name(SECOND, 1), "another").unwrap();
        assert!(forget(dir, Some(&FIRST[..8]), true).is_err());
        forget(dir, Some(FIRST), false).unwrap();
        assert!(read(dir, &legacy).unwrap().is_some());
        assert!(read(dir, &name(FIRST, 1)).unwrap().is_none());
        assert!(read(dir, &name(SECOND, 1)).unwrap().is_some());
        forget(dir, Some(SECOND), true).unwrap();
        assert!(list(dir).unwrap().is_empty());
        assert!(unrelated.is_file());
        assert_eq!(fs::read_dir(dir).unwrap().count(), 1);
    }

    #[test]
    fn keeps_thirty_per_account_and_rejects_conflicting_retries() {
        let folder = tempfile::tempdir().unwrap();
        let dir = folder.path();
        write(dir, &name(SECOND, 0), "other").unwrap();
        for n in 0..35 {
            write(dir, &name(FIRST, n), "data").unwrap();
        }
        let latest = name(FIRST, 34);
        write(dir, &latest, "data").unwrap();
        assert!(write(dir, &latest, "different").is_err());
        assert_eq!(read(dir, &latest).unwrap().as_deref(), Some("data"));
        assert_eq!(list(dir).unwrap().len(), 31);
        assert_eq!(
            read(dir, &name(SECOND, 0)).unwrap().as_deref(),
            Some("other")
        );
        forget(dir, None, true).unwrap();
        assert!(list(dir).unwrap().is_empty());
    }

    #[test]
    fn orders_copies_saved_after_a_clock_correction_as_newest() {
        let folder = tempfile::tempdir().unwrap();
        let dir = folder.path();
        // A full set from a clock one day ahead, one copy under an original short name.
        for n in 0..KEPT_COPIES {
            let id = if n == 0 { &FIRST[..8] } else { FIRST };
            let file = fs::File::create(dir.join(name(id, n))).unwrap();
            let ahead = Duration::from_secs(86_400 + (KEPT_COPIES - n) as u64);
            file.set_modified(SystemTime::now() + ahead).unwrap();
        }
        // Names that sort downwards: the order comes from the writes.
        let saved: Vec<_> = (100..110).rev().map(|n| name(FIRST, n)).collect();
        for copy in &saved {
            write(dir, copy, "data").unwrap();
        }
        let newest: Vec<_> = saved.into_iter().rev().collect();
        assert_eq!(list(dir).unwrap()[..10], newest);
    }

    #[test]
    fn accepts_only_regular_bounded_account_files() {
        let folder = tempfile::tempdir().unwrap();
        let dir = folder.path();
        for bad in [
            "other",
            "../escape.json",
            "seal-account-aabbccdd-x/dir.json",
            "seal-account-aaaaaaaa-..json",
            "seal-account-💧💧-x.json",
        ] {
            assert!(read(dir, bad).is_err());
            assert!(write(dir, bad, "data").is_err());
        }
        assert!(write(dir, &name(FIRST, 1), "").is_err());
        assert!(write(dir, &name(FIRST, 1), &"x".repeat(MAX_COPY_BYTES + 1)).is_err());
        #[cfg(unix)]
        {
            let target = dir.join("unrelated");
            fs::write(&target, "mine").unwrap();
            let link = name(FIRST, 2);
            std::os::unix::fs::symlink(&target, dir.join(&link)).unwrap();
            assert!(read(dir, &link).is_err());
            assert!(write(dir, &link, "data").is_err());
            assert!(list(dir).unwrap().is_empty());
            forget(dir, None, true).unwrap();
            assert_eq!(fs::read_to_string(&target).unwrap(), "mine");
        }
    }
}
