//! The pool on chain: its logs, saved in the wallet and read again from the last saved block;
//! the leaves, nullifiers and committed roots they give; and the positions it lists.

use std::{
    collections::{BTreeMap, HashSet},
    time::Duration,
};

use alloy::{
    primitives::{Address, B256, U256},
    sol_types::SolEventInterface,
};
use anyhow::{Context, Result, anyhow, bail, ensure};
use seal_client::{
    codec::{digest_hex, digest_of, tree_of},
    notes::Position,
};
use seal_core::{
    hash::{Digest, digest_word},
    recover,
};
use serde_json::{Value, json};

use crate::{
    abi::SealPool::{self, SealPoolEvents},
    config::Config,
    rpc::{Block, RangeLimited, Rpc, RpcLog},
    store::{Cursor, Event, Log, State},
};

/// The widest log query; a provider that refuses it is asked for halves.
const LOG_SPAN: u64 = 50_000;
/// Reads of the pool's leaf count at a new head, or of a range whose logs miss leaves the pool
/// held there, and the pause before each new read: a node behind the one that reported the head
/// catches up within seconds.
const LAGGING_READS: u32 = 5;
const LAG_PAUSE: Duration = Duration::from_secs(2);

pub struct Chain {
    pub rpc: Rpc,
    pub config: Config,
    pub pool: Address,
}

/// A pool position: its id, token and mode.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Listed {
    pub id: U256,
    pub position: Position,
}

impl Listed {
    pub fn json(&self, config: &Config) -> Value {
        let token = Address::from(self.position.token);
        let mode = if self.position.mode == 0 {
            "idle"
        } else {
            "aave"
        };
        let (symbol, decimals) = config.label(B256::from(self.id), token, mode);
        json!({
            "id": position_hex(self.id),
            "token": token,
            "mode": mode,
            "symbol": symbol,
            "decimals": decimals,
        })
    }
}

/// A position id as a 32-byte hex word.
pub fn position_hex(id: U256) -> String {
    format!("{:#066x}", id)
}

/// The position of an id: `token | mode << 160`.
pub fn position_of(id: U256) -> Result<Position> {
    Position::parse(&position_hex(id))
}

pub fn id_of(position: &Position) -> U256 {
    U256::from_be_bytes(position.word())
}

/// The pool's state as its logs give it.
pub struct View {
    pub head: Block,
    pub leaves: Vec<Digest>,
    pub spent: HashSet<Digest>,
    pub positions: Vec<Listed>,
    /// Committed roots in order, with the leaves under them.
    pub roots: Vec<(B256, u32)>,
    /// The transaction counts at `head` of the accounts with a raw-key deposit on its way
    /// (`Depositing::superseded`), read when the head was picked. An account whose count could
    /// not be read is missing.
    pub nonces: BTreeMap<Address, u64>,
}

impl View {
    pub fn head_time(&self) -> u64 {
        u64::try_from(self.head.timestamp).unwrap_or(u64::MAX)
    }

    pub fn index_of(&self, cm: &Digest) -> Option<u32> {
        self.leaves.iter().position(|l| l == cm).map(|i| i as u32)
    }

    /// Every leaf holding `cm`: equal deposits to one deposit address, or two equal payments to
    /// one request, insert one commitment at several leaves, each its own note.
    pub fn indices_of<'a>(&'a self, cm: &'a Digest) -> impl Iterator<Item = u32> + 'a {
        self.leaves
            .iter()
            .enumerate()
            .filter(move |(_, l)| *l == cm)
            .map(|(i, _)| i as u32)
    }

    pub fn listed(&self, id: U256) -> Result<Listed> {
        self.positions
            .iter()
            .copied()
            .find(|p| p.id == id)
            .with_context(|| format!("position {} is not registered", position_hex(id)))
    }

    /// The latest committed root over at least `leaves` leaves, checked against the leaves.
    pub fn committed_root(&self, leaves: u32) -> Result<Option<(B256, u32)>> {
        let Some(&(root, n)) = self.roots.iter().rev().find(|(_, n)| *n >= leaves) else {
            return Ok(None);
        };
        self.check_root(root, n)?;
        Ok(Some((root, n)))
    }

    /// The leaves under `root`: a committed root's, or all of them when `root` is the current
    /// tree's (the root a proof commits inline as it runs). `None` for any other root.
    pub fn leaves_under(&self, root: B256) -> Result<Option<u32>> {
        if let Some(&(_, n)) = self.roots.iter().rev().find(|(r, _)| *r == root) {
            self.check_root(root, n)?;
            return Ok(Some(n));
        }
        let current = digest_word(&tree_of(&self.leaves).root());
        Ok((current == root.0).then_some(self.leaves.len() as u32))
    }

    /// The oldest committed root over at least `leaves` leaves.
    pub fn first_root(&self, leaves: u32) -> Option<(B256, u32)> {
        self.roots.iter().copied().find(|(_, n)| *n >= leaves)
    }

    pub fn check_root(&self, root: B256, n: u32) -> Result<()> {
        let leaves = self
            .leaves
            .get(..n as usize)
            .context("a committed root over leaves not yet seen")?;
        let got = digest_word(&tree_of(leaves).root());
        ensure!(
            got == root.0,
            "the pool's root {root} does not match its logs: run sync again"
        );
        Ok(())
    }
}

fn word(d: B256) -> Result<Digest> {
    digest_of(&d.0)
}

fn small<T: TryFrom<U256>>(x: U256, what: &str) -> Result<T> {
    T::try_from(x).map_err(|_| anyhow!("{what} out of range"))
}

/// A log of the pool, decoded; `None` for an event the wallet does not need.
pub(crate) fn decode(log: RpcLog) -> Result<Option<Log>> {
    ensure!(!log.removed, "a removed log");
    let block = small(log.block_number, "block")?;
    let tx = log
        .transaction_hash
        .context("a log without its transaction")?;
    let decoded = match SealPoolEvents::decode_log(&log.log()?) {
        Ok(d) => d.data,
        Err(_) => return Ok(None),
    };
    let event = match decoded {
        SealPoolEvents::PositionRegistered(e) => Event::PositionRegistered {
            id: e.positionId,
            token: e.token,
            mode: small(e.mode, "mode")?,
        },
        SealPoolEvents::Deposit(e) => Event::Deposit {
            position: e.positionId,
            cm: e.commitment,
            index: small(e.index, "index")?,
            amount: e.amount,
            shares: e.shares,
            hint: e.hint,
        },
        SealPoolEvents::RootCommitted(e) => Event::RootCommitted {
            root: e.root,
            leaves: small(e.leaves, "leaves")?,
        },
        SealPoolEvents::Transact(e) => Event::Transact {
            nf: [e.nf0, e.nf1],
            cm: [e.cm0, e.cm1, e.cm2],
            first_index: small(e.firstIndex, "index")?,
            memo_hash: e.memoHash,
            hint: e.hint,
        },
        SealPoolEvents::Consolidate(e) => Event::Consolidate {
            nf: e.nf,
            cm: e.cm,
            index: small(e.index, "index")?,
            memo_hash: e.memoHash,
            hint: e.hint,
        },
        SealPoolEvents::Payout(_) => return Ok(None),
    };
    Ok(Some(Log { block, tx, event }))
}

impl Chain {
    pub fn new(config: Config, rpc_url: Option<String>) -> Result<Self> {
        let url = rpc_url
            .or_else(|| config.rpc_url.clone())
            .context("give --rpc-url or SEAL_RPC_URL")?;
        let pool = config.pool().pool;
        Ok(Self {
            rpc: Rpc::new(&url)?,
            config,
            pool,
        })
    }

    pub fn chain_id(&self) -> u64 {
        self.config.chain_id
    }

    pub async fn rpc_chain_id(&self) -> Result<U256> {
        self.rpc.request("eth_chainId", json!([])).await
    }

    /// Reads the pool's logs after the saved block into `state`, and returns the pool's view. The
    /// saved block moves only once the logs hold every leaf the pool held at the new one. Every
    /// state read is at that block, made as soon as it is picked and before the logs are read: a
    /// node that keeps the state of recent blocks only answers it however long the logs take.
    pub async fn sync(&self, state: &mut State) -> Result<View> {
        if let Some(cursor) = &state.cursor {
            // An earlier run read the pool to this block, and may have sent a transaction in it.
            // A node behind it would show neither: wait for one that has it, so a missing block
            // means a reorganisation, never a lagging node.
            self.rpc.reached(cursor.block);
            self.rpc.synced_head().await?;
            let block: Option<Block> = self
                .rpc
                .request(
                    "eth_getBlockByNumber",
                    json!([U256::from(cursor.block), false]),
                )
                .await?;
            if block.is_none_or(|b| b.hash != cursor.hash) {
                // A reorganisation (or another chain at the same RPC): read every log again.
                state.cursor = None;
                state.logs.clear();
            }
        }
        let head = self.rpc.synced_head().await?;
        let to: u64 = small(head.number, "block")?;
        let at = format!("{to:#x}");
        let pool = self.leaf_count_at(to, &at).await?;
        let nonces = self.nonces_at(state, &at).await;
        let from = state
            .cursor
            .as_ref()
            .map_or(self.config.pool().from_block, |c| c.block + 1);
        // A log answer from a node behind the one that reported `to` misses the newest leaves,
        // and a saved block past them would never be read again: the logs must hold as many
        // leaves as the pool did at `to`. Only the logs are read again.
        let mut reads = 0;
        let logs = loop {
            let logs = self.logs(from, to).await?;
            let leaves = leaf_count(state.logs.iter().chain(&logs));
            if pool == U256::from(leaves) {
                break logs;
            }
            reads += 1;
            if reads == LAGGING_READS {
                bail!(
                    "the RPC's logs to block {to} hold {leaves} of the {pool} leaves the pool held \
                     then: a node behind the others answered. The wallet kept its earlier logs. \
                     Try again or use another RPC; if every RPC gives this, `seal sync --rescan` \
                     reads every log again"
                );
            }
            tokio::time::sleep(LAG_PAUSE).await;
        };
        state.logs.extend(logs);
        state.cursor = Some(Cursor {
            block: to,
            hash: head.hash,
        });
        let mut view = view(head, &state.logs)?;
        view.nonces = nonces;
        Ok(view)
    }

    /// The pool's leaf count at block `to` (`at`, in hex), which the head just named: a node
    /// behind the one that named it does not know the block yet, and is asked again.
    async fn leaf_count_at(&self, to: u64, at: &str) -> Result<U256> {
        let mut reads = 0;
        loop {
            match self
                .rpc
                .call(self.pool, SealPool::nextIndexCall {}, at)
                .await
            {
                Ok(pool) => return Ok(pool),
                Err(e) => {
                    reads += 1;
                    if reads == LAGGING_READS {
                        return Err(
                            e.context(format!("reading the pool's leaf count at block {to}"))
                        );
                    }
                    tokio::time::sleep(LAG_PAUSE).await;
                }
            }
        }
    }

    /// The transaction counts at block `at` of the accounts that signed a raw-key deposit not yet
    /// seen landing (`View::nonces`). They only let the wallet forget such a deposit, so a count
    /// that cannot be read is left out, and the deposit waits for a later sync.
    async fn nonces_at(&self, state: &State, at: &str) -> BTreeMap<Address, u64> {
        let mut nonces = BTreeMap::new();
        for sender in state.depositing.iter().filter_map(|d| d.sender) {
            if nonces.contains_key(&sender) {
                continue;
            }
            let count: Result<U256> = self
                .rpc
                .request("eth_getTransactionCount", json!([sender, at]))
                .await;
            if let Ok(count) = count {
                nonces.insert(sender, u64::try_from(count).unwrap_or(u64::MAX));
            }
        }
        nonces
    }

    /// The pool's logs of blocks `from` to `to`.
    async fn logs(&self, mut from: u64, to: u64) -> Result<Vec<Log>> {
        let mut out = Vec::new();
        let mut span = LOG_SPAN;
        while from <= to {
            let end = to.min(from + span - 1);
            let filter = json!([{"address": self.pool, "fromBlock": U256::from(from),
                "toBlock": U256::from(end)}]);
            match self.rpc.request::<Vec<RpcLog>>("eth_getLogs", filter).await {
                Ok(logs) => {
                    for log in logs {
                        if let Some(log) = decode(log)? {
                            out.push(log);
                        }
                    }
                    from = end + 1;
                }
                Err(e) if e.downcast_ref::<RangeLimited>().is_some() && span > 1 => {
                    span = (span / 2).max(1);
                }
                Err(e) => return Err(e),
            }
        }
        Ok(out)
    }
}

/// The commitment and shares of the pool's `Deposit` event in a transaction's receipt. Read from
/// the transaction itself, they do not depend on a later log query reaching its block.
pub fn deposit_in_receipt(receipt: &Value, pool: Address) -> Result<(B256, U256)> {
    let logs: Vec<RpcLog> =
        serde_json::from_value(receipt["logs"].clone()).context("the receipt's logs")?;
    for log in logs {
        if log.address != pool {
            continue;
        }
        if let Some(Log {
            event: Event::Deposit { cm, shares, .. },
            ..
        }) = decode(log)?
        {
            return Ok((cm, shares));
        }
    }
    bail!("the deposit's receipt has no Deposit event from the pool")
}

/// How many leaves `logs` insert.
fn leaf_count<'a>(logs: impl Iterator<Item = &'a Log>) -> u64 {
    logs.map(|log| match log.event {
        Event::Deposit { .. } | Event::Consolidate { .. } => 1,
        Event::Transact { .. } => 3,
        Event::PositionRegistered { .. } | Event::RootCommitted { .. } => 0,
    })
    .sum()
}

/// The pool's view of `logs`.
pub fn view(head: Block, logs: &[Log]) -> Result<View> {
    let mut at: Vec<(u32, Digest)> = Vec::new();
    let mut spent = HashSet::new();
    let mut positions = Vec::new();
    let mut roots = Vec::new();
    for log in logs {
        match &log.event {
            Event::PositionRegistered { id, .. } => positions.push(Listed {
                id: *id,
                position: position_of(*id)?,
            }),
            Event::Deposit { cm, index, .. } => at.push((*index, word(*cm)?)),
            Event::RootCommitted { root, leaves } => roots.push((*root, *leaves)),
            Event::Transact {
                nf,
                cm,
                first_index,
                ..
            } => {
                for (k, c) in cm.iter().enumerate() {
                    at.push((first_index + k as u32, word(*c)?));
                }
                for n in nf {
                    spent.insert(word(*n)?);
                }
            }
            Event::Consolidate { nf, cm, index, .. } => {
                at.push((*index, word(*cm)?));
                for n in nf {
                    spent.insert(word(*n)?);
                }
            }
        }
    }
    at.sort_by_key(|x| x.0);
    for (k, (i, cm)) in at.iter().enumerate() {
        if *i != k as u32 {
            bail!(
                "leaf {k} is missing from the saved logs (found {i}, {}): `seal sync --rescan` \
                 reads every log again",
                digest_hex(cm)
            );
        }
    }
    Ok(View {
        head,
        leaves: at.into_iter().map(|x| x.1).collect(),
        spent,
        positions,
        roots,
        nonces: BTreeMap::new(),
    })
}

/// The logs as `seal_core::recover` reads them, in order.
pub fn recover_logs(logs: &[Log]) -> Result<Vec<recover::Log>> {
    let mut out = Vec::new();
    for log in logs {
        let event = match &log.event {
            Event::Deposit {
                position,
                cm,
                index,
                shares,
                hint,
                ..
            } => recover::Event::Deposit {
                position: position_of(*position)?.asset(),
                cm: word(*cm)?,
                index: *index,
                shares: small(*shares, "shares")?,
                hint: hint.0,
            },
            Event::Transact {
                nf,
                cm,
                first_index,
                hint,
                ..
            } => recover::Event::Transact {
                nf: [word(nf[0])?, word(nf[1])?],
                cm: [word(cm[0])?, word(cm[1])?, word(cm[2])?],
                first_index: *first_index,
                hint: hint.0,
            },
            Event::Consolidate {
                nf,
                cm,
                index,
                hint,
                ..
            } => {
                let mut nfs = [[seal_core::F::new(0); 8]; 8];
                for (o, n) in nfs.iter_mut().zip(nf) {
                    *o = word(*n)?;
                }
                recover::Event::Consolidate {
                    nf: nfs,
                    cm: word(*cm)?,
                    index: *index,
                    hint: hint.0,
                }
            }
            Event::PositionRegistered { .. } | Event::RootCommitted { .. } => continue,
        };
        out.push(recover::Log {
            tx: log.tx.0,
            event,
        });
    }
    Ok(out)
}

/// Positions the pool lists, read from the chain when the wallet has no logs (`positions`).
pub async fn registered(chain: &Chain) -> Result<Vec<Listed>> {
    let mut state = State::default();
    let view = chain.sync(&mut state).await?;
    Ok(view.positions)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn position_labels_require_a_unique_matching_deployment_entry() {
        let listed = Listed {
            id: U256::ZERO,
            position: position_of(U256::ZERO).unwrap(),
        };
        let native = json!({
            "id": B256::ZERO, "token": Address::ZERO, "mode": "idle", "symbol": "ETH", "decimals": 18
        });
        let display = |positions: Value, tokens: Value| {
            let config = serde_json::from_value(json!({
                "chainId": 1, "sealPool": {"pool": Address::ZERO, "positions": positions},
                "tokens": tokens,
            }))
            .unwrap();
            let row = listed.json(&config);
            assert_eq!(row["id"], json!(B256::ZERO));
            assert_eq!(row["mode"], "idle");
            assert_eq!(row["token"], json!(Address::ZERO));
            json!([row["symbol"], row["decimals"]])
        };
        for (key, bad) in [
            ("id", json!(B256::with_last_byte(1))),
            ("token", json!(Address::with_last_byte(1))),
            ("mode", json!("aave")),
            ("decimals", json!("18")),
        ] {
            let mut other = native.clone();
            other[key] = bad;
            assert_eq!(display(json!([other]), json!([])), json!([null, null]));
        }
        assert_eq!(
            display(json!([native, native]), json!([])),
            json!([null, null])
        );
        assert_eq!(display(json!({}), json!([])), json!([null, null]));
        assert_eq!(display(json!([{}, native]), json!([])), json!(["ETH", 18]));
        assert_eq!(
            display(
                json!([native]),
                json!([{"symbol": "native", "decimals": 18}])
            ),
            json!(["native", 18])
        );
    }

    #[test]
    fn one_commitment_at_several_leaves_is_several_notes() {
        let word = |n: u8| crate::wallet::digest(B256::with_last_byte(n)).unwrap();
        let (a, b) = (word(1), word(2));
        let view = View {
            head: crate::rpc::Block {
                number: U256::ZERO,
                timestamp: U256::ZERO,
                hash: B256::ZERO,
            },
            leaves: vec![a, b, a, a],
            spent: HashSet::new(),
            positions: vec![],
            roots: vec![],
            nonces: BTreeMap::new(),
        };
        assert_eq!(view.indices_of(&a).collect::<Vec<_>>(), [0, 2, 3]);
        assert_eq!(view.indices_of(&b).collect::<Vec<_>>(), [1]);
        assert_eq!(view.index_of(&a), Some(0));
    }

    #[test]
    fn a_root_holds_its_committed_leaves_or_the_whole_current_tree() {
        let word = |n: u8| crate::wallet::digest(B256::with_last_byte(n)).unwrap();
        let leaves = vec![word(1), word(2), word(3)];
        let root = |n: usize| B256::from(digest_word(&tree_of(&leaves[..n]).root()));
        let view = View {
            head: crate::rpc::Block {
                number: U256::ZERO,
                timestamp: U256::ZERO,
                hash: B256::ZERO,
            },
            leaves: leaves.clone(),
            spent: HashSet::new(),
            positions: vec![],
            roots: vec![(root(2), 2)],
            nonces: BTreeMap::new(),
        };
        assert_eq!(view.leaves_under(root(2)).unwrap(), Some(2));
        // The current root, not yet committed: a proof against it commits it inline.
        assert_eq!(view.leaves_under(root(3)).unwrap(), Some(3));
        // An older tree's root that was never committed is accepted nowhere.
        assert_eq!(view.leaves_under(root(1)).unwrap(), None);
    }

    /// A receipt log as an RPC returns it.
    fn receipt_log(address: Address, data: alloy::primitives::LogData) -> Value {
        json!({
            "address": address,
            "topics": data.topics(),
            "data": data.data,
            "blockNumber": "0x10",
            "blockHash": B256::repeat_byte(7),
            "logIndex": "0x0",
            "transactionHash": B256::repeat_byte(9),
            "removed": false,
        })
    }

    #[test]
    fn a_deposit_is_read_from_its_own_receipt() {
        use alloy::primitives::IntoLogData;
        let pool = Address::repeat_byte(1);
        let cm = B256::repeat_byte(2);
        let deposit = crate::abi::SealPool::Deposit {
            positionId: U256::from(3),
            commitment: cm,
            index: U256::from(4),
            amount: U256::from(5),
            shares: U256::from(6),
            hint: B256::ZERO,
        }
        .to_log_data();
        let transfer =
            alloy::primitives::LogData::new_unchecked(vec![B256::repeat_byte(8)], vec![].into());
        // A token's own log comes first, and the same event from another contract is ignored.
        let receipt = json!({"logs": [
            receipt_log(Address::repeat_byte(5), transfer),
            receipt_log(Address::repeat_byte(6), deposit.clone()),
            receipt_log(pool, deposit),
        ]});
        assert_eq!(
            deposit_in_receipt(&receipt, pool).unwrap(),
            (cm, U256::from(6))
        );
        let other = json!({"logs": [receipt_log(Address::repeat_byte(6), crate::abi::SealPool::Deposit {
            positionId: U256::from(3),
            commitment: cm,
            index: U256::from(4),
            amount: U256::from(5),
            shares: U256::from(6),
            hint: B256::ZERO,
        }.to_log_data())]});
        assert!(deposit_in_receipt(&other, pool).is_err());
    }
}
