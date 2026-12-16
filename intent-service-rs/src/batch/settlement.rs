//! The four transactions that settle an aggregated batch on `BatchSettlement`: the root proof's
//! input paths and FRI paths, each with `authenticateCompact`, its prefix with `certify`, and
//! `settle` with the packed slot values and the slots' side data. The proof is too large for one
//! transaction under the 16,777,216-gas cap; `settle` with an empty proof redeems the
//! certification.

use alloy::primitives::{Address, B256, Bytes, U256};
use alloy_sol_types::{SolCall, sol};
use anyhow::{Context, Result, ensure};
use serde_json::Value;
use std::{fs, path::Path};

sol! {
    struct BatchSlot { address recipient; address relayer; uint256 fee; bytes32 memoHash; bytes32 hint; uint256 expiry; }
    function authenticateCompact(bool fri, bytes packet);
    function certify(bytes proof, bytes32 digest);
    function settle(address pool, bytes proof, bytes packed, BatchSlot[] slots);
    event BatchSlotSkipped(uint256 indexed slot, uint256 reason);
}

/// Queries of the 16-slot root key (`NUM_QUERIES` in RootTransact16P100Constants.sol).
pub(super) const ROOT16_QUERIES: usize = 22;
/// Start of the Merkle siblings in the generated SR02 verifier (CD_SIBLINGS).
pub(super) const ROOT16_PREFIX_BYTES: usize = 86_180;
/// Bytes of one slot's public values in `slots.packed`: 76 little-endian Montgomery words.
pub const SLOT_BYTES: usize = 304;

/// A slot's side data, as `settle` takes it.
#[derive(Clone, Debug, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Side {
    pub recipient: Address,
    pub relayer: Address,
    pub fee: String,
    pub memo_hash: B256,
    pub hint: B256,
    pub expiry: u64,
}

/// The opening `seal-stark` wrote, packed for `authenticateCompact`: a 3-byte mask of the columns
/// whose digests all repeat, 24-bit query indices, and each repeated column as one digest.
pub fn compact(opening: &[u8], fri: bool) -> Result<Vec<u8>> {
    let (roots, columns) = if fri { (256, 8) } else { (96, 24) };
    let column = ROOT16_QUERIES * 32;
    let end = roots + column + columns * column;
    ensure!(
        opening.len() >= end && opening.len().is_multiple_of(32),
        "invalid opening"
    );
    let (roots, rest) = opening.split_at(roots);
    let (indices, rest) = rest.split_at(column);
    let (blocks, suffix) = rest.split_at(columns * column);
    let mut out = vec![0; 3];
    out.extend(roots);
    for index in indices.chunks_exact(32) {
        ensure!(index[..29] == [0; 29], "query index exceeds 24 bits");
        out.extend(&index[29..]);
    }
    let mut mask = 0u32;
    for (i, block) in blocks.chunks_exact(column).enumerate() {
        if block.chunks_exact(32).all(|p| p == &block[..32]) {
            mask |= 1 << i;
            out.extend(&block[..32]);
        } else {
            out.extend(block);
        }
    }
    out[..3].copy_from_slice(&mask.to_be_bytes()[1..]);
    out.extend(suffix);
    Ok(out)
}

/// The calldata of the four transactions for the batch `seal-stark aggregate` wrote to `dir`, its
/// slots' side data `sides` in slot order, settling into `pool`.
pub fn calls(dir: &Path, pool: Address, sides: &[Side]) -> Result<Vec<Bytes>> {
    let batch: Value = serde_json::from_slice(&fs::read(dir.join("batch.json"))?)?;
    let n = sides.len();
    let packed = fs::read(dir.join("slots.packed"))?;
    ensure!(
        (super::pricing::MIN_SLOTS..=16).contains(&n)
            && batch["real"] == n
            && batch["slots"] == 16
            && packed.len() == SLOT_BYTES * (n + 1).min(16),
        "invalid settlement package"
    );
    let digest: B256 = serde_json::from_value(batch["digest"].clone()).context("batch digest")?;
    let slots = sides
        .iter()
        .map(|side| {
            Ok(BatchSlot {
                recipient: side.recipient,
                relayer: side.relayer,
                fee: side.fee.parse::<U256>()?,
                memoHash: side.memo_hash,
                hint: side.hint,
                expiry: U256::from(side.expiry),
            })
        })
        .collect::<Result<Vec<_>>>()?;
    let prefix = fs::read(dir.join("root.prefix"))?;
    ensure!(
        prefix.len() == ROOT16_PREFIX_BYTES,
        "wrong settlement proof prefix length"
    );
    let mut txs = Vec::new();
    for (fri, file) in [(false, "root.inputs"), (true, "root.fri")] {
        let packet = compact(&fs::read(dir.join(file))?, fri)?.into();
        txs.push(authenticateCompactCall { fri, packet }.abi_encode().into());
    }
    txs.push(
        certifyCall {
            proof: prefix.into(),
            digest,
        }
        .abi_encode()
        .into(),
    );
    txs.push(
        settleCall {
            pool,
            proof: Bytes::new(),
            packed: packed.into(),
            slots,
        }
        .abi_encode()
        .into(),
    );
    Ok(txs)
}

/// The slots `settle` skipped, by index, and why (`SealPool`'s `BatchSlotSkipped` reasons), from
/// the logs of its receipt.
pub fn skipped(logs: &[Value], pool: Address) -> Vec<(usize, String)> {
    use alloy_sol_types::SolEvent;
    logs.iter()
        .filter(|log| {
            serde_json::from_value::<Address>(log["address"].clone()).ok() == Some(pool)
                && serde_json::from_value::<B256>(log["topics"][0].clone()).ok()
                    == Some(BatchSlotSkipped::SIGNATURE_HASH)
        })
        .filter_map(|log| {
            let slot: B256 = serde_json::from_value(log["topics"][1].clone()).ok()?;
            let data = crate::crypto::decode(log["data"].as_str()?).ok()?;
            ensure_len(&data)?;
            let reason = U256::from_be_slice(&data[..32]);
            Some((
                usize::try_from(U256::from_be_bytes(slot.0)).ok()?,
                reason_name(reason),
            ))
        })
        .collect()
}

fn ensure_len(data: &[u8]) -> Option<()> {
    (data.len() >= 32).then_some(())
}

/// `SealPool`'s skip codes, as `/relay/status` names them.
pub fn reason_name(reason: U256) -> String {
    match u64::try_from(reason).unwrap_or(u64::MAX) {
        1 => "expired".into(),
        2 => "spent".into(),
        3 => "aave_unavailable".into(),
        4 => "refund_early".into(),
        5 => "unknown_root".into(),
        other => format!("skipped_{other}"),
    }
}
