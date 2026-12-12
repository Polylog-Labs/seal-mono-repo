//! The forge fixtures of the pool with the real verifiers, and the direct fixtures' seeding. Seeded
//! keys, blindings, masks and salts: never use these keys for funds.
//!
//! * `seal-stark fixture-pool [--seed N] [--out FILE]`: deposits, transfer, withdraw, Aave withdraw,
//!   intent and RFQ proofs at fixed contract addresses, for `test/SealPoolReal.t.sol`.
//! * `seal-stark fixture-pool-consolidate [--seed N] [--out FILE]`: deposits, a consolidation (3 notes
//!   + 5 dummies) and a withdraw of the merged note, for `test/SealPoolConsolidateReal.t.sol`.

use std::array;
use std::fmt::Write as _;

use anyhow::{Result, anyhow};
use rand::SeedableRng;
use rand::rngs::StdRng;
use seal_client::codec::{digest_hex, digest_word, hex, keccak};
use seal_client::consolidate::{PV_CM_OUT, consolidated_json, prove_consolidation};
use seal_client::memo::MEMO_BYTES;
use seal_client::notes::{Position, Spend};
use seal_client::transact::{self, Proved, Tx, prove_tx, proved_json, zero_output};
use seal_core::F;
use seal_core::config::{DirectConfig, Profile};
use seal_core::demo::ANVIL_CHAIN_ID;
use seal_core::hash::Digest;
use seal_core::note::{Owner, Sk, commitment, pk, random_sk};
use seal_core::statement::TransactCtx;
use seal_core::trace::transact::Output;
use seal_core::tree::Tree;

use crate::adapters::{IntentTerms, intent_hash, trade_hash};
use crate::args::Args;
use crate::codec::write;

/// The salt RNG's seed is the mask RNG's seed xor this.
const SALT_SEED_XOR: u64 = 0x5a5a;
/// Proof `k` of a fixture seeded `seed` fixes its masks and salts with `seed·PROOF_SEEDS + k`.
const PROOF_SEEDS: u64 = 1000;
/// Block time of the fixtures (`vm.warp`), and the validity of their proofs.
const FX_NOW: u64 = 1_800_000_000;
const FX_TTL: u64 = 3600;
const E18: u128 = 1_000_000_000_000_000_000;
/// Memo, intent-nonce and RFQ-nonce preimages (fixture inputs, hashed into the proofs).
/// The fixtures' memos: `MEMO_BYTES` bytes each (SPEC §4.13), whose keccak256 the proofs bind.
const FX_MEMO: &[u8] = &[0x6d; MEMO_BYTES];
const FX_MEMO_CONSOLIDATE: &[u8] = &[0x6e; MEMO_BYTES];
const FX_INTENT_NONCE: &[u8] = b"pq3 fixture intent";
const FX_RFQ_NONCE: &[u8] = b"pq3 fixture rfq";
/// Address groups of the two fixtures (`deployCodeTo` targets and payees).
const GROUP_POOL: u8 = 0xf0;
const GROUP_CONSOLIDATE: u8 = 0xf1;
/// Default seeds.
const SEED_POOL: &str = "4";
const SEED_CONSOLIDATE: &str = "5";
/// Default outputs (run from `seal/`).
const OUT_POOL: &str = "../seal-pool/packages/contracts/test/fixtures/seal/pool-real-p100t.json";
const OUT_CONSOLIDATE: &str =
    "../seal-pool/packages/contracts/test/fixtures/seal/pool-consolidate-p100t.json";

/// Seeded masks and salts for the direct fixtures (docs/SPEC.md §0.7).
pub fn seeded_proof_config(p: &Profile, seed: u64) -> DirectConfig {
    p.config_with_rngs(
        StdRng::seed_from_u64(seed),
        StdRng::seed_from_u64(seed ^ SALT_SEED_XOR),
    )
}

/// The seed of proof `k` of a fixture seeded `seed`.
pub fn proof_seed(seed: u64, k: u64) -> u64 {
    seed.wrapping_mul(PROOF_SEEDS).wrapping_add(k)
}

/// The fixed address `0x…e4 <group> <last>`.
const fn fx_addr(group: u8, last: u8) -> [u8; 20] {
    let mut a = [0u8; 20];
    a[17] = 0xe4;
    a[18] = group;
    a[19] = last;
    a
}

/// One deposit of a fixture, as the forge test replays it.
fn deposit_json(
    index: usize,
    pos: &Position,
    amount: u128,
    shares: u128,
    owner: &Owner,
    cm: &Digest,
) -> String {
    format!(
        "    {{\"index\": {index}, \"token\": \"{}\", \"mode\": {}, \"amount\": \"{amount}\", \"shares\": \"{shares}\", \"pre\": \"{}\", \"cm\": \"{}\"}}",
        hex(&pos.token),
        pos.mode,
        digest_hex(&owner.pre()),
        digest_hex(cm)
    )
}

/// The fixture file's header: provenance, chain, time and named addresses.
fn header(cmd: &str, seed: u64, p: &Profile, addrs: &[(&str, [u8; 20])]) -> String {
    let mut j = String::from("{\n");
    let _ = writeln!(
        j,
        "  \"note\": \"seal-stark {cmd} --seed {seed}; profile {}; seeded keys and proofs (fixture only)\",",
        p.name
    );
    let _ = writeln!(j, "  \"chainId\": {ANVIL_CHAIN_ID},");
    let _ = writeln!(j, "  \"now\": {FX_NOW},");
    for (name, a) in addrs {
        let _ = writeln!(j, "  \"{name}\": \"{}\",", hex(a));
    }
    j
}

/// `seal-stark fixture-pool`: the forge fixture of SealPool with the real verifier.
///
/// Deposits (leaves 0..4), then proofs against the root R0 of those five leaves, except the
/// withdraw, which spends the transfer's output against R1 (R0 plus the transfer's two leaves):
/// * transfer: Alice's 1000 tokenA → 300 to Bob, 700 change; self-submitted, nothing public;
/// * withdraw: Bob's 300 → 200 out (195 to Bob, 5 to the relayer), 100 change;
/// * aave: all of Alice's tokenA Aave shares out to Alice (yield accrues in the test);
/// * intent: Alice sells 500 tokenA (idle) for ETH, Dutch auction 0.3 → 0.2 ether;
/// * rfq: Alice (maker) pays 0.5 ether to Carol, Carol (taker) pays 800 tokenB to Alice.
pub fn fixture_pool(a: &Args) -> Result<()> {
    let fx_pool = fx_addr(GROUP_POOL, 0x01);
    let fx_token = fx_addr(GROUP_POOL, 0x0a);
    let fx_token_b = fx_addr(GROUP_POOL, 0x0b);
    let fx_intents = fx_addr(GROUP_POOL, 0x0c);
    let fx_rfq = fx_addr(GROUP_POOL, 0x0d);
    // Payees: Bob's withdraw, the relayer, Alice's Aave withdraw.
    let fx_bob = fx_addr(GROUP_POOL, 0xb0);
    let fx_relayer = fx_addr(GROUP_POOL, 0xe1);
    let fx_alice = fx_addr(GROUP_POOL, 0xa1);
    let p = a.profile()?;
    let seed: u64 = a.num("--seed", Some(SEED_POOL))?;
    let out = a.get("--out").unwrap_or(OUT_POOL);
    let mut rng = StdRng::seed_from_u64(seed);
    let eth = Position {
        token: [0; 20],
        mode: 0,
    };
    let tok = Position {
        token: fx_token,
        mode: 0,
    };
    let tok_aave = Position {
        token: fx_token,
        mode: 1,
    };
    let tok_b = Position {
        token: fx_token_b,
        mode: 0,
    };
    let (alice, bob, carol) = (
        random_sk(&mut rng),
        random_sk(&mut rng),
        random_sk(&mut rng),
    );
    let own = |sk: &Sk, rng: &mut StdRng| Owner::new(pk(sk), rng);

    // Deposits: (owner key, opening, position, amount, shares).
    let aave_amount = 500 * E18;
    let deposits: Vec<(Sk, Owner, Position, u128, u128)> = vec![
        (alice, own(&alice, &mut rng), tok, 1000 * E18, 1000 * E18),
        (alice, own(&alice, &mut rng), eth, E18, E18),
        (carol, own(&carol, &mut rng), tok_b, 1000 * E18, 1000 * E18),
        (alice, own(&alice, &mut rng), tok, 500 * E18, 500 * E18),
        // First Aave deposit: shares = amount · (0 + 10^6) / (0 + 1).
        (
            alice,
            own(&alice, &mut rng),
            tok_aave,
            aave_amount,
            aave_amount * 1_000_000,
        ),
    ];
    let mut tree = Tree::new();
    let mut dj = Vec::new();
    for (i, (_, owner, pos, amount, shares)) in deposits.iter().enumerate() {
        let cm = commitment(&owner.pre(), &pos.asset(), *shares);
        tree.insert(cm);
        dj.push(deposit_json(i, pos, *amount, *shares, owner, &cm));
    }
    let spend = |k: usize| {
        let (sk, owner, pos, _, shares) = deposits[k];
        Spend {
            sk,
            owner,
            pos,
            shares,
            index: k as u32,
            pending: None,
        }
    };
    let ctx0 = TransactCtx {
        chain_id: ANVIL_CHAIN_ID,
        pool: fx_pool,
        recipient: [0; 20],
        relayer: [0; 20],
        fee: 0,
        action_hash: [0; 32],
        memo_hash: keccak(FX_MEMO),
        hint: [0; 32],
        expiry: FX_NOW + FX_TTL,
    };
    let mut proofs = Vec::new();
    let mut k = 0u64;
    let mut prove = |name: &str,
                     tree: &Tree,
                     inputs: &[Spend],
                     outputs: [Output; 2],
                     public_out: u128,
                     ctx: TransactCtx,
                     rng: &mut StdRng,
                     extra: String|
     -> Result<Proved> {
        k += 1;
        let proved = prove_tx(
            &p,
            &seeded_proof_config(&p, proof_seed(seed, k)),
            tree,
            Tx {
                inputs,
                outputs: [outputs[0], outputs[1], zero_output(&inputs[0].sk, rng)],
                public_out,
                ctx: &ctx,
                refund: false,
            },
            rng,
        )?;
        let j = proved_json(
            &proved,
            &inputs[0].pos,
            public_out,
            &ctx,
            &format!("  \"name\": \"{name}\",\n{extra}"),
            false,
        );
        proofs.push(format!("\"{name}\": {}", j.trim_end()));
        Ok(proved)
    };

    // Transfer: Alice's 1000 tokenA → 300 to Bob, 700 change.
    let to_bob = own(&bob, &mut rng);
    let alice_change = own(&alice, &mut rng);
    let transfer = prove(
        "transfer",
        &tree,
        &[spend(0)],
        [
            Output {
                pre: to_bob.pre(),
                shares: 300 * E18,
            },
            Output {
                pre: alice_change.pre(),
                shares: 700 * E18,
            },
        ],
        0,
        ctx0,
        &mut rng,
        String::new(),
    )?;
    let r0 = tree.clone();
    let cm_of =
        |pv: &[F], j: usize| -> Digest { array::from_fn(|i| pv[transact::PV_CM_OUT + 8 * j + i]) };
    let i_bob = tree.insert(cm_of(&transfer.pv, 0));
    tree.insert(cm_of(&transfer.pv, 1));
    tree.insert(cm_of(&transfer.pv, 2));

    // Withdraw (relayed): Bob's 300 → 200 out, 5 of them to the relayer; 100 change.
    let bob_note = Spend {
        sk: bob,
        owner: to_bob,
        pos: tok,
        shares: 300 * E18,
        index: i_bob,
        pending: None,
    };
    prove(
        "withdraw",
        &tree,
        &[bob_note],
        [
            Output {
                pre: own(&bob, &mut rng).pre(),
                shares: 0,
            },
            Output {
                pre: own(&bob, &mut rng).pre(),
                shares: 100 * E18,
            },
        ],
        200 * E18,
        TransactCtx {
            recipient: fx_bob,
            relayer: fx_relayer,
            fee: 5 * E18,
            ..ctx0
        },
        &mut rng,
        String::new(),
    )?;

    // Aave withdraw: every share of Alice's Aave note to Alice (self-submitted).
    let aave = spend(4);
    prove(
        "aave",
        &r0,
        &[aave],
        [
            Output {
                pre: own(&alice, &mut rng).pre(),
                shares: 0,
            },
            Output {
                pre: own(&alice, &mut rng).pre(),
                shares: 0,
            },
        ],
        aave.shares,
        TransactCtx {
            recipient: fx_alice,
            ..ctx0
        },
        &mut rng,
        String::new(),
    )?;

    // Intent: sell Alice's 500 tokenA for ETH, 0.3 → 0.2 ether over [now, now + 1000].
    let receive = own(&alice, &mut rng);
    let terms = IntentTerms {
        sell: tok,
        sell_shares: 500 * E18,
        buy: eth,
        start: 3 * E18 / 10,
        end: 2 * E18 / 10,
        auction_start: FX_NOW,
        auction_end: FX_NOW + 1000,
        expires_at: FX_NOW + FX_TTL,
        receive_pre: digest_word(&receive.pre()),
        nonce: keccak(FX_INTENT_NONCE),
    };
    let ih = intent_hash(ANVIL_CHAIN_ID, &fx_intents, &terms);
    let tw: Vec<String> = terms
        .words()
        .iter()
        .map(|w| format!("\"{}\"", hex(w)))
        .collect();
    prove(
        "intent",
        &r0,
        &[spend(3)],
        [
            Output {
                pre: own(&alice, &mut rng).pre(),
                shares: 0,
            },
            Output {
                pre: own(&alice, &mut rng).pre(),
                shares: 0,
            },
        ],
        500 * E18,
        TransactCtx {
            recipient: fx_intents,
            action_hash: ih,
            expiry: terms.expires_at,
            ..ctx0
        },
        &mut rng,
        format!(
            "  \"terms\": [{}],\n  \"intentHash\": \"{}\",\n",
            tw.join(", "),
            hex(&ih)
        ),
    )?;

    // RFQ: Alice (maker) pays 0.5 ether to Carol; Carol (taker) pays 800 tokenB to Alice.
    let (carol_recv, alice_recv) = (own(&carol, &mut rng), own(&alice, &mut rng));
    let taker_note = digest_word(&commitment(&carol_recv.pre(), &eth.asset(), E18 / 2));
    let maker_note = digest_word(&commitment(&alice_recv.pre(), &tok_b.asset(), 800 * E18));
    let deadline = FX_NOW + FX_TTL;
    let nonce = keccak(FX_RFQ_NONCE);
    let th = trade_hash(
        ANVIL_CHAIN_ID,
        &fx_rfq,
        &maker_note,
        &taker_note,
        deadline,
        &nonce,
    );
    let rfq_ctx = TransactCtx {
        recipient: fx_rfq,
        action_hash: th,
        expiry: deadline,
        ..ctx0
    };
    let rfq_extra = format!(
        "  \"makerNote\": \"{}\",\n  \"takerNote\": \"{}\",\n  \"deadline\": {deadline},\n  \"nonce\": \"{}\",\n  \"tradeHash\": \"{}\",\n",
        hex(&maker_note),
        hex(&taker_note),
        hex(&nonce),
        hex(&th)
    );
    prove(
        "rfqMaker",
        &r0,
        &[spend(1)],
        [
            Output {
                pre: carol_recv.pre(),
                shares: E18 / 2,
            },
            Output {
                pre: own(&alice, &mut rng).pre(),
                shares: E18 / 2,
            },
        ],
        0,
        rfq_ctx,
        &mut rng,
        rfq_extra.clone(),
    )?;
    prove(
        "rfqTaker",
        &r0,
        &[spend(2)],
        [
            Output {
                pre: alice_recv.pre(),
                shares: 800 * E18,
            },
            Output {
                pre: own(&carol, &mut rng).pre(),
                shares: 200 * E18,
            },
        ],
        0,
        rfq_ctx,
        &mut rng,
        rfq_extra,
    )?;

    let addrs = [
        ("pool", fx_pool),
        ("token", fx_token),
        ("tokenB", fx_token_b),
        ("intents", fx_intents),
        ("rfq", fx_rfq),
        ("bob", fx_bob),
        ("relayer", fx_relayer),
        ("alice", fx_alice),
    ];
    let mut j = header("fixture-pool", seed, &p, &addrs);
    let _ = writeln!(j, "  \"root0\": \"{}\",", digest_hex(&r0.root()));
    let _ = writeln!(j, "  \"deposits\": [\n{}\n  ],", dj.join(",\n"));
    let _ = writeln!(j, "  {}", proofs.join(",\n  "));
    j.push_str("}\n");
    write(out, &j)?;
    println!("wrote {out}");
    Ok(())
}

/// Alice's deposits of the consolidation fixture (leaves 0..3): tokenA 100, 200, ETH 1,
/// tokenA 300 (whole tokens; `true` = ETH).
const CONSOLIDATE_DEPOSITS: [(bool, u128); 4] =
    [(false, 100), (false, 200), (true, 1), (false, 300)];
/// The tokenA deposits merged by the consolidation.
const CONSOLIDATE_MERGED: [usize; 3] = [0, 1, 3];

/// `seal-stark fixture-pool-consolidate`: the forge fixture of SealPool.consolidate with the real
/// verifiers.
///
/// Deposits (leaves 0..3): Alice's tokenA notes of 100, 200 and 300, and 1 ETH of Alice. Then:
/// * consolidate: the three tokenA notes and five dummies into one note of 600, against the
///   root R0 of the four deposits, relayed (`msg.sender` must be the relayer);
/// * withdraw: the merged note, all 600 out to Alice (self-submitted), against R1 (R0 plus
///   the merged note).
pub fn fixture_pool_consolidate(a: &Args) -> Result<()> {
    let fx_pool = fx_addr(GROUP_CONSOLIDATE, 0x01);
    let fx_token = fx_addr(GROUP_CONSOLIDATE, 0x0a);
    let fx_relayer = fx_addr(GROUP_CONSOLIDATE, 0xe1);
    let fx_alice = fx_addr(GROUP_CONSOLIDATE, 0xa1);
    let p = a.profile()?;
    let seed: u64 = a.num("--seed", Some(SEED_CONSOLIDATE))?;
    let out = a.get("--out").unwrap_or(OUT_CONSOLIDATE);
    let mut rng = StdRng::seed_from_u64(seed);
    let tok = Position {
        token: fx_token,
        mode: 0,
    };
    let eth = Position {
        token: [0; 20],
        mode: 0,
    };
    let alice: Sk = random_sk(&mut rng);
    let mut tree = Tree::new();
    let mut spends = Vec::new();
    let mut dj = Vec::new();
    for (i, &(is_eth, whole)) in CONSOLIDATE_DEPOSITS.iter().enumerate() {
        let (owner, pos, amount) = (
            Owner::new(pk(&alice), &mut rng),
            if is_eth { eth } else { tok },
            whole * E18,
        );
        let cm = commitment(&owner.pre(), &pos.asset(), amount);
        let index = tree.insert(cm);
        spends.push(Spend {
            sk: alice,
            owner,
            pos,
            shares: amount,
            index,
            pending: None,
        });
        dj.push(deposit_json(i, &pos, amount, amount, &owner, &cm));
    }
    let ctx = TransactCtx {
        chain_id: ANVIL_CHAIN_ID,
        pool: fx_pool,
        recipient: [0; 20],
        relayer: fx_relayer,
        fee: 0,
        action_hash: [0; 32],
        memo_hash: keccak(FX_MEMO_CONSOLIDATE),
        hint: [0; 32],
        expiry: FX_NOW + FX_TTL,
    };
    let r0 = tree.root();
    let inputs: Vec<Spend> = CONSOLIDATE_MERGED.iter().map(|&k| spends[k]).collect();
    let c = prove_consolidation(
        &p,
        &seeded_proof_config(&p, proof_seed(seed, 1)),
        &tree,
        &inputs,
        &ctx,
        &mut rng,
    )?;
    let cm: Digest = array::from_fn(|i| c.proved.pv[PV_CM_OUT + i]);
    let index = tree.insert(cm);
    let (_, total) = c
        .merged
        .note
        .ok_or_else(|| anyhow!("merged note without a position"))?;
    let merged = Spend {
        sk: alice,
        owner: c.merged.owner,
        pos: tok,
        shares: total,
        index,
        pending: None,
    };

    // Withdraw the merged note: everything to Alice (self-submitted, no fee).
    let wctx = TransactCtx {
        recipient: fx_alice,
        relayer: [0; 20],
        memo_hash: keccak(FX_MEMO),
        ..ctx
    };
    let zero = |rng: &mut StdRng| Output {
        pre: Owner::new(pk(&alice), rng).pre(),
        shares: 0,
    };
    let outputs = [zero(&mut rng), zero(&mut rng), zero(&mut rng)];
    let w = prove_tx(
        &p,
        &seeded_proof_config(&p, proof_seed(seed, 2)),
        &tree,
        Tx {
            inputs: &[merged],
            outputs,
            public_out: total,
            ctx: &wctx,
            refund: false,
        },
        &mut rng,
    )?;

    let addrs = [
        ("pool", fx_pool),
        ("token", fx_token),
        ("relayer", fx_relayer),
        ("alice", fx_alice),
    ];
    let mut j = header("fixture-pool-consolidate", seed, &p, &addrs);
    let _ = writeln!(j, "  \"root0\": \"{}\",", digest_hex(&r0));
    let _ = writeln!(j, "  \"root1\": \"{}\",", digest_hex(&tree.root()));
    let _ = writeln!(j, "  \"deposits\": [\n{}\n  ],", dj.join(",\n"));
    let cj = consolidated_json(&c, &ctx, "  \"name\": \"consolidate\",\n", false)?;
    let _ = writeln!(j, "  \"consolidate\": {},", cj.trim_end());
    let wj = proved_json(&w, &tok, total, &wctx, "  \"name\": \"withdraw\",\n", false);
    let _ = writeln!(j, "  \"withdraw\": {}", wj.trim_end());
    j.push_str("}\n");
    write(out, &j)?;
    println!("wrote {out}");
    Ok(())
}
