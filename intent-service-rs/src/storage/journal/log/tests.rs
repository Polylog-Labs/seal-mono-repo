use super::*;
use crate::storage::journal::{Journal, Record, RfqBundle};
use serde_json::json;
use tempfile::tempdir;

const KEY: [u8; 32] = [27; 32];
const ID: &str = "test:pool:operator";

fn load(path: &Path) -> Journal {
    Journal::load(path.to_owned(), KEY, ID.to_owned()).unwrap()
}

fn pending(payload: &str) -> Record {
    serde_json::from_value(json!({
        "digest": "test", "state": "broadcast", "deadline": 123,
        "nullifiers": ["one", "two"], "remote": false,
        "signed": {"raw": payload, "nonce": 14}
    }))
    .unwrap()
}

#[test]
fn advancing_one_budget_keeps_unchanged_ciphertext_and_replays_all_fields() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("journal.bin");
    let mut journal = load(&path);
    let mut base = journal.data.clone();
    let large = "large saved signed payload".repeat(8_192);
    base.next_nonce = 15;
    base.records.insert("open".into(), pending(&large));
    base.budgets.insert("old".into(), "17".into());
    base.fee_notes.insert("commitment".into(), "payload".into());
    base.batch = Some(json!({"raw":large, "nonce":6}));
    base.rfq_bundle = Some(RfqBundle {
        raw: large.clone(),
        attempted_block: None,
    });
    journal.commit(base).unwrap();
    let first = fs::read(&path).unwrap();
    let inode = fs::metadata(&path).unwrap().ino();
    let mut next = journal.data.clone();
    next.next_nonce = 16;
    next.budgets.insert("old".into(), "40".into());
    next.budgets.insert("new".into(), "20".into());
    journal.commit(next).unwrap();
    let second = fs::read(&path).unwrap();
    assert_eq!(fs::metadata(&path).unwrap().ino(), inode);
    assert!(second.len() > first.len() && second.len() - first.len() < 512);
    assert_eq!(&second[START..first.len()], &first[START..]);
    assert!(!second.windows(8).any(|w| w == b"payload\""));
    let mut reopened = load(&path);
    assert!(reopened.data == journal.data);
    let mut next = reopened.data.clone();
    next.records.get_mut("open").unwrap().signed = None;
    next.records.insert("other".into(), pending("another"));
    next.budgets.remove("old");
    next.batch = None;
    next.rfq_bundle = None;
    next.nonce_repair = Some(json!({"nonce":3,"raw":"repair"}));
    next.fee_notes.clear();
    reopened.commit(next).unwrap();
    assert!(load(&path).data == reopened.data);
    let mut next = reopened.data.clone();
    next.records.remove("open");
    next.nonce_repair = None;
    reopened.commit(next).unwrap();
    assert!(load(&path).data == reopened.data);
}

#[test]
fn interruption_before_and_during_each_marker_preserves_a_complete_state() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("journal.bin");
    let mut journal = load(&path);
    let old = fs::read(&path).unwrap();
    let mut next = journal.data.clone();
    next.next_nonce = 15;
    next.records.insert("signed".into(), pending("transaction"));
    next.budgets.insert("day".into(), "44".into());
    journal.commit(next).unwrap();
    let new = fs::read(&path).unwrap();

    let recover = |bytes: &[u8], committed: bool| {
        fs::write(&path, bytes).unwrap();
        let mut restored = load(&path);
        assert_eq!(fs::read(&path).unwrap(), bytes, "opening is read-only");
        if committed {
            assert!(restored.data == journal.data);
        } else {
            assert_eq!(restored.data.next_nonce, 0);
            assert!(restored.data.records.is_empty() && restored.data.budgets.is_empty());
        }
        let mut updated = restored.data.clone();
        updated.fee_notes.insert("fresh".into(), "payload".into());
        restored.commit(updated).unwrap();
        assert!(load(&path).data == restored.data);
    };

    let mut staged = old.clone();
    staged.extend_from_slice(&new[old.len()..]);
    for end in [old.len(), old.len() + 1, staged.len() - 1, staged.len()] {
        recover(&staged[..end], false);
    }
    // Partial writes to the first and second copies. No append has been
    // acknowledged until both copies are durable.
    staged[FIRST..FIRST + 10].copy_from_slice(&new[FIRST..FIRST + 10]);
    recover(&staged, false);
    staged[FIRST..FIRST + HEAD_SIZE].copy_from_slice(&new[FIRST..FIRST + HEAD_SIZE]);
    recover(&staged, true);
    staged[SECOND..SECOND + 30].copy_from_slice(&new[SECOND..SECOND + 30]);
    recover(&staged, true);
    recover(&new, true);
    for offset in [FIRST, SECOND] {
        let mut torn = new.clone();
        torn[offset + 5] ^= 1;
        recover(&torn, true);
    }
}

#[test]
fn a_committed_frame_must_be_complete_and_authenticate_at_its_original_position() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("journal.bin");
    let mut journal = load(&path);
    let checkpoint = fs::read(&path).unwrap();
    let mut next = journal.data.clone();
    next.next_nonce = 1;
    journal.commit(next).unwrap();
    let one = fs::read(&path).unwrap();
    let mut next = journal.data.clone();
    next.next_nonce = 2;
    journal.commit(next).unwrap();
    let two = fs::read(&path).unwrap();
    let refuse = |bytes: &[u8]| {
        fs::write(&path, bytes).unwrap();
        assert!(Journal::open(path.clone(), KEY, ID).is_err());
        assert_eq!(fs::read(&path).unwrap(), bytes);
    };
    refuse(&two[..two.len() - 1]);
    refuse(&two[..one.len()]);
    for index in [
        0,
        PREFIX - 1,
        START,
        checkpoint.len() - 1,
        one.len() - 1,
        two.len() - 1,
    ] {
        let mut changed = two.clone();
        changed[index] ^= 1;
        refuse(&changed);
    }
    let mut changed = two.clone();
    changed[FIRST] ^= 1;
    changed[SECOND] ^= 1;
    refuse(&changed);
    let mut reordered = two[..checkpoint.len()].to_vec();
    reordered.extend_from_slice(&two[one.len()..]);
    reordered.extend_from_slice(&two[checkpoint.len()..one.len()]);
    refuse(&reordered);
}

#[test]
fn compaction_replaces_the_inode_and_preserves_signed_data_and_deployment_archives() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("journal.bin");
    let mut journal = load(&path);
    let mut next = journal.data.clone();
    next.next_nonce = 15;
    next.budgets.insert("kept".into(), "777".into());
    next.records.insert("work".into(), pending("unbroadcast"));
    journal.commit(next).unwrap();
    let first = fs::metadata(&path).unwrap().ino();
    let mut stale = load(&path);
    let previous = File::open(&path).unwrap();
    for step in 2..=MAX_EDITS {
        let mut next = journal.data.clone();
        next.next_nonce += 1;
        next.budgets.insert("changing".into(), step.to_string());
        if step % 3 == 0 {
            next.records
                .insert("later".into(), pending(&step.to_string()));
            next.fee_notes.clear();
        } else {
            next.records.remove("later");
            next.fee_notes.insert("note".into(), step.to_string());
        }
        if step % 2 == 0 {
            next.rfq_bundle = Some(RfqBundle {
                raw: step.to_string(),
                attempted_block: None,
            });
            next.nonce_repair = None;
            next.batch = None;
        } else {
            next.rfq_bundle = None;
            next.nonce_repair = Some(json!({"raw":step}));
            next.batch = Some(json!({"raw":step, "nonce":1}));
        }
        journal.commit(next).unwrap();
        if step % 113 == 0 || step == MAX_EDITS {
            let reopened = load(&path);
            assert!(reopened.data == journal.data);
            journal = reopened;
        }
    }
    assert_eq!(fs::metadata(&path).unwrap().ino(), first);
    let mut next = journal.data.clone();
    next.rfq_bundle = None;
    next.nonce_repair = None;
    next.batch = None;
    journal.commit(next).unwrap();
    assert!(current(&previous, &path).is_err());
    assert!(stale.commit(stale.data.clone()).is_err());
    assert_ne!(fs::metadata(&path).unwrap().ino(), first);
    assert_eq!(load(&path).log.unwrap().cursor.unwrap().edits, 0);
    assert!(load(&path).data == journal.data);
    let mut next = journal.data.clone();
    next.records.clear();
    journal.commit(next).unwrap();
    let archived = fs::read(&path).unwrap();
    journal
        .change_deployment(journal.data.clone(), "other".into())
        .unwrap();
    journal.commit(journal.data.clone()).unwrap();
    let backup = fs::read_dir(dir.path())
        .unwrap()
        .map(|e| e.unwrap().path())
        .find(|p| p.extension().is_some_and(|v| v == "bak"))
        .unwrap();
    assert_eq!(fs::read(&backup).unwrap(), archived);
    assert_eq!(load(&backup).data.next_nonce, 14 + MAX_EDITS as u64);
    let switched = Journal::open(path, KEY, "other").unwrap().unwrap();
    assert_eq!(switched.data.next_nonce, 14 + MAX_EDITS as u64);
    assert_eq!(switched.data.budgets["kept"], "777");
}

#[test]
fn a_stale_writer_cannot_append_over_a_newer_commit() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("journal.bin");
    let mut first = load(&path);
    let mut stale = load(&path);
    let mut next = first.data.clone();
    next.next_nonce = 15;
    next.records.insert("signed".into(), pending("saved"));
    first.commit(next).unwrap();
    assert!(stale.commit(stale.data.clone()).is_err());
    assert!(stale.commit(first.data.clone()).is_err());
    assert!(first.data == load(&path).data);
}

#[test]
fn stale_recovery_of_a_snapshot_or_an_uncommitted_tail_cannot_erase_a_new_commit() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("journal.bin");
    let mut data = load(&path).data.clone();
    data.next_nonce = 44;
    data.records.insert("work".into(), pending("kept"));
    data.budgets.insert("day".into(), "77".into());
    // Same wire encoding as the original one-snapshot writer.
    let legacy = seal(&KEY, ID.as_bytes(), &serde_json::to_vec(&data).unwrap()).unwrap();
    fs::write(&path, &legacy).unwrap();
    let mut partial = fs::read(&path).unwrap();
    for index in 0..2 {
        if index == 1 {
            partial = fs::read(&path).unwrap();
            partial.extend_from_slice(b"incomplete");
            fs::write(&path, &partial).unwrap();
        }
        let mut first = load(&path);
        let mut stale = load(&path);
        assert_eq!(fs::read(&path).unwrap(), partial);
        assert!(first.data == data);
        let mut next = first.data.clone();
        next.next_nonce += 1;
        next.records
            .insert(format!("signed-{index}"), pending("new"));
        first.commit(next).unwrap();
        let authoritative = fs::read(&path).unwrap();
        assert!(authoritative.starts_with(MAGIC));
        assert!(stale.commit(stale.data.clone()).is_err());
        assert_eq!(fs::read(&path).unwrap(), authoritative);
        assert!(load(&path).data == first.data);
        data = first.data.clone();
    }
}

#[test]
fn creating_a_new_journal_never_overwrites_another_process() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("journal.bin");
    let mut first = load(&path);
    let mut stale = first.data.clone();
    stale.next_nonce = 99;
    let mut next = first.data.clone();
    next.next_nonce = 31;
    first.commit(next).unwrap();
    assert!(commit(&path, &KEY, None, &stale, &stale).is_err());
    assert!(load(&path).data == first.data);
}

#[test]
fn growing_edits_compact_by_size_and_do_not_mutate_a_linked_backup() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("journal.bin");
    let mut journal = load(&path);
    let initial = fs::metadata(&path).unwrap().ino();
    let mut next = journal.data.clone();
    next.records
        .insert("large".into(), pending(&"a".repeat(4 * 1024 * 1024)));
    journal.commit(next).unwrap();
    let large = fs::metadata(&path).unwrap().ino();
    assert_ne!(initial, large);
    assert!(load(&path).data == journal.data);

    let backup = path.with_extension("bak");
    fs::hard_link(&path, &backup).unwrap();
    let bytes = fs::read(&backup).unwrap();
    let mut next = journal.data.clone();
    next.records.clear();
    next.next_nonce = 1;
    journal.commit(next).unwrap();
    assert_eq!(bytes, fs::read(&backup).unwrap());
    assert!(load(&backup).data.records.contains_key("large"));
    assert!(load(&path).data == journal.data);
    assert!(fs::metadata(&path).unwrap().len() < START as u64 + 512);
}

#[test]
fn pruning_on_open_is_read_only_and_the_next_save_removes_expired_history() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("journal.bin");
    let mut saved = load(&path).data.clone();
    let mut old = pending("spent");
    old.completed_at = Some(1);
    old.signed = None;
    old.state = "confirmed".into();
    saved.records.insert("expired".into(), old);
    saved.records.insert("live".into(), pending("keep"));
    checkpoint(&path, &KEY, &saved, true).unwrap();
    let original = fs::read(&path).unwrap();
    let mut recovered = load(&path);
    let mut stale = load(&path);
    assert_eq!(original, fs::read(&path).unwrap());
    assert_eq!(recovered.data.records.len(), 1);
    assert!(recovered.data.records.contains_key("live"));
    recovered.commit(recovered.data.clone()).unwrap();
    // Read below the lazy prune layer. The saved checkpoint must itself be clean.
    let (saved, _) = open(&path, &KEY, ID).unwrap().unwrap();
    assert!(saved == recovered.data);
    assert!(stale.commit(stale.data.clone()).is_err());
}

#[test]
fn earned_fees_replay_once_and_swaps_keep_their_reservations_across_restarts() {
    use crate::storage::journal::earnings::{Amounts, Credit, Swap};
    use alloy::primitives::{Address, B256, U256};

    let dir = tempdir().unwrap();
    let path = dir.path().join("journal.bin");
    let mut journal = load(&path);
    let mut data = journal.data.clone();
    // Simulate upgrading an old journal with neither a credit nor a swap.
    data.next_nonce = 7;
    journal.commit(data).unwrap();
    drop(journal);
    let mut journal = load(&path);
    let mut data = journal.data.clone();
    assert!(data.earnings.is_none() && data.credited.is_empty());
    let usdc = Address::with_last_byte(1);
    let weth = Address::with_last_byte(2);
    let credit = Credit {
        token: usdc,
        amount: U256::from(400),
    };
    let id = B256::with_last_byte(7);
    data.credit(Some(id), credit);
    data.credit(
        None,
        Credit {
            token: weth,
            amount: U256::from(500),
        },
    );
    journal.commit(data).unwrap();
    drop(journal);
    let mut journal = load(&path);
    let mut data = journal.data.clone();
    data.credit(Some(id), credit);
    assert_eq!(data.earnings, journal.data.earnings);
    let mut swap = Swap {
        hash: B256::with_last_byte(8),
        nonce: 7,
        amounts: Amounts::from([(usdc, U256::from(300)), (weth, U256::from(501))]),
    };
    assert!(data.reserve_swap(swap.clone()).is_err());
    assert_eq!(data.earnings, journal.data.earnings);
    swap.amounts.insert(weth, U256::from(500));
    data.reserve_swap(swap.clone()).unwrap();
    data.next_nonce += 1;
    journal.commit(data).unwrap();
    drop(journal);
    let mut journal = load(&path);
    let mut data = journal.data.clone();
    let pending = data.earnings.as_ref().unwrap();
    assert_eq!(pending.available[&usdc], U256::from(100));
    assert_eq!(pending.available[&weth], U256::ZERO);
    assert_eq!(pending.pending.as_ref(), Some(&swap));
    assert!(data.reserve_swap(swap.clone()).is_err());
    assert!(data.resolve_swap(id, true).is_err());
    data.credit(None, credit);
    data.resolve_swap(swap.hash, true).unwrap();
    assert!(data.resolve_swap(swap.hash, true).is_err());
    assert_eq!(
        data.earnings.as_ref().unwrap().available[&usdc],
        U256::from(800)
    );
    swap.hash = B256::with_last_byte(9);
    swap.nonce += 1;
    data.reserve_swap(swap.clone()).unwrap();
    data.resolve_swap(swap.hash, false).unwrap();
    journal.commit(data).unwrap();
    drop(journal);
    let mut data = load(&path).data.clone();
    data.credit(Some(id), credit);
    let final_state = data.earnings.as_ref().unwrap();
    assert!(final_state.pending.is_none());
    assert_eq!(final_state.available[&usdc], U256::from(500));
    assert_eq!(final_state.available[&weth], U256::ZERO);
}
