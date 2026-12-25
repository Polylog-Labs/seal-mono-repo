//! The commands that read or spend an account's notes.

use std::{collections::BTreeMap, fs, path::Path};

use alloy::{
    primitives::{Address, B256, U256},
    signers::local::Secp256k1Signer,
    sol_types::{SolCall, SolValue},
};
use anyhow::{Context, Result, anyhow, bail, ensure};
use p3_field::PrimeField32;
use seal_client::{
    notes::NoteFile,
    transact::{DerivedPayment, Transacted, pool_calldata},
    words::deposit_note,
};
use seal_core::{
    hash::digest_word,
    keys::{DEPOSIT_NONCE_BYTES, Op},
    note::{Owner, pk},
};
use serde_json::{Value, json};

use crate::{
    abi::{ConvertAdapter, IERC20, Intent, IntentAdapter, IntentTerms, RfqLeg, SealPool},
    action,
    address::{self, SealAddress},
    chain::{View, position_hex},
    memo::{self, SealedNote, scope_of},
    rpc::TransactionReverted,
    store::{Depositing, IntentRecord, LegRecord, NoteRecord, Request, Sending, SentPayment},
    util::{random_bytes, rng, write_new_private},
    wallet::{
        Kind, NoteRef, Owned, Timed, Wallet, b256, canonical, dec, digest, elements, input_nf,
        opening, output_cm, parse_digest, pending_record, position_word, pv_words, round,
    },
    xwing::PublicKey,
};

mod balance;

const LATEST: &str = "latest";
const REFUND_DELAY: u64 = 7 * 24 * 3600;
/// Less gas than any claim uses (a transact uses more than 4.2 million, docs/hash-based/SPEC.md):
/// an exit leaves a payment in ETH worth less than this much gas at the current price.
const CLAIM_GAS_FLOOR: u64 = 3_000_000;
pub const PAYMENT_FORMAT: &str = "seal-payment";
pub const INTENT_FORMAT: &str = "seal-intent";

/// Whether `e` is a receipt reporting the transaction mined and reverted.
fn mined_revert(e: &anyhow::Error) -> bool {
    matches!(
        e.downcast_ref::<TransactionReverted>(),
        Some(TransactionReverted::Mined(_))
    )
}

pub fn review(action: &str, data: Value) -> Value {
    json!({"action": action, "execute": false, "review": data})
}

/// The reviewed minimum: given with --execute, else the quote less 0.5%.
fn minimum(quote: U256, requested: Option<U256>, execute: bool) -> Result<U256> {
    if execute {
        ensure!(
            requested.is_some(),
            "provide the reviewed minimum with --execute"
        );
    }
    let minimum = requested.unwrap_or_else(|| {
        let divisor = U256::from(200);
        let reduction = quote / divisor + U256::from((quote % divisor != U256::ZERO) as u8);
        quote.saturating_sub(reduction).max(U256::ONE)
    });
    ensure!(
        !minimum.is_zero() && minimum <= quote,
        "minimum must be positive and at most the current quote ({quote})"
    );
    Ok(minimum)
}

/// The account's SEAL address: its key and its viewing key (SPEC §4.13). The same on every network.
pub fn payment_address(w: &Wallet) -> Result<Option<String>> {
    match &w.keys {
        crate::wallet::Keys::Words {
            account, viewing, ..
        } => Ok(Some(address::of_account(account, viewing.public()))),
        crate::wallet::Keys::Raw { .. } => Ok(None),
    }
}

fn parse_payment_address(text: &str) -> Result<SealAddress> {
    Ok(address::decode(text.trim())?)
}

/// The payment expected from the other leg of an RFQ pair.
pub struct RfqPayment {
    pub position: U256,
    pub shares: u128,
    pub precommitment: B256,
}

impl Wallet {
    async fn preview_redeem(&self, id: U256, shares: U256) -> Result<U256> {
        self.chain
            .rpc
            .call(
                self.chain.pool,
                SealPool::previewRedeemCall { id, shares },
                LATEST,
            )
            .await
    }

    pub async fn deposit(
        &mut self,
        id: U256,
        amount: U256,
        min_shares: Option<U256>,
        execute: bool,
    ) -> Result<Value> {
        ensure!(!amount.is_zero(), "deposit amount must be positive");
        let view = self.sync().await?;
        let listed = view.listed(id)?;
        let token = Address::from(listed.position.token);
        let mode = U256::from(listed.position.mode);
        let quote = self
            .chain
            .rpc
            .call(
                self.chain.pool,
                SealPool::previewDepositCall {
                    token,
                    mode,
                    amount,
                },
                LATEST,
            )
            .await?;
        let min = minimum(quote, min_shares, execute)?;
        if !execute {
            return Ok(review(
                "deposit",
                json!({"position": listed.json(&self.chain.config), "assets": amount.to_string(),
                    "shares": quote.to_string(), "minShares": min.to_string()}),
            ));
        }
        let file = match self.keys.account() {
            Some(a) => deposit_note(a, &mut rng())?,
            None => NoteFile::random(&mut rng(), Some(self.keys.sk())),
        };
        let pool = self.chain.pool;
        // Read at a block that holds every transaction this wallet confirmed: a load-balanced
        // RPC can answer "latest" from a node behind the last deposit, whose allowance it spent,
        // and a deposit sent without a new approval then reverts.
        let at = format!("{:#x}", self.chain.rpc.synced_head().await?.number);
        if token != Address::ZERO {
            let owner = self.signer.address();
            let allowance = self
                .chain
                .rpc
                .call(
                    token,
                    IERC20::allowanceCall {
                        owner,
                        spender: pool,
                    },
                    &at,
                )
                .await?;
            if allowance < amount {
                if !allowance.is_zero() {
                    let reset = IERC20::approveCall {
                        spender: pool,
                        amount: U256::ZERO,
                    };
                    self.send(token, reset.abi_encode(), U256::ZERO).await?;
                }
                let approve = IERC20::approveCall {
                    spender: pool,
                    amount,
                };
                self.send(token, approve.abi_encode(), U256::ZERO).await?;
            }
        }
        // The pool takes no minimum: the quote is checked just before sending, at a block that
        // holds the approval just confirmed.
        let at = format!("{:#x}", self.chain.rpc.synced_head().await?.number);
        let quote = self
            .chain
            .rpc
            .call(
                pool,
                SealPool::previewDepositCall {
                    token,
                    mode,
                    amount,
                },
                &at,
            )
            .await?;
        ensure!(
            quote >= min,
            "the deposit now gets {quote} shares, fewer than the minimum {min}"
        );
        let call = SealPool::depositCall {
            token,
            amount,
            pre: b256(&file.pre()),
            mode,
            hint: B256::from(file.deposit_hint.unwrap_or_default()),
        };
        let value = if token == Address::ZERO {
            amount
        } else {
            U256::ZERO
        };
        let signed = self.sign(pool, call.abi_encode(), value).await?;
        let tx = signed.hash;
        let raw = self.keys.account().is_none();
        if raw {
            // Saved before the broadcast, which can end without an answer once the deposit is on
            // its way: nothing else holds the note's blinding. The next sync finds the deposit by
            // its commitment if the receipt below is never read (`Wallet::settle`).
            self.state.depositing.push(Depositing {
                position: position_word(&listed.position),
                blind: elements(&file.owner.blind),
                tx,
                sender: Some(signed.from),
                nonce: Some(signed.nonce),
                used: None,
            });
            self.save()?;
        }
        // Mined once this returns. What the deposit created is read from its own receipt and
        // recorded before anything else can fail, so a caller never has to send it again.
        let receipt = match self.land(&signed).await {
            Ok(receipt) => receipt,
            // A receipt reports it mined and reverted. That is one RPC's answer, and a
            // reorganisation can still include the deposit: its blinding stays saved until the
            // logs show the deposit or another transaction has used its nonce (`Wallet::settle`).
            Err(e) if mined_revert(&e) && raw => {
                return Err(e.context(format!(
                    "deposit transaction {tx} reverted: its note stays saved, and the balance \
                     counts it if the deposit lands after all"
                )));
            }
            // The words find a deposit of theirs that lands after all.
            Err(e) if mined_revert(&e) => return Err(e),
            Err(e) => {
                let saved = if raw {
                    ": its note is saved, and the balance counts it once it does"
                } else {
                    ""
                };
                return Err(e.context(format!("deposit transaction {tx} may still land{saved}")));
            }
        };
        let (cm, shares) = crate::chain::deposit_in_receipt(&receipt, pool)?;
        if raw {
            self.state.add_note(NoteRecord {
                position: position_word(&listed.position),
                shares: shares.to_string(),
                cm,
                blind: Some(elements(&file.owner.blind)),
                sk: None,
                pending: None,
                source: "deposit".into(),
            });
            self.state.depositing.retain(|d| d.tx != tx);
            self.save()?;
        }
        // The saved logs reach the deposit's block (`Rpc::synced_head`).
        self.sync()
            .await
            .with_context(|| format!("deposit transaction {tx} landed"))?;
        Ok(
            json!({"txHash": tx, "commitment": U256::from_be_bytes(cm.0).to_string(),
            "shares": shares.to_string(), "hint": B256::from(file.deposit_hint.unwrap_or_default())}),
        )
    }

    pub async fn withdraw(
        &mut self,
        id: U256,
        shares: u128,
        recipient: Option<Address>,
        from_note: Option<NoteRef>,
        min_assets: Option<U256>,
        execute: bool,
    ) -> Result<Value> {
        ensure!(shares > 0, "withdraw a positive number of shares");
        let recipient = recipient.unwrap_or(self.signer.address());
        let view = self.sync().await?;
        let listed = view.listed(id)?;
        let quote = self.preview_redeem(id, U256::from(shares)).await?;
        let min = minimum(quote, min_assets, execute)?;
        let picked = self.pick_for_action(&view, id, shares, from_note)?;
        if !execute {
            return Ok(review(
                "withdraw",
                json!({"position": listed.json(&self.chain.config), "shares": shares.to_string(),
                    "fromNote":from_note.map(|n|n.to_string()),
                    "assets": quote.to_string(), "minAssets": min.to_string(), "recipient": recipient}),
            ));
        }
        let mut steps = Vec::new();
        let (view, inputs) = match picked {
            Some(inputs) => (view, inputs),
            None => self.inputs_for(view, id, shares, &mut steps).await?,
        };
        let quote = self.preview_redeem(id, U256::from(shares)).await?;
        ensure!(
            quote >= min,
            "the withdrawal now pays {quote}, less than the minimum {min}"
        );
        let out = self
            .spend(view, &inputs, recipient, shares, None, None, None, None)
            .await?;
        Ok(
            json!({"txHash": out.tx, "assets": quote.to_string(), "proveSeconds": out.seconds,
            "consolidations": steps}),
        )
    }

    /// A direct transact of `inputs`: `public_out` shares to `recipient`, output 0 to `to` or
    /// derived, the change to the account.
    #[allow(clippy::too_many_arguments)]
    async fn spend(
        &mut self,
        view: View,
        inputs: &[Owned],
        recipient: Address,
        public_out: u128,
        to: Option<(seal_core::hash::Digest, u128)>,
        payment: Option<(DerivedPayment, u128)>,
        op: Option<Op>,
        memo: Option<Vec<u8>>,
    ) -> Result<Spent> {
        self.spend_with(
            view, inputs, recipient, public_out, to, payment, op, memo, false,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn spend_with(
        &mut self,
        view: View,
        inputs: &[Owned],
        recipient: Address,
        public_out: u128,
        to: Option<(seal_core::hash::Digest, u128)>,
        payment: Option<(DerivedPayment, u128)>,
        op: Option<Op>,
        memo: Option<Vec<u8>>,
        refund: bool,
    ) -> Result<Spent> {
        let proved = self
            .prove_spend(
                view, inputs, recipient, public_out, to, payment, op, memo, refund,
            )
            .await?;
        let tx = self.submit(&proved.value).await?;
        self.sync().await?;
        Ok(Spent {
            tx,
            seconds: round(proved.seconds),
            t: proved.value,
        })
    }

    /// `spend_with`'s proof, not sent.
    #[allow(clippy::too_many_arguments)]
    async fn prove_spend(
        &mut self,
        view: View,
        inputs: &[Owned],
        recipient: Address,
        public_out: u128,
        to: Option<(seal_core::hash::Digest, u128)>,
        payment: Option<(DerivedPayment, u128)>,
        op: Option<Op>,
        memo: Option<Vec<u8>>,
        refund: bool,
    ) -> Result<Timed<Transacted>> {
        let max = inputs.iter().map(|n| n.index).max().context("no inputs")?;
        let (view, leaves) = if refund {
            let (root, n) = self.refund_root(&view, max).await?;
            view.check_root(root, n)?;
            (view, n)
        } else {
            self.committed(view, max + 1).await?
        };
        let mut ctx = self.ctx(&view);
        ctx.recipient = recipient.0.0;
        let req = self.request(
            &view, leaves, inputs, ctx, to, payment, public_out, refund, op, memo,
        )?;
        self.prove(&req)
    }

    /// Sends a proved payment. What only this account knows of it, its `sent` record and the
    /// payment file at `output`, is written durably once the transaction is signed and before it
    /// is broadcast: a broadcast or receipt that fails leaves both, the payment may still land,
    /// and a later sync records its transaction (`Wallet::settle`). Until then a new payment
    /// waits (`check_sending`).
    async fn send_payment(
        &mut self,
        proved: Timed<Transacted>,
        record: SentPayment,
        output: &Path,
    ) -> Result<Spent> {
        let t = proved.value;
        let (_, data) = pool_calldata(&t.proved, &t.ctx);
        // A simulation that reverts stops here, before anything is written.
        let signed = self.sign(self.chain.pool, data, U256::ZERO).await?;
        let (cm, tx) = (record.cm, signed.hash);
        write_new_private(
            output,
            &serde_json::to_vec_pretty(&self.payment_file(&record))?,
        )?;
        self.state.keep_sent(record);
        self.state.sending.retain(|s| s.cm != cm);
        self.state.sending.push(Sending {
            cm,
            tx,
            expiry: t.ctx.expiry,
            reverted: false,
        });
        self.after(&t, "change")?;
        self.save()?;
        match self.land(&signed).await {
            Ok(_) => {}
            // A receipt reports it mined and reverted. That is one RPC's answer, and a
            // reorganisation can still include the payment: its file and records stay, and
            // expire like any other's (`Wallet::settle`), but new payments no longer wait for it
            // (`check_sending`).
            Err(e) if mined_revert(&e) => {
                if let Some(s) = self.state.sending.iter_mut().find(|s| s.cm == cm) {
                    s.reverted = true;
                }
                self.save()?;
                return Err(e.context(format!(
                    "payment {} reverted, and new payments no longer wait for it. Its file {} and \
                     its record stay until a day after it expires at {} (unix time), in case it \
                     lands after all",
                    U256::from_be_bytes(cm.0),
                    output.display(),
                    t.ctx.expiry
                )));
            }
            Err(e) => {
                return Err(e.context(format!(
                    "payment {} is saved in {} and in this wallet, and its transaction {tx} may \
                     still land: `seal payment list` shows it. Do not pay again before it has \
                     landed or expired",
                    U256::from_be_bytes(cm.0),
                    output.display()
                )));
            }
        }
        if let Some(r) = self.state.sent.iter_mut().find(|s| s.cm == cm) {
            r.tx = Some(tx);
        }
        self.state.sending.retain(|s| s.cm != cm);
        self.save()?;
        self.sync()
            .await
            .with_context(|| format!("payment transaction {tx} landed"))?;
        Ok(Spent {
            tx,
            seconds: round(proved.seconds),
            t,
        })
    }

    /// Refuses a new payment while one this wallet sent has an outcome its command never saw: a
    /// rerun after a lost receipt must not prove and pay again blindly. A payment that may still
    /// land blocks until it lands or expires, unless a receipt reported it reverted; one that
    /// landed is reported once.
    fn check_sending(&mut self, view: &View) -> Result<()> {
        let now = view.head_time();
        for s in &self.state.sending {
            if !s.reverted && self.landed(s.cm).is_none() && now <= s.expiry {
                bail!(
                    "payment {} has not landed yet: its transaction {} can land until {} (unix \
                     time). `seal payment list` shows it. Pay again only once it has landed or \
                     expired",
                    U256::from_be_bytes(s.cm.0),
                    s.tx,
                    s.expiry
                );
            }
        }
        let landed: Vec<Sending> = self
            .state
            .sending
            .iter()
            .filter(|s| self.landed(s.cm).is_some())
            .cloned()
            .collect();
        if let Some(s) = landed.first() {
            self.state
                .sending
                .retain(|x| !landed.iter().any(|l| l.cm == x.cm));
            self.save()?;
            bail!(
                "payment {} landed in transaction {} although its command did not finish. \
                 `seal payment list` shows it. Run the command again to make another payment",
                U256::from_be_bytes(s.cm.0),
                s.tx
            );
        }
        Ok(())
    }

    /// The oldest committed root over the note at `index`, once it is old enough to refund.
    async fn refund_root(&mut self, view: &View, index: u32) -> Result<(B256, u32)> {
        let Some((root, n)) = view.first_root(index + 1) else {
            self.send(
                self.chain.pool,
                SealPool::commitRootCall {}.abi_encode(),
                U256::ZERO,
            )
            .await?;
            let view = self.sync().await?;
            bail!(
                "the pool's root over this payment was committed now: it can be reclaimed from {}",
                view.head_time() + REFUND_DELAY
            );
        };
        let time: U256 = self
            .chain
            .rpc
            .call(self.chain.pool, SealPool::rootTimeCall { root }, LATEST)
            .await?;
        let from = u64::try_from(time)
            .unwrap_or(u64::MAX)
            .saturating_add(REFUND_DELAY);
        ensure!(
            from <= view.head_time(),
            "this payment can be reclaimed from {from} (unix time); it is {} now",
            view.head_time()
        );
        Ok((root, n))
    }

    pub async fn consolidate_position(&mut self, id: U256, execute: bool) -> Result<Value> {
        let view = self.sync().await?;
        let notes = self.spendable(&view, id)?;
        let take = notes.len().min(8);
        ensure!(
            take >= 2,
            "position {} holds fewer than two notes",
            position_hex(id)
        );
        let total: u128 = notes[..take].iter().map(|n| n.shares).sum();
        if !execute {
            return Ok(review(
                "consolidate",
                json!({"position": position_hex(id), "notes": take, "shares": total.to_string()}),
            ));
        }
        let picked = notes[..take].to_vec();
        Ok(self.consolidate(view, &picked).await?.1)
    }

    pub async fn convert(
        &mut self,
        from: U256,
        to: U256,
        shares: u128,
        from_note: Option<NoteRef>,
        min_shares: Option<U256>,
        execute: bool,
    ) -> Result<Value> {
        ensure!(shares > 0, "convert a positive number of shares");
        let adapter = self
            .chain
            .config
            .pool()
            .convert_adapter
            .context("the deployment names no convertAdapter")?;
        ensure!(
            to == from ^ (U256::from(1) << 160),
            "a conversion goes to the same token's other mode"
        );
        let view = self.sync().await?;
        let source = view.listed(from)?;
        let destination = view.listed(to)?;
        let amount = self.preview_redeem(from, U256::from(shares)).await?;
        let quote = self
            .chain
            .rpc
            .call(
                self.chain.pool,
                SealPool::previewDepositCall {
                    token: Address::from(destination.position.token),
                    mode: U256::from(destination.position.mode),
                    amount,
                },
                LATEST,
            )
            .await?;
        let min = minimum(quote, min_shares, execute)?;
        let picked = self.pick_for_action(&view, from, shares, from_note)?;
        if !execute {
            return Ok(review(
                "convert",
                json!({"source": source.json(&self.chain.config),
                    "fromNote":from_note.map(|n|n.to_string()),
                    "destination": destination.json(&self.chain.config),
                    "shares": shares.to_string(), "assets": amount.to_string(),
                    "destinationShares": quote.to_string(), "minShares": min.to_string()}),
            ));
        }
        let account = *self.keys.words_account()?;
        let mut steps = Vec::new();
        let (view, inputs) = match picked {
            Some(inputs) => (view, inputs),
            None => self.inputs_for(view, from, shares, &mut steps).await?,
        };
        let max = inputs.iter().map(|n| n.index).max().expect("inputs");
        let (view, leaves) = self.committed(view, max + 1).await?;
        let nf0 = inputs[0].nf;
        let owner_pre = b256(&account.credit_owner(&nf0)?.pre());
        let mut ctx = self.ctx(&view);
        ctx.recipient = adapter.0.0;
        ctx.action_hash = action::convert_hash(ctx.chain_id, adapter, to, owner_pre).0;
        let req = self.request(
            &view,
            leaves,
            &inputs,
            ctx,
            None,
            None,
            shares,
            false,
            Some(Op::Conversion),
            None,
        )?;
        let proved = self.prove(&req)?;
        let t = &proved.value;
        let quote = self
            .chain
            .rpc
            .call(
                self.chain.pool,
                SealPool::previewDepositCall {
                    token: Address::from(destination.position.token),
                    mode: U256::from(destination.position.mode),
                    amount: self.preview_redeem(from, U256::from(shares)).await?,
                },
                LATEST,
            )
            .await?;
        ensure!(
            quote >= min,
            "the conversion now gets {quote} shares, fewer than the minimum {min}"
        );
        let call = ConvertAdapter::convertCall {
            proof: t.proved.proof.clone().into(),
            pv: pv_words(&t.proved.pv)?,
            relayer: Address::ZERO,
            fee: U256::ZERO,
            toPosition: to,
            ownerPrecommitment: owner_pre,
            memoHash: B256::from(t.ctx.memo_hash),
            hint: B256::from(t.ctx.hint),
            expiry: U256::from(t.ctx.expiry),
        };
        let tx = self.send(adapter, call.abi_encode(), U256::ZERO).await?;
        self.sync().await?;
        Ok(json!({"txHash": tx, "proveSeconds": round(proved.seconds), "consolidations": steps}))
    }

    // ---------------------------------------------------------------- payments

    /// Pays a SEAL address: a reclaimable pending note to its key (§1.7), or with `direct` a
    /// final ordinary note to its precommitment (§1.4). Either memo is sealed to its viewing key.
    pub async fn payment_send(
        &mut self,
        id: U256,
        shares: u128,
        recipient: &str,
        output: &Path,
        direct: bool,
        execute: bool,
    ) -> Result<Value> {
        let SealAddress {
            pk: recipient_pk,
            viewing_key: ek,
        } = parse_payment_address(recipient)?;
        ensure!(shares > 0, "pay a positive number of shares");
        let view = self.sync().await?;
        let listed = view.listed(id)?;
        if !execute {
            self.pick(&view, id, shares)?;
            return Ok(review(
                "payment_send",
                json!({"position": listed.json(&self.chain.config), "shares": shares.to_string(),
                    "kind": if direct { "direct" } else { "reclaimable" },
                    "recipientPk": b256(&recipient_pk)}),
            ));
        }
        self.check_sending(&view)?;
        if direct {
            return self
                .pay_direct(view, id, shares, recipient_pk, &ek, output)
                .await;
        }
        ensure!(!output.exists(), "{} exists", output.display());
        let account = *self.keys.words_account()?;
        let mut steps = Vec::new();
        let (view, inputs) = self.inputs_for(view, id, shares, &mut steps).await?;
        let p = account.payment(&inputs[0].nf, recipient_pk, listed.position.asset(), shares)?;
        // The memo carries the note's refund key and rho, so the receiver claims it with its own
        // key and no payment file (role 5).
        let memo = memo::seal(
            &ek,
            &SealedNote {
                scope: scope_of(self.chain.chain_id(), &self.pool_bytes()),
                position: listed.position.word(),
                value: shares,
                pre: digest_word(&p.pre()),
                pending: Some(memo::PendingSecret {
                    refund_pk: digest_word(&p.refund_pk),
                    rho: p.rho.map(|x| x.as_canonical_u32()),
                }),
                blind: None,
            },
        )?;
        let proved = self
            .prove_spend(
                view,
                &inputs,
                Address::ZERO,
                0,
                None,
                Some((DerivedPayment::Pending(recipient_pk), shares)),
                None,
                Some(memo.clone()),
                false,
            )
            .await?;
        let sent = proved.value.payment.as_ref().context("the payment note")?;
        let record = SentPayment {
            kind: "pending".into(),
            position: position_word(&listed.position),
            shares: shares.to_string(),
            cm: b256(&sent.cm().expect("note")),
            pending: sent.pending.as_ref().map(pending_record),
            precommitment: None,
            blind: None,
            link_sk: None,
            memo: Some(hex::encode(&memo)),
            tx: None,
        };
        let cm = record.cm;
        let out = self.send_payment(proved, record, output).await?;
        Ok(
            json!({"txHash": out.tx, "commitment": U256::from_be_bytes(cm.0).to_string(),
            "file": output, "proveSeconds": out.seconds, "consolidations": steps}),
        )
    }

    pub async fn payment_link(
        &mut self,
        id: U256,
        shares: u128,
        output: &Path,
        execute: bool,
    ) -> Result<Value> {
        ensure!(shares > 0, "pay a positive number of shares");
        let view = self.sync().await?;
        let listed = view.listed(id)?;
        if !execute {
            self.pick(&view, id, shares)?;
            return Ok(review(
                "payment_link",
                json!({"position": listed.json(&self.chain.config), "shares": shares.to_string()}),
            ));
        }
        ensure!(!output.exists(), "{} exists", output.display());
        self.keys.words_account()?;
        self.check_sending(&view)?;
        let mut steps = Vec::new();
        let (view, inputs) = self.inputs_for(view, id, shares, &mut steps).await?;
        let proved = self
            .prove_spend(
                view,
                &inputs,
                Address::ZERO,
                0,
                None,
                Some((DerivedPayment::Link, shares)),
                None,
                None,
                false,
            )
            .await?;
        let link = proved.value.link.as_ref().context("the link's note")?;
        let record = SentPayment {
            kind: "link".into(),
            position: position_word(&listed.position),
            shares: shares.to_string(),
            cm: b256(&link.cm().expect("note")),
            pending: link.pending.as_ref().map(pending_record),
            precommitment: None,
            blind: None,
            link_sk: Some(elements(&link.sk)),
            memo: None,
            tx: None,
        };
        let cm = record.cm;
        let out = self.send_payment(proved, record, output).await?;
        Ok(
            json!({"txHash": out.tx, "commitment": U256::from_be_bytes(cm.0).to_string(),
            "file": output, "proveSeconds": out.seconds, "consolidations": steps}),
        )
    }

    /// A final ordinary note to `out(TAG_PRE ‖ pk ‖ blind)` with the SEAL address's `pk` and a blind
    /// drawn for this payment, so equal payments to one address get unrelated commitments. Its
    /// role-6 memo, sealed to the address's viewing key, carries the blind: the receiver finds it in
    /// the memo store and spends it with no claim. The sender knows the opening, not the nullifier.
    async fn pay_direct(
        &mut self,
        view: View,
        id: U256,
        shares: u128,
        recipient_pk: seal_core::hash::Digest,
        ek: &PublicKey,
        output: &Path,
    ) -> Result<Value> {
        let listed = view.listed(id)?;
        ensure!(!output.exists(), "{} exists", output.display());
        let blind = memo::random_blind();
        let pre = Owner {
            pk: recipient_pk,
            blind: canonical(blind)?,
        }
        .pre();
        let memo = Some(memo::seal(
            ek,
            &SealedNote {
                scope: scope_of(self.chain.chain_id(), &self.pool_bytes()),
                position: listed.position.word(),
                value: shares,
                pre: digest_word(&pre),
                pending: None,
                blind: Some(blind),
            },
        )?);
        let mut steps = Vec::new();
        let (view, inputs) = self.inputs_for(view, id, shares, &mut steps).await?;
        let proved = self
            .prove_spend(
                view,
                &inputs,
                Address::ZERO,
                0,
                Some((pre, shares)),
                None,
                None,
                memo.clone(),
                false,
            )
            .await?;
        let cm = output_cm(&proved.value.proved, 0);
        let record = SentPayment {
            kind: "direct".into(),
            position: position_word(&listed.position),
            shares: shares.to_string(),
            cm: b256(&cm),
            pending: None,
            precommitment: Some(b256(&pre)),
            blind: Some(blind),
            link_sk: None,
            memo: memo.map(hex::encode),
            tx: None,
        };
        let out = self.send_payment(proved, record, output).await?;
        Ok(
            json!({"txHash": out.tx, "commitment": dec(&cm), "file": output,
            "proveSeconds": out.seconds, "consolidations": steps}),
        )
    }

    /// A precommitment another account pays a direct note or an RFQ leg to.
    pub fn precommitment(&mut self, purpose: &str, position: Option<U256>) -> Result<Value> {
        let account = *self.keys.words_account()?;
        let q = random_bytes::<DEPOSIT_NONCE_BYTES>();
        let pre = b256(&account.request_owner(&q)?.pre());
        self.state.requests.push(Request {
            nonce: hex::encode(q),
            pre,
            purpose: purpose.into(),
            position: position.map(|p| B256::from(p.to_be_bytes::<32>())),
            until: None,
        });
        self.save()?;
        let mut out = json!({"precommitment": U256::from_be_bytes(pre.0).to_string(),
            "precommitmentHex": pre});
        if let crate::wallet::Keys::Words { viewing, .. } = &self.keys {
            out["viewingKey"] = json!(format!("0x{}", hex::encode(viewing.public().as_bytes())));
        }
        Ok(out)
    }

    /// The blinding of a precommitment this account handed out (an RFQ leg's).
    fn request_blind(&self, pre: B256) -> Result<[u32; 7]> {
        let account = self.keys.words_account()?;
        let r = self
            .state
            .requests
            .iter()
            .find(|r| r.pre == pre)
            .context("the precommitment is not one this account handed out")?;
        let q: [u8; DEPOSIT_NONCE_BYTES] = hex::decode(&r.nonce)?
            .try_into()
            .map_err(|_| anyhow!("a stored request nonce"))?;
        Ok(elements(&account.request_owner(&q)?.blind))
    }

    /// Reconstructs an ordinary note paid to this account's key: with the `blind` its sender drew (a
    /// direct payment, role 6), or to a precommitment the account handed out.
    fn direct_record(
        &self,
        id: U256,
        shares: u128,
        pre: B256,
        blind: Option<[u32; 7]>,
        source: &str,
    ) -> Result<NoteRecord> {
        let blind = match blind {
            Some(b) => b,
            None => self.request_blind(pre)?,
        };
        let pos = crate::chain::position_of(id)?;
        let file = NoteFile {
            sk: self.keys.sk(),
            owner: Owner {
                pk: self.keys.pk(),
                blind: canonical(blind)?,
            },
            note: Some((pos, shares)),
            pending: None,
            deposit_hint: None,
        };
        ensure!(
            b256(&file.pre()) == pre,
            "the precommitment is not this account's"
        );
        Ok(NoteRecord {
            position: position_word(&pos),
            shares: shares.to_string(),
            cm: b256(&file.cm().expect("note")),
            blind: Some(blind),
            sk: None,
            pending: None,
            source: source.into(),
        })
    }

    fn expected_payment(&self, payment: RfqPayment) -> Result<NoteRecord> {
        let RfqPayment {
            position,
            shares,
            precommitment,
        } = payment;
        ensure!(shares > 0, "the expected payment is zero");
        ensure!(
            self.state.requests.iter().any(|r| {
                r.pre == precommitment
                    && r.purpose == "rfq"
                    && r.position == Some(B256::from(position))
            }),
            "expected an RFQ precommitment issued for the receiving position"
        );
        self.direct_record(position, shares, precommitment, None, "rfq")
    }

    pub async fn rfq_receive(&mut self, id: U256, shares: u128, pre: &str) -> Result<Value> {
        let pre = B256::from(parse_uint_word(pre)?);
        let record = self.direct_record(id, shares, pre, None, "rfq")?;
        self.state.add_note(record.clone());
        self.save()?;
        let view = self.sync().await?;
        let on_chain = view.index_of(&digest(record.cm)?).is_some();
        Ok(json!({"commitment": U256::from_be_bytes(record.cm.0).to_string(), "onChain": on_chain}))
    }

    fn payment_file(&self, r: &SentPayment) -> Value {
        let mut f = json!({"format": PAYMENT_FORMAT, "stack": "hash-based",
            "chainId": self.chain.chain_id(), "pool": self.chain.pool, "kind": r.kind,
            "position": r.position, "shares": r.shares, "commitment": r.cm});
        if let Some(p) = &r.pending {
            f["pending"] = json!(p);
        }
        if let Some(sk) = &r.link_sk {
            f["linkSk"] = json!(sk);
        }
        if let Some(pre) = &r.precommitment {
            f["precommitment"] = json!(pre);
        }
        if let Some(blind) = &r.blind {
            f["blind"] = json!(blind);
        }
        if let Some(m) = &r.memo {
            f["memo"] = json!(format!("0x{m}"));
        }
        f
    }

    pub async fn payment_import(&mut self, path: &Path, role: &str) -> Result<Value> {
        let text = read_limited(path, 4 << 20)?;
        let file: Value = serde_json::from_str(&text).context("not a JSON file")?;
        if role == "fee" {
            return self.import_fees(&file).await;
        }
        ensure!(
            file["format"] == PAYMENT_FORMAT && file["stack"] == "hash-based",
            "not a payment file of this pool"
        );
        ensure!(
            file["chainId"] == self.chain.chain_id()
                && file["pool"].as_str().map(str::to_lowercase)
                    == Some(self.chain.pool.to_string().to_lowercase()),
            "the payment belongs to another pool"
        );
        let id = U256::from_be_bytes(field::<B256>(&file, "position")?.0);
        let pos = crate::chain::position_of(id)?;
        let shares: u128 = field::<String>(&file, "shares")?.parse()?;
        let cm: B256 = field(&file, "commitment")?;
        let kind: String = field(&file, "kind")?;
        let (record, pre) = match kind.as_str() {
            "direct" => {
                let pre: B256 = field(&file, "precommitment")?;
                let blind = if file["blind"].is_null() {
                    None
                } else {
                    Some(field::<[u32; 7]>(&file, "blind")?)
                };
                let r = self.direct_record(id, shares, pre, blind, "direct")?;
                ensure!(r.cm == cm, "the payment's commitment does not match");
                (r, pre.0)
            }
            "pending" | "link" => {
                let pending: crate::store::PendingRecord = field(&file, "pending")?;
                let sk = if kind == "link" {
                    Some(field::<[u32; 8]>(&file, "linkSk")?)
                } else {
                    None
                };
                let key = match sk {
                    Some(s) => canonical(s)?,
                    None => self.keys.sk(),
                };
                let open = opening(&pending)?;
                ensure!(
                    open.recipient_pk == pk(&key),
                    "the payment is addressed to another account"
                );
                let cm_got = b256(&seal_core::note::commitment(
                    &open.pre(),
                    &pos.asset(),
                    shares,
                ));
                ensure!(cm_got == cm, "the payment's commitment does not match");
                let record = NoteRecord {
                    position: position_word(&pos),
                    shares: shares.to_string(),
                    cm,
                    blind: None,
                    sk,
                    pending: Some(pending),
                    source: if kind == "link" { "link" } else { "received" }.into(),
                };
                (record, digest_word(&open.pre()))
            }
            other => bail!("unknown payment kind {other}"),
        };
        if let crate::wallet::Keys::Words { viewing, .. } = &self.keys
            && !file["memo"].is_null()
        {
            let expected = SealedNote {
                scope: scope_of(self.chain.chain_id(), &self.pool_bytes()),
                position: pos.word(),
                value: shares,
                pre,
                pending: record.pending.as_ref().map(|p| memo::PendingSecret {
                    refund_pk: p.refund_pk.0,
                    rho: p.rho,
                }),
                blind: record.blind,
            };
            ensure!(
                file["memo"]
                    .as_str()
                    .is_some_and(|m| memo::matches_payment(viewing, m, &expected)),
                "the payment's memo does not open to this note"
            );
        }
        self.state.add_note(record.clone());
        self.save()?;
        let view = self.sync().await?;
        let on_chain = view.index_of(&digest(record.cm)?).is_some();
        Ok(
            json!({"commitment": U256::from_be_bytes(record.cm.0).to_string(),
            "shares": record.shares, "position": position_hex(id), "onChain": on_chain}),
        )
    }

    /// A fee ledger: `{"notes": [{"position", "shares", "blind": [7 elements]}]}`, notes of the
    /// raw spending key at precommitments `out(TAG_PRE ‖ pk ‖ blind)`.
    async fn import_fees(&mut self, file: &Value) -> Result<Value> {
        let rows = file["notes"]
            .as_array()
            .or(file.as_array())
            .context("a fee ledger lists notes")?;
        let sk = self.keys.sk();
        let mut added = 0;
        for row in rows {
            let id = crate::wallet::parse_position(
                row["position"].as_str().context("a fee note's position")?,
            )?;
            let pos = crate::chain::position_of(id)?;
            let shares: u128 = row["shares"]
                .as_str()
                .context("a fee note's shares")?
                .parse()?;
            let blind: [u32; 7] =
                serde_json::from_value(row["blind"].clone()).context("a fee note's blind")?;
            let file = NoteFile {
                sk,
                owner: Owner {
                    pk: pk(&sk),
                    blind: canonical(blind)?,
                },
                note: Some((pos, shares)),
                pending: None,
                deposit_hint: None,
            };
            let before = self.state.notes.len();
            self.state.add_note(NoteRecord {
                position: position_word(&pos),
                shares: shares.to_string(),
                cm: b256(&file.cm().expect("note")),
                blind: Some(blind),
                sk: None,
                pending: None,
                source: "fee".into(),
            });
            added += self.state.notes.len() - before;
        }
        self.save()?;
        let view = self.sync().await?;
        let held = self
            .notes(&view)?
            .iter()
            .filter(|n| n.source == "fee" && !n.spent)
            .count();
        Ok(json!({"imported": added, "unspent": held}))
    }

    /// Payments received and sent. A sent payment not on chain is `unconfirmed` while it may
    /// still land, with its transaction where this wallet sent it, `expired` once it cannot, and
    /// `reverted` once a receipt reported its transaction reverted.
    pub async fn payment_list(&mut self) -> Result<Value> {
        let view = self.sync().await?;
        let notes = self.notes(&view)?;
        let mut out: Vec<Value> = notes
            .iter()
            .filter(|n| n.kind != Kind::Note)
            .map(payment_json)
            .collect();
        let now = view.head_time();
        for s in &self.state.sent {
            let landed = self.landed(s.cm).is_some();
            if landed && s.pending.is_some() {
                // Listed above, from its leaves.
                continue;
            }
            let mut row = json!({"direction": "outgoing", "kind": s.kind,
                "commitment": U256::from_be_bytes(s.cm.0).to_string(),
                "position": s.position, "shares": s.shares, "status": "final"});
            if !landed {
                let sending = self.state.sending.iter().find(|x| x.cm == s.cm);
                row["status"] = json!(match sending {
                    Some(x) if x.reverted => "reverted",
                    Some(x) if now > x.expiry => "expired",
                    _ => "unconfirmed",
                });
                if let Some(x) = sending {
                    row["txHash"] = json!(x.tx);
                    row["expiresAt"] = json!(x.expiry);
                }
            }
            if let Some(tx) = s.tx {
                row["txHash"] = json!(tx);
            }
            out.push(row);
        }
        // Reported here, a payment that landed after its command failed no longer holds back the
        // next one (`check_sending`).
        let before = self.state.sending.len();
        let sending = std::mem::take(&mut self.state.sending);
        self.state.sending = sending
            .into_iter()
            .filter(|s| self.landed(s.cm).is_none())
            .collect();
        if self.state.sending.len() != before {
            self.save()?;
        }
        Ok(json!(out))
    }

    pub fn payment_export(&self, cm: &str, output: &Path) -> Result<Value> {
        let cm = B256::from(parse_uint_word(cm)?);
        let r = self
            .state
            .sent
            .iter()
            .find(|s| s.cm == cm)
            .context("this account sent no such payment")?;
        write_new_private(output, &serde_json::to_vec_pretty(&self.payment_file(r))?)?;
        Ok(json!({"file": output}))
    }

    /// Claims a received payment, or reclaims one the account sent, into an ordinary note.
    pub async fn claim(&mut self, cm: &str, refund: bool, execute: bool) -> Result<Value> {
        let cm = parse_digest(cm)?;
        let view = self.sync().await?;
        if view.index_of(&cm).is_none()
            && let Some(s) = self.state.sending.iter().find(|s| s.cm == b256(&cm))
        {
            ensure!(
                !s.reverted,
                "payment {} is not on chain: a receipt reported its transaction {} reverted",
                dec(&cm),
                s.tx
            );
            bail!(
                "payment {} is not on chain: its transaction {} can land until {} (unix time)",
                dec(&cm),
                s.tx,
                s.expiry
            );
        }
        let note = self.held(&view, &cm)?;
        ensure!(!note.spent, "the payment is spent");
        ensure!(
            !self.reserved(&view).contains(&note.nf),
            "an action in progress holds this payment. Check its status before trying again"
        );
        let want = if refund {
            Kind::Refundable
        } else {
            Kind::Claimable
        };
        ensure!(
            note.kind == want,
            "this account may not {} payment {}",
            if refund { "reclaim" } else { "claim" },
            dec(&cm)
        );
        if !execute {
            return Ok(review(
                if refund {
                    "payment_reclaim"
                } else {
                    "payment_claim"
                },
                json!({"position": position_hex(note.id), "shares": note.shares.to_string()}),
            ));
        }
        self.claim_note(view, &note, refund).await
    }

    /// Spends one received or sent payment, at its own leaf, into a note of the account.
    async fn claim_note(&mut self, view: View, note: &Owned, refund: bool) -> Result<Value> {
        let op = if refund { None } else { Some(Op::Split) };
        let out = self
            .spend_with(
                view,
                std::slice::from_ref(note),
                Address::ZERO,
                0,
                None,
                None,
                op,
                None,
                refund,
            )
            .await?;
        Ok(json!({"txHash": out.tx, "shares": note.shares.to_string(),
            "commitment": dec(&output_cm(&out.t.proved, 1)), "proveSeconds": out.seconds}))
    }

    // ------------------------------------------------------------------ intents

    fn intent_adapter(&self) -> Result<Address> {
        self.chain
            .config
            .pool()
            .intent_adapter
            .context("the deployment names no intentAdapter")
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn intent_create(
        &mut self,
        sell: U256,
        buy: U256,
        shares: u128,
        start_amount: u128,
        floor_amount: Option<u128>,
        delay: u64,
        duration: u64,
        hold: u64,
        execute: bool,
    ) -> Result<Value> {
        let adapter = self.intent_adapter()?;
        let floor = floor_amount.unwrap_or(start_amount);
        ensure!(
            floor > 0 && floor <= start_amount,
            "the floor must be positive and at most the start amount"
        );
        ensure!(sell != buy, "sell and buy one position");
        let view = self.sync().await?;
        let sell_listed = view.listed(sell)?;
        view.listed(buy)?;
        let start = view.head_time() + delay;
        let end = start + duration;
        let expires = end + hold;
        if !execute {
            self.pick(&view, sell, shares)?;
            return Ok(review(
                "intent_create",
                json!({"sell": sell_listed.json(&self.chain.config), "buy": position_hex(buy),
                    "shares": shares.to_string(), "startAmount": start_amount.to_string(),
                    "floorAmount": floor.to_string(), "auctionStart": start, "auctionEnd": end,
                    "expiresAt": expires}),
            ));
        }
        let account = *self.keys.words_account()?;
        let mut steps = Vec::new();
        let (view, inputs) = self.inputs_for(view, sell, shares, &mut steps).await?;
        let max = inputs.iter().map(|n| n.index).max().expect("inputs");
        let (view, leaves) = self.committed(view, max + 1).await?;
        let receive = b256(&account.credit_owner(&inputs[0].nf)?.pre());
        let terms = IntentTerms {
            sellPosition: sell,
            sellShares: shares,
            buyPosition: buy,
            startAmount: start_amount,
            endAmount: floor,
            auctionStart: start,
            auctionEnd: end,
            expiresAt: expires,
            receivePrecommitment: receive,
            nonce: B256::from(random_bytes::<32>()),
        };
        let mut ctx = self.ctx(&view);
        let id = action::intent_hash(ctx.chain_id, adapter, &terms);
        ctx.recipient = adapter.0.0;
        ctx.action_hash = id.0;
        ctx.expiry = expires;
        let req = self.request(
            &view,
            leaves,
            &inputs,
            ctx,
            None,
            None,
            shares,
            false,
            Some(Op::Intent),
            None,
        )?;
        let proved = self.prove(&req)?;
        let t = &proved.value;
        let intent = Intent {
            terms,
            proof: t.proved.proof.clone().into(),
            pv: pv_words(&t.proved.pv)?,
            memoHash: B256::from(t.ctx.memo_hash),
            hint: B256::from(t.ctx.hint),
        };
        let json_intent = intent_json(&intent);
        self.state.intents.push(IntentRecord {
            id,
            adapter,
            intent: json_intent.clone(),
            nullifiers: vec![b256(&input_nf(&t.proved, 0)), b256(&input_nf(&t.proved, 1))],
            receive_pre: receive,
            expires_at: expires,
            cancelled: None,
        });
        self.after(t, "change")?;
        self.save()?;
        Ok(
            json!({"id": id, "intent": json_intent, "expiresAt": expires,
            "proveSeconds": round(proved.seconds), "consolidations": steps}),
        )
    }

    pub async fn intent_list(&mut self) -> Result<Value> {
        let view = self.sync().await?;
        Ok(Value::Array(self.intent_rows(&view)))
    }

    pub fn intent_rows(&self, view: &View) -> Vec<Value> {
        let now = view.head_time();
        self.state
            .intents
            .iter()
            .map(|i| {
                let spent = i
                    .nullifiers
                    .first()
                    .and_then(|n| digest(*n).ok())
                    .is_some_and(|n| view.spent.contains(&n));
                let status = match (i.cancelled, spent, i.expires_at < now) {
                    (Some(B256::ZERO), false, _) => "cancelling",
                    (Some(_), _, _) => "cancelled",
                    (None, true, _) => "filled",
                    (None, false, true) => "expired",
                    (None, false, false) => "open",
                };
                json!({"id": i.id, "status": status, "expiresAt": i.expires_at,
                    "terms": i.intent["terms"]})
            })
            .collect()
    }

    pub fn intent_export(&self, id: B256, output: &Path) -> Result<Value> {
        let i = self
            .state
            .intents
            .iter()
            .find(|i| i.id == id)
            .context("no such intent")?;
        let file = json!({"format": INTENT_FORMAT, "chainId": self.chain.chain_id(),
            "pool": self.chain.pool, "adapter": i.adapter, "id": i.id, "intent": i.intent});
        write_new_private(output, &serde_json::to_vec_pretty(&file)?)?;
        Ok(json!({"file": output}))
    }

    /// Cancels an intent by spending one of its notes in a transfer to the account.
    pub async fn intent_cancel(&mut self, id: B256, execute: bool) -> Result<Value> {
        let view = self.sync().await?;
        let k = self
            .state
            .intents
            .iter()
            .position(|i| i.id == id)
            .context("no such intent")?;
        let nfs: Vec<_> = self.state.intents[k]
            .nullifiers
            .iter()
            .filter_map(|n| digest(*n).ok())
            .collect();
        let note = self
            .notes(&view)?
            .into_iter()
            .find(|n| nfs.contains(&n.nf) && !n.spent)
            .context("the intent's notes are spent: it was filled or cancelled")?;
        if !execute {
            return Ok(review(
                "intent_cancel",
                json!({"id": id, "spends": dec(&note.cm)}),
            ));
        }
        self.state.intents[k].cancelled = Some(B256::ZERO);
        let out = self
            .spend(
                view,
                std::slice::from_ref(&note),
                Address::ZERO,
                0,
                None,
                None,
                None,
                None,
            )
            .await;
        let out = match out {
            Ok(out) => out,
            Err(e) => {
                self.state.intents[k].cancelled = None;
                self.save()?;
                return Err(e);
            }
        };
        self.state.intents[k].cancelled = Some(out.tx);
        self.save()?;
        Ok(json!({"txHash": out.tx, "proveSeconds": out.seconds}))
    }

    // ---------------------------------------------------------------------- RFQ

    #[allow(clippy::too_many_arguments)]
    pub async fn rfq_leg(
        &mut self,
        id: U256,
        shares: u128,
        to_pre: &str,
        trade_hash: B256,
        adapter: Address,
        deadline: u64,
        notes: Option<&str>,
        reviewed: Option<&[NoteRef]>,
        counterparty_root: Option<B256>,
        receive: Option<RfqPayment>,
    ) -> Result<Value> {
        let pre = parse_digest(to_pre)?;
        if let Some(known) = self.chain.config.pool().rfq_adapter {
            ensure!(adapter == known, "the deployment's rfqAdapter is {known}");
        }
        let view = self.sync().await?;
        view.listed(id)?;
        let incoming = receive
            .map(|payment| {
                view.listed(payment.position)?;
                self.expected_payment(payment)
            })
            .transpose()?;
        ensure!(deadline > view.head_time(), "the deadline has passed");
        let inputs = match (notes, reviewed) {
            (None, Some(selected)) => self.quote_inputs(&view, id, shares, selected)?,
            (Some(_), Some(_)) => bail!("choose one source of RFQ inputs"),
            (Some(list), None) => {
                let cms: Vec<_> = list
                    .split(',')
                    .filter(|s| !s.trim().is_empty())
                    .map(parse_digest)
                    .collect::<Result<_>>()?;
                ensure!(
                    (1..=2).contains(&cms.len()),
                    "a leg spends one or two notes"
                );
                self.named(&view, id, &cms)?
            }
            (None, None) => self
                .pick(&view, id, shares)?
                .context("no two notes hold the leg's shares: consolidate first")?,
        };
        let max = inputs.iter().map(|n| n.index).max().expect("inputs");
        // `RfqAdapter.settle` runs the maker's leg before the taker's, and the maker's outputs
        // move the tree. A counterparty leg proved against the current, uncommitted root is only
        // accepted after that if this leg names the same root, which it commits inline.
        let (view, leaves) = match counterparty_root {
            Some(root) => match view.leaves_under(root)? {
                Some(n) if n > max => (view, n),
                // Only a committed root holds fewer leaves than the tree: it stays accepted.
                Some(_) => self.committed(view, max + 1).await?,
                None => bail!(
                    "the counterparty's root {root} is neither committed nor the pool's current root"
                ),
            },
            None => self.committed(view, max + 1).await?,
        };
        let mut ctx = self.ctx(&view);
        ctx.recipient = adapter.0.0;
        ctx.action_hash = trade_hash.0;
        ctx.expiry = deadline;
        let req = self.request(
            &view,
            leaves,
            &inputs,
            ctx,
            Some((pre, shares)),
            None,
            0,
            false,
            Some(Op::Rfq),
            None,
        )?;
        let proved = self.prove(&req)?;
        let t = &proved.value;
        let leg = RfqLeg {
            proof: t.proved.proof.clone().into(),
            pv: pv_words(&t.proved.pv)?,
            relayer: Address::ZERO,
            fee: U256::ZERO,
            memoHash: B256::from(t.ctx.memo_hash),
            hint: B256::from(t.ctx.hint),
        };
        let reserved: Vec<B256> = inputs.iter().map(|n| b256(&n.nf)).collect();
        // The process may exit as soon as the caller has the leg. Save the opening with
        // the reservation. Wallet sync counts it only if it appears in the pool.
        let receives = incoming.map(|record| {
            let cm = record.cm;
            self.state.add_note(record);
            cm
        });
        self.state.legs.push(LegRecord {
            trade_hash,
            deadline,
            nullifiers: reserved.clone(),
            receives,
        });
        self.after(t, "change")?;
        self.save()?;
        let change = t.change.note.map(|(_, s)| s).unwrap_or_default();
        let change_rows = if change > 0 {
            vec![json!({"commitment": dec(&output_cm(&t.proved, 1)), "shares": change.to_string()})]
        } else {
            vec![]
        };
        Ok(json!({
            "leg": leg_json(&leg),
            "data": format!("0x{}", hex::encode(leg.abi_encode())),
            "proof": format!("0x{}", hex::encode(&t.proved.proof)),
            "reserved": reserved.iter().map(|n| U256::from_be_bytes(n.0).to_string()).collect::<Vec<_>>(),
            "note": dec(&output_cm(&t.proved, 0)),
            "receives": receives.map(|cm| U256::from_be_bytes(cm.0).to_string()),
            "spent": inputs.iter().map(|n| dec(&n.cm)).collect::<Vec<_>>(),
            "change": change_rows,
            "proveSeconds": round(proved.seconds),
        }))
    }

    // ------------------------------------------------------------- withdraw all

    /// Withdraws every spendable note of `id` to `recipient`, consolidating first.
    async fn drain(&mut self, id: U256, recipient: Address) -> Result<Option<Value>> {
        let mut view = self.sync().await?;
        let mut steps = Vec::new();
        loop {
            let notes = self.spendable(&view, id)?;
            if notes.is_empty() {
                return Ok(None);
            }
            if notes.len() <= 2 {
                let total: u128 = notes.iter().map(|n| n.shares).sum();
                let out = self
                    .spend(view, &notes, recipient, total, None, None, None, None)
                    .await?;
                return Ok(Some(
                    json!({"position": position_hex(id), "notes": notes.len(),
                    "shares": total.to_string(), "txHash": out.tx, "proveSeconds": out.seconds,
                    "consolidations": steps}),
                ));
            }
            let take = notes.len().min(8);
            let (next, step) = self.consolidate(view, &notes[..take]).await?;
            steps.push(step);
            view = next;
        }
    }

    /// Withdraws each position of `ids` to `recipient` (`drain`), or with `dry_run` says what it
    /// holds. A position whose consolidation or withdrawal reverts is returned with the reason
    /// and the others go on. Any other failure stops, above all a transaction whose outcome the
    /// RPC lost: only a reverted simulation or a canonical failed receipt says nothing landed.
    async fn drain_each(
        &mut self,
        recipient: Address,
        ids: &[U256],
        dry_run: bool,
    ) -> Result<(Vec<Value>, BTreeMap<U256, String>)> {
        let view = self.sync().await?;
        let notes = self.notes(&view)?;
        let reserved = self.reserved(&view);
        let mut ids = ids.to_vec();
        ids.dedup();
        let mut claims = Vec::new();
        let mut failed = BTreeMap::new();
        for id in ids {
            let held: Vec<&Owned> = notes
                .iter()
                .filter(|n| {
                    n.id == id
                        && n.kind == Kind::Note
                        && !n.spent
                        && n.shares > 0
                        && !reserved.contains(&n.nf)
                })
                .collect();
            if held.is_empty() {
                continue;
            }
            if dry_run {
                let total: u128 = held.iter().map(|n| n.shares).sum();
                claims.push(json!({"position": position_hex(id), "notes": held.len(),
                    "shares": total.to_string()}));
                continue;
            }
            match self.drain(id, recipient).await {
                Ok(Some(c)) => claims.push(c),
                Ok(None) => {}
                Err(e) if e.downcast_ref::<TransactionReverted>().is_some() => {
                    failed.insert(id, format!("{e:#}"));
                }
                Err(e) => return Err(e),
            }
        }
        Ok((claims, failed))
    }

    pub async fn fees_claim(
        &mut self,
        recipient: Address,
        positions: &[U256],
        dry_run: bool,
    ) -> Result<Value> {
        let ids: Vec<U256> = if positions.is_empty() {
            self.sync().await?.positions.iter().map(|l| l.id).collect()
        } else {
            positions.to_vec()
        };
        let (claims, failed) = self.drain_each(recipient, &ids, dry_run).await?;
        if !failed.is_empty() {
            // An error, so that a caller such as the relayer tries again; the other positions
            // were withdrawn.
            let reasons: Vec<String> = failed
                .iter()
                .map(|(id, reason)| format!("{}: {reason}", position_hex(*id)))
                .collect();
            bail!(
                "{} of {} positions were withdrawn; not withdrawn: {}",
                claims.len(),
                claims.len() + failed.len(),
                reasons.join("; ")
            );
        }
        Ok(json!({"recipient": recipient, "dryRun": dry_run, "claims": claims}))
    }

    /// Withdraws everything the account can to `to`: each position's notes first, then each
    /// received payment, claimed at its own leaf and withdrawn with its position. A position or
    /// payment whose transaction reverts is listed under `remaining` with the reason, and the
    /// exit goes on (docs/guides/RECOVERY.md); a transaction whose outcome is unknown stops it.
    /// A payment in ETH worth less than the least gas a claim uses is left where it is.
    pub async fn exit(&mut self, to: Address, dry_run: bool) -> Result<Value> {
        let view = self.sync().await?;
        let positions: Vec<U256> = view.positions.iter().map(|l| l.id).collect();
        let (mut claims, mut failed) = self.drain_each(to, &positions, dry_run).await?;
        let view = self.sync().await?;
        let reserved = self.reserved(&view);
        let payments: Vec<Owned> = self
            .notes(&view)?
            .into_iter()
            .filter(|n| {
                n.kind == Kind::Claimable && !n.spent && n.shares > 0 && !reserved.contains(&n.nf)
            })
            .collect();
        let mut skipped: BTreeMap<u32, String> = BTreeMap::new();
        let mut gas_floor = None;
        let mut claimed = Vec::new();
        let mut credited = Vec::new();
        for n in &payments {
            if Address::from(view.listed(n.id)?.position.token) == Address::ZERO {
                if gas_floor.is_none() {
                    let price: U256 = self.chain.rpc.request("eth_gasPrice", json!([])).await?;
                    gas_floor = Some(price.saturating_mul(U256::from(CLAIM_GAS_FLOOR)));
                }
                let worth = self.preview_redeem(n.id, U256::from(n.shares)).await?;
                if gas_floor.is_some_and(|floor| worth < floor) {
                    skipped.insert(
                        n.index,
                        format!("worth {worth} wei, less than the gas to claim it"),
                    );
                    continue;
                }
            }
            if dry_run {
                continue;
            }
            let view = self.sync().await?;
            match self.claim_note(view, n, false).await {
                Ok(c) => {
                    claimed.push(c);
                    credited.push(n.id);
                }
                Err(e) if e.downcast_ref::<TransactionReverted>().is_some() => {
                    skipped.insert(n.index, format!("{e:#}"));
                }
                Err(e) => return Err(e),
            }
        }
        if !credited.is_empty() {
            credited.sort();
            let (more, again) = self.drain_each(to, &credited, false).await?;
            claims.extend(more);
            failed.extend(again);
        }
        let view = self.sync().await?;
        let reserved = self.reserved(&view);
        let mut remaining = Vec::new();
        for n in self.notes(&view)? {
            if n.spent || n.shares == 0 {
                continue;
            }
            let reason = if reserved.contains(&n.nf) {
                Some("an action in progress holds it".to_owned())
            } else if let Some(reason) = skipped.get(&n.index) {
                Some(reason.clone())
            } else if n.kind == Kind::Note {
                failed.get(&n.id).cloned()
            } else {
                None
            };
            // A dry run lists what the exit would leave.
            if dry_run && reason.is_none() && n.kind != Kind::Refundable {
                continue;
            }
            let mut row = json!({"position": position_hex(n.id), "commitment": dec(&n.cm),
                "shares": n.shares.to_string(), "kind": format!("{:?}", n.kind)});
            if let Some(reason) = reason {
                row["reason"] = json!(reason);
            }
            remaining.push(row);
        }
        let mut out = json!({"recipient": to, "dryRun": dry_run, "claims": claims,
            "claimed": claimed, "remaining": remaining});
        if dry_run {
            out["claimable"] = json!(payments.len() - skipped.len());
        }
        Ok(out)
    }
}

pub struct Spent {
    pub tx: B256,
    pub seconds: f64,
    pub t: seal_client::transact::Transacted,
}

fn payment_json(n: &Owned) -> Value {
    let (direction, status) = match n.kind {
        Kind::Claimable => ("incoming", "claimable"),
        Kind::Refundable => ("outgoing", "pending"),
        Kind::Note => ("", ""),
    };
    json!({"direction": direction, "status": if n.spent { "spent" } else { status },
        "commitment": dec(&n.cm), "position": position_hex(n.id), "shares": n.shares.to_string(),
        "source": n.source})
}

fn field<T: serde::de::DeserializeOwned>(v: &Value, key: &str) -> Result<T> {
    serde_json::from_value(v[key].clone()).with_context(|| format!("invalid field {key}"))
}

fn parse_uint_word(text: &str) -> Result<[u8; 32]> {
    Ok(crate::wallet::parse_uint(text)?.to_be_bytes::<32>())
}

pub fn read_limited(path: &Path, max: usize) -> Result<String> {
    use std::io::Read;
    let mut data = String::new();
    fs::File::open(path)
        .with_context(|| format!("cannot open {}", path.display()))?
        .take((max + 1) as u64)
        .read_to_string(&mut data)?;
    ensure!(data.len() <= max, "{} is too large", path.display());
    Ok(data)
}

fn leg_json(leg: &RfqLeg) -> Value {
    json!({"proof": format!("0x{}", hex::encode(&leg.proof)),
        "pv": leg.pv.iter().map(|x| x.to_string()).collect::<Vec<_>>(),
        "relayer": leg.relayer, "fee": leg.fee.to_string(), "memoHash": leg.memoHash,
        "hint": leg.hint})
}

fn intent_json(i: &Intent) -> Value {
    let t = &i.terms;
    json!({
        "terms": {"sellPosition": position_hex(t.sellPosition), "sellShares": t.sellShares.to_string(),
            "buyPosition": position_hex(t.buyPosition), "startAmount": t.startAmount.to_string(),
            "endAmount": t.endAmount.to_string(), "auctionStart": t.auctionStart,
            "auctionEnd": t.auctionEnd, "expiresAt": t.expiresAt,
            "receivePrecommitment": t.receivePrecommitment, "nonce": t.nonce},
        "proof": format!("0x{}", hex::encode(&i.proof)),
        "pv": i.pv.iter().map(|x| x.to_string()).collect::<Vec<_>>(),
        "memoHash": i.memoHash, "hint": i.hint,
    })
}

fn intent_from_json(v: &Value) -> Result<Intent> {
    let t = &v["terms"];
    let u = |k: &str| -> Result<U256> {
        crate::wallet::parse_uint(t[k].as_str().with_context(|| format!("intent {k}"))?)
    };
    let small = |k: &str| -> Result<u128> { u128::try_from(u(k)?).map_err(|_| anyhow!("{k}")) };
    // A time is a JSON number as the CLI writes it, or a decimal string as the account file does.
    let time = |k: &str| -> Result<u64> {
        t[k].as_u64()
            .or_else(|| t[k].as_str().and_then(|x| x.parse().ok()))
            .with_context(|| format!("intent {k}"))
    };
    let pv: Vec<U256> = v["pv"]
        .as_array()
        .context("intent pv")?
        .iter()
        .map(|x| crate::wallet::parse_uint(x.as_str().unwrap_or("x")))
        .collect::<Result<_>>()?;
    Ok(Intent {
        terms: IntentTerms {
            sellPosition: u("sellPosition")?,
            sellShares: small("sellShares")?,
            buyPosition: u("buyPosition")?,
            startAmount: small("startAmount")?,
            endAmount: small("endAmount")?,
            auctionStart: time("auctionStart")?,
            auctionEnd: time("auctionEnd")?,
            expiresAt: time("expiresAt")?,
            receivePrecommitment: field(t, "receivePrecommitment")?,
            nonce: field(t, "nonce")?,
        },
        proof: hex::decode(
            v["proof"]
                .as_str()
                .context("intent proof")?
                .trim_start_matches("0x"),
        )?
        .into(),
        pv: pv
            .try_into()
            .map_err(|_| anyhow!("an intent has 76 public values"))?,
        memoHash: field(v, "memoHash")?,
        hint: field(v, "hint")?,
    })
}

/// A public quote needs only the chain. Executing a fill also needs a signer.
pub struct Solver<'a> {
    pub chain: &'a crate::chain::Chain,
}

impl Solver<'_> {
    fn intent_adapter(&self) -> Result<Address> {
        self.chain
            .config
            .pool()
            .intent_adapter
            .context("the deployment names no intentAdapter")
    }

    async fn send(
        &self,
        signer: &Secp256k1Signer,
        to: Address,
        data: Vec<u8>,
        value: U256,
    ) -> Result<B256> {
        self.chain
            .rpc
            .send_data(
                signer,
                self.chain.chain_id(),
                alloy::primitives::TxKind::Call(to),
                data.into(),
                value,
            )
            .await
    }

    async fn read_intents(&self, files: &[std::path::PathBuf]) -> Result<Vec<Intent>> {
        ensure!(
            (1..=8).contains(&files.len()),
            "give one to eight intent files"
        );
        files
            .iter()
            .map(|f| {
                let v: Value = serde_json::from_str(&read_limited(f, 1 << 20)?)?;
                ensure!(v["format"] == INTENT_FORMAT, "not an intent file");
                ensure!(
                    v["chainId"] == self.chain.chain_id(),
                    "an intent of another chain"
                );
                intent_from_json(&v["intent"])
            })
            .collect()
    }

    pub async fn quote(&self, files: &[std::path::PathBuf]) -> Result<Value> {
        let adapter = self.intent_adapter()?;
        let mut out = Vec::new();
        for intent in self.read_intents(files).await? {
            let r = self
                .chain
                .rpc
                .call(adapter, IntentAdapter::validateCall { intent }, LATEST)
                .await;
            out.push(match r {
                Ok(r) => json!({"id": r.id, "credit": r.credit.to_string(),
                    "buyAmount": r.buyAmount.to_string(), "valid": true}),
                Err(e) => json!({"valid": false, "error": e.to_string()}),
            });
        }
        Ok(json!(out))
    }

    pub async fn fill(
        &self,
        files: &[std::path::PathBuf],
        signer: Option<&Secp256k1Signer>,
    ) -> Result<Value> {
        let adapter = self.intent_adapter()?;
        let intents = self.read_intents(files).await?;
        let mut owed: Vec<(Address, U256)> = Vec::new();
        for intent in &intents {
            let r = self
                .chain
                .rpc
                .call(
                    adapter,
                    IntentAdapter::validateCall {
                        intent: intent.clone(),
                    },
                    LATEST,
                )
                .await
                .context("an intent does not validate")?;
            let token = Address::from_slice(&intent.terms.buyPosition.to_be_bytes::<32>()[12..]);
            match owed.iter_mut().find(|(t, _)| *t == token) {
                Some((_, a)) => *a += r.buyAmount,
                None => owed.push((token, r.buyAmount)),
            }
        }
        let owed_json: Vec<Value> = owed
            .iter()
            .map(|(t, a)| json!({"token": t, "amount": a.to_string()}))
            .collect();
        let Some(signer) = signer else {
            return Ok(review("intent_fill", json!({"owed": owed_json})));
        };
        let mut value = U256::ZERO;
        for (token, amount) in &owed {
            if *token == Address::ZERO {
                value += *amount;
                continue;
            }
            let approve = IERC20::approveCall {
                spender: adapter,
                amount: *amount,
            };
            self.send(signer, *token, approve.abi_encode(), U256::ZERO)
                .await?;
        }
        let call = IntentAdapter::fillCall {
            intents,
            data: Default::default(),
        };
        let tx = self.send(signer, adapter, call.abi_encode(), value).await?;
        Ok(json!({"txHash": tx, "paid": owed_json}))
    }
}
