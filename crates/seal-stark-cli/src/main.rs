//! `seal-stark`: prover, generator and fixture tool of the pool (docs/SPEC.md). One module per
//! concern; each documents its commands:
//!
//! * `demo`: `demo-transact`, `demo-consolidate` (terminal demos, OS randomness);
//! * `demo_batch`: `demo-batch` (the batch path in the terminal), with `progress` its live view;
//! * `notes`: `note`, `pending`, `deposit`, `recover` (keys, note files and the rebuild from the
//!   recovery words);
//! * `transact`: `transact` (transact proofs against a SealPool);
//! * `adapters`: `intent-hash`, `trade-hash`;
//! * `consolidate`: `consolidate`;
//! * `batch`: `batch-note`, `batch-prove`, `aggregate`, `batch-fixture-transact`;
//! * `verifier`: `gen-sol-hasher`, `gen-sol-transact`, `gen-sol-consolidate`, `gen-sol-root`,
//!   `vectors`, `fixture-transact`, `fixture-consolidate`;
//! * `fixture`: `fixture-pool`, `fixture-pool-consolidate` (the pool's forge fixtures);
//! * `domains`: `gen-domains` (the domain tables of docs/SPEC.md §1.1 and their forge vectors),
//!   `gen-sdk-vectors` (the vectors of the SDK helpers, `seal_client::sdk`);
//! * `args`, `codec`, `proof_args`: argument parsing, file IO and shared proof inputs.

mod adapters;
mod args;
mod batch;
mod codec;
mod consolidate;
mod demo;
mod demo_batch;
mod domains;
mod fixture;
mod notes;
mod progress;
mod proof_args;
mod scratch;
mod transact;
mod verifier;

use std::env;
use std::process::ExitCode;

use anyhow::Result;
use seal_core::evm::verifier_sol::Target;

use crate::args::Args;

#[global_allocator]
static ALLOCATOR: scratch::Allocator = scratch::Allocator;

type Command = fn(&Args) -> Result<()>;

/// Every command: name, handler, usage.
const COMMANDS: &[(&str, Command, &str)] = &[
    (
        "demo-transact",
        demo::demo_transact,
        "[--profile P] [--deposits N] [--out FILE]",
    ),
    (
        "demo-consolidate",
        demo::demo_consolidate,
        "[--profile P] [--deposits N]",
    ),
    (
        "demo-batch",
        demo_batch::demo_batch,
        "[--count 2..16] [--slots 16] [--seed N] [--out DIR] [--key FILE] [--params p100|test] [--threads N] [--scratch DIR|off]",
    ),
    (
        "note",
        notes::note,
        "[--key FILE | --words FILE --chain-id N --pool A [--credit-for NOTE --leaves FILE [--credit-index N]]] [--out FILE]",
    ),
    (
        "pending",
        notes::pending,
        "--key FILE (--recipient-pk HEX | --refund-pk HEX) [--rho LIST] [--out FILE]",
    ),
    (
        "deposit",
        notes::deposit,
        "(--note FILE | --pre HEX) (--token A [--mode M] | --position HEX) --shares N [--out FILE]",
    ),
    (
        "recover",
        notes::recover,
        "--words FILE --chain-id N --pool A --logs FILE [--out FILE]",
    ),
    (
        "transact",
        transact::transact,
        "--in FILE [--in FILE] [--index N ...] --leaves FILE --chain-id N --pool A --expiry T [...] [--out FILE]",
    ),
    (
        "intent-hash",
        adapters::intent_hash_cmd,
        "--chain-id N --adapter A [terms...]",
    ),
    (
        "trade-hash",
        adapters::trade_hash_cmd,
        "--chain-id N --adapter A --maker-note H --taker-note H --deadline T --nonce H",
    ),
    (
        "consolidate",
        consolidate::consolidate,
        "--in FILE [--in FILE ...] [--index N ...] --leaves FILE --chain-id N --pool A --expiry T --merged-out FILE [--out FILE]",
    ),
    (
        "batch-note",
        batch::note,
        "[--token A] [--mode M] --shares N [--out FILE]",
    ),
    (
        "batch-inputs",
        batch::inputs,
        "--note F [--note2 F] --leaves FILE --pool A --chain-id N",
    ),
    (
        "batch-prove",
        batch::prove,
        "--note F [--note2 F] --leaves FILE --chain-id N --pool A [--expiry T] [--fee-pre H --fee-shares N] [--change-out FILE] [...] --out FILE",
    ),
    (
        "split-root",
        batch::split_root,
        "--key F --proof F --digest H --out DIR",
    ),
    (
        "direct-check",
        batch::check_direct,
        "--proof F --chain-id N --pool A --expiry T [payment and context flags]",
    ),
    (
        "batch-check",
        batch::check,
        "--proof F --chain-id N --pool A --expiry T [payment and context flags]",
    ),
    (
        "aggregate",
        batch::aggregate,
        "--out DIR [--slots 16] [--params p100|test] [--key F] [--out-key FILE] [--threads N] [--scratch DIR|off] FILE...",
    ),
    (
        "batch-fixture-transact",
        batch::batch_fixture_transact,
        "--chain-id N --pool A [--slots 8|16] [--out DIR] [--key FILE] [--threads N] [--scratch DIR|off]",
    ),
    ("gen-sol-hasher", verifier::gen_sol_hasher, "[--out DIR]"),
    (
        "gen-sol-transact",
        |a| verifier::gen_sol_direct(a, Target::Transact),
        "[--profile P] [--out DIR]",
    ),
    (
        "gen-sol-consolidate",
        |a| verifier::gen_sol_direct(a, Target::Consolidate),
        "[--profile P] [--out DIR]",
    ),
    (
        "gen-sol-root",
        verifier::gen_sol_root,
        "[--key F] [--out DIR] [--name N] [--paths 0|1]",
    ),
    ("vectors", verifier::vectors, "[--out FILE]"),
    (
        "gen-domains",
        domains::gen_domains,
        "[--spec FILE] [--out FILE]",
    ),
    ("gen-sdk-vectors", domains::gen_sdk_vectors, "[--out FILE]"),
    (
        "fixture-transact",
        |a| verifier::fixture_direct(a, Target::Transact),
        "[--profile P] [--seed N] [--out DIR]",
    ),
    (
        "fixture-consolidate",
        |a| verifier::fixture_direct(a, Target::Consolidate),
        "[--profile P] [--seed N] [--out DIR]",
    ),
    (
        "fixture-pool",
        fixture::fixture_pool,
        "[--seed N] [--out FILE]",
    ),
    (
        "fixture-pool-consolidate",
        fixture::fixture_pool_consolidate,
        "[--seed N] [--out FILE]",
    ),
];

fn main() -> Result<ExitCode> {
    scratch::configure_heap();
    let mut argv = env::args().skip(1);
    let cmd = argv.next();
    match COMMANDS.iter().find(|c| Some(c.0) == cmd.as_deref()) {
        Some((_, run, _)) => {
            run(&Args::new(argv.collect()))?;
            Ok(ExitCode::SUCCESS)
        }
        None => {
            eprintln!("usage:");
            for (name, _, usage) in COMMANDS {
                eprintln!("  seal {name} {usage}");
            }
            Ok(ExitCode::from(2))
        }
    }
}
