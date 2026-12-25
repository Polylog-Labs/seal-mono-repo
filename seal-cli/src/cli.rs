//! `seal`: the command line, its JSON envelope, and opening the account.

use std::{
    io::IsTerminal,
    path::{Path, PathBuf},
    process::ExitCode,
};

use alloy::{
    primitives::{Address, B256, U256},
    signers::local::Secp256k1Signer,
};
use anyhow::{Context, Result, anyhow, bail, ensure};
use clap::{Args, CommandFactory, FromArgMatches, Parser, Subcommand, parser::ValueSource};
use serde_json::{Value, json};
use zeroize::Zeroizing;

use crate::{
    chain::{self, Chain},
    config::Config,
    ops::{self, payment_address, read_limited},
    rpc,
    store::{self, Secret, State, Store},
    util::write_new_private,
    wallet::{Keys, NoteRef, Wallet, canonical, parse_position},
    words,
};

mod asset;
mod browser;
mod deposit_address;
mod diagnostics;
mod discovery;
mod human;
mod outcome;
mod output;
mod relay;
mod rfq;
mod sandbox;
mod skill;
mod transport;
mod units;

use output::Problem;

#[derive(Parser)]
#[command(name = "seal", version, about = "Manage a private SEAL account", after_help = discovery::quick_start())]
struct Cli {
    /// Local sandbox name. No live wallet or network access
    #[arg(long, global = true)]
    profile: Option<String>,
    /// Deployment JSON with a sealPool section
    #[arg(
        long,
        env = "SEAL_CONFIG",
        hide_env_values = true,
        global = true,
        help_heading = "Live wallet"
    )]
    config: Option<PathBuf>,
    /// RPC override
    // An RPC URL can carry a provider key, so help never prints the environment's value.
    #[arg(
        long,
        env = "SEAL_RPC_URL",
        hide_env_values = true,
        global = true,
        help_heading = "Live wallet"
    )]
    rpc_url: Option<String>,
    /// Ethereum key file for wallet encryption and gas
    #[arg(
        long,
        env = "SEAL_KEY_FILE",
        hide_env_values = true,
        global = true,
        help_heading = "Live wallet"
    )]
    key_file: Option<PathBuf>,
    /// Recovery PDF or text file with 24 words
    #[arg(
        long,
        env = "SEAL_WORDS_FILE",
        hide_env_values = true,
        global = true,
        help_heading = "Live wallet"
    )]
    words_file: Option<PathBuf>,
    /// The wallet file: encrypted, one account on one pool
    #[arg(
        long,
        env = "SEAL_DB",
        help_heading = "Live wallet",
        hide_env_values = true,
        default_value = "seal-wallet.json",
        global = true
    )]
    db: PathBuf,
    /// No longer used: proofs are made natively, with nothing to fetch
    #[arg(long, env = "SEAL_PROFILES", global = true, hide = true)]
    profiles: Option<PathBuf>,
    /// Versioned machine-readable output
    #[arg(long, global = true)]
    json: bool,
    /// Use SEAL_FEE_SPEND_KEY for a relayer fee account
    #[arg(long, global = true, help_heading = "Operators")]
    raw_keys: bool,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Discover commands, effects and examples offline. Try `describe payment send`
    Describe {
        /// Command path, separated by spaces
        command: Vec<String>,
    },
    /// Inspect or install the SEAL wallet skill for an agent
    Skill {
        #[command(subcommand)]
        action: skill::Action,
    },
    /// Inspect positions, orders and activity here or in the local browser
    Wallet {
        #[command(subcommand)]
        action: browser::Action,
    },
    /// Plan offline or check a test deposit. No signatures or transfers
    Outcome {
        #[command(subcommand)]
        action: outcome::OutcomeCommand,
    },
    /// Report supported assets, positions and routes without opening a wallet
    Capabilities,
    /// Diagnose setup without unlocking the wallet
    Doctor {
        /// Also ask the configured RPC for its chain ID
        #[arg(long)]
        check_rpc: bool,
    },
    /// Rehearse with simulated funds and contacts, entirely offline
    Sandbox {
        #[command(subcommand)]
        action: sandbox::SandboxCommand,
    },
    /// Inspect, execute or cancel a saved sandbox review
    Operation {
        #[command(subcommand)]
        action: sandbox::OperationCommand,
    },
    /// List the pool's registered idle and Aave positions
    Positions,
    /// Show balances, reservations and how much fits in a single spend
    Balance {
        /// Filter by asset symbol. Live balances also accept a token address
        #[arg(long)]
        asset: Option<String>,
        /// Include individual notes (already included for unfiltered live balances)
        #[arg(long)]
        notes: bool,
    },
    /// Read the pool's new logs and show the balances
    Sync {
        /// Read every log again from the deployment block, as a wallet file whose saved logs
        /// miss a leaf needs
        #[arg(long)]
        rescan: bool,
    },
    /// Create, import, export or show the account
    Account {
        #[command(subcommand)]
        action: AccountCommand,
    },
    /// Receive test tokens from another wallet into idle custody
    DepositAddress {
        #[command(subcommand)]
        action: deposit_address::Action,
    },
    /// Check a public test payment without a merchant wallet or keys
    Invoice {
        #[command(subcommand)]
        action: deposit_address::invoice::Action,
    },
    /// Deposit underlying token units into a private position
    Deposit {
        /// Position ID, token address or eth, with optional :idle or :aave
        position: String,
        /// Gross deposit in integer token base units
        assets: U256,
        /// Minimum shares from the review. Required with --execute
        #[arg(long)]
        min_shares: Option<U256>,
        #[command(flatten)]
        execution: Execution,
    },
    /// Withdraw private shares to an Ethereum address
    Withdraw {
        position: String,
        /// Integer shares to redeem
        shares: u128,
        #[arg(long)]
        recipient: Option<Address>,
        /// Spend only this exact note in full. Never substitute a different credit
        #[arg(long, value_name = "LEAF:COMMITMENT")]
        from_note: Option<NoteRef>,
        /// Minimum token base units from the review. Required with --execute
        #[arg(long)]
        min_assets: Option<U256>,
        #[command(flatten)]
        execution: Execution,
    },
    /// Convert shares between a token's idle and Aave positions
    Convert {
        source: String,
        destination: String,
        /// Integer shares of the source position
        shares: u128,
        /// Spend only this exact note in full. Never substitute a different credit
        #[arg(long, value_name = "LEAF:COMMITMENT")]
        from_note: Option<NoteRef>,
        /// Minimum destination shares from the review. Required with --execute
        #[arg(long)]
        min_shares: Option<U256>,
        #[command(flatten)]
        execution: Execution,
    },
    /// Merge up to eight notes of one position into one
    Consolidate {
        position: String,
        #[command(flatten)]
        execution: Execution,
    },
    /// Send, receive, claim or reclaim a private payment
    Payment {
        #[command(subcommand)]
        action: PaymentCommand,
    },
    /// Create, fill and cancel Dutch-auction intents
    Intent {
        #[command(subcommand)]
        action: IntentCommand,
    },
    /// Withdraw the fee notes of a raw-key fee account (--raw-keys)
    Fees {
        #[command(subcommand)]
        action: FeesCommand,
    },
    /// Review private maker quotes, submit an approved trade and check settlement
    Rfq {
        #[command(subcommand)]
        action: RfqCommand,
    },
    /// Claim and withdraw everything immediately. Use --dry-run for review
    Exit {
        #[arg(long)]
        to: Address,
        /// Show what would be withdrawn and send nothing
        #[arg(long)]
        dry_run: bool,
    },
}

#[derive(Args)]
struct Execution {
    /// Sign and execute the reviewed action
    #[arg(long)]
    execute: bool,
}

#[derive(Subcommand)]
enum AccountCommand {
    /// Show the signing address and the account's SEAL address
    Address,
    /// Create an account: new 24 recovery words, saved in the wallet file
    New {
        /// New private file for recovery words. Required with --json or redirected output
        #[arg(long)]
        words_out: Option<PathBuf>,
    },
    /// Open an account from its 24 words and rebuild it from the chain, or add this pool's records
    /// from an account file (`account export`, or the web app's) to this account
    Import {
        /// An account file the same words wrote: `account export`, or the web app's
        #[arg(conflicts_with = "words", required_unless_present = "words")]
        input: Option<PathBuf>,
        /// Read --words-file (use - for explicit stdin). Required input in JSON mode
        #[arg(long, conflicts_with_all=["password","password_file"])]
        words: bool,
        #[command(flatten)]
        protection: transport::Password,
    },
    /// Save the app-compatible account file. Add --password for an age transport layer
    Export {
        /// New private file. Use .age for password-protected transport
        output: PathBuf,
        #[command(flatten)]
        protection: transport::Password,
    },
    /// Protect an existing SEAL account file with an age passphrase, offline
    Encrypt(transport::FileAction),
    /// Remove the transport password offline. The account still requires its recovery words
    Decrypt(transport::FileAction),
}

#[derive(Subcommand)]
enum PaymentCommand {
    /// Review a reclaimable payment or use --direct for final delivery
    #[command(after_help = discovery::send_help(),
        override_usage = "seal --profile NAME payment send --from POS (--amount TOKENS | --max) --to @CONTACT\n       seal --profile NAME payment send --input FILE\n       seal payment send POSITION SHARES RECIPIENT --output FILE [--execute]")]
    Send(Box<Send>),
    /// Fund a payment link: a file whose holder can claim the note
    Link {
        position: String,
        shares: u128,
        #[arg(long)]
        output: PathBuf,
        #[command(flatten)]
        execution: Execution,
    },
    /// Add a payment file, or a fee ledger with --role fee
    Import {
        input: PathBuf,
        #[arg(long, value_enum, default_value = "recipient")]
        role: Role,
    },
    /// Write a sent payment's file again
    Export { commitment: String, output: PathBuf },
    /// List payments and their claim status
    List,
    /// Spend a received payment into an ordinary note
    Claim {
        commitment: String,
        #[command(flatten)]
        execution: Execution,
    },
    /// Reclaim an unclaimed payment this account sent, seven days after its root
    Reclaim {
        commitment: String,
        #[command(flatten)]
        execution: Execution,
    },
}

#[derive(Args)]
#[command(group(clap::ArgGroup::new("demo_send")
    .multiple(true)
    .args(["from", "amount", "max", "to", "via", "request_id", "input"])
    .conflicts_with_all(["position", "shares", "recipient", "output", "execute"])))]
struct Send {
    /// Live position ID or token address
    #[arg(required_unless_present = "demo_send")]
    position: Option<String>,
    /// Live integer shares
    #[arg(required_unless_present = "demo_send")]
    shares: Option<u128>,
    /// Live recipient's full SEAL address
    #[arg(required_unless_present = "demo_send")]
    recipient: Option<String>,
    /// Live payment file for the receiver
    #[arg(long, required_unless_present = "demo_send")]
    output: Option<PathBuf>,
    /// Final delivery without a claim. Cannot be reclaimed
    #[arg(long)]
    direct: bool,
    #[command(flatten)]
    execution: Execution,
    /// Sandbox position, e.g. USDC:aave
    #[arg(long)]
    from: Option<String>,
    /// Sandbox recipient target in decimal tokens, e.g. 10.50
    #[arg(long, conflicts_with = "max", allow_negative_numbers = true)]
    amount: Option<String>,
    /// Spend the available sandbox balance including fees
    #[arg(long)]
    max: bool,
    /// Sandbox contact handle, e.g. @alex
    #[arg(long)]
    to: Option<String>,
    /// Sandbox route (default relayer)
    #[arg(long, value_parser = ["relayer"])]
    via: Option<String>,
    /// Reuse the same sandbox review after an interruption
    #[arg(long)]
    request_id: Option<String>,
    /// Sandbox JSON request from a file or - for stdin
    #[arg(long, conflicts_with_all = ["from", "amount", "max", "to", "via", "request_id", "direct"])]
    input: Option<PathBuf>,
}

#[derive(Clone, Copy, PartialEq, Eq, clap::ValueEnum)]
enum Role {
    /// A payment file for this account (pending, link or direct)
    Recipient,
    /// A relayer's fee ledger, for a raw-key fee account
    Fee,
    /// A direct payment to this account's SEAL address (the same as recipient)
    Direct,
}

#[derive(Subcommand)]
enum IntentCommand {
    /// Review an intent. Execution may pay to commit a root before proving
    Create(CreateIntent),
    /// Show this account's intents and their status
    List,
    /// Write a complete intent to a file for an order hub or a solver
    Export { id: B256, output: PathBuf },
    /// Check one to eight intent files against the chain and price a fill now
    Quote { files: Vec<PathBuf> },
    /// Fill one to eight intent files from this signer's public token balances
    Fill {
        files: Vec<PathBuf>,
        #[command(flatten)]
        execution: Execution,
    },
    /// Cancel an intent by spending one of its notes in a transfer to this account
    Cancel {
        id: B256,
        #[command(flatten)]
        execution: Execution,
    },
}

#[derive(Args)]
struct CreateIntent {
    /// Position to sell
    sell: String,
    /// Position that receives the proceeds as a private note
    buy: String,
    /// Shares of the sold position
    shares: u128,
    /// Buy tokens credited for a fill at the start of the auction
    #[arg(long)]
    start_amount: u128,
    /// Buy tokens credited at the end of the auction. Defaults to the start amount, a limit order
    #[arg(long)]
    floor_amount: Option<u128>,
    /// Seconds from the latest block until the price starts to fall
    #[arg(long, default_value_t = 20)]
    delay: u64,
    /// Seconds over which the price falls from the start amount to the floor
    #[arg(long, default_value_t = 120)]
    duration: u64,
    /// Seconds the intent stays fillable at the floor before it expires
    #[arg(long, default_value_t = 60)]
    hold: u64,
    #[command(flatten)]
    execution: Execution,
}

#[derive(Subcommand)]
enum FeesCommand {
    /// Merge and withdraw fee notes immediately. Use --dry-run for review
    Claim {
        #[arg(long)]
        recipient: Address,
        /// Positions to claim. Defaults to every position holding notes
        #[arg(long = "position")]
        positions: Vec<String>,
        #[arg(long)]
        dry_run: bool,
    },
}

#[derive(Subcommand)]
enum RfqCommand {
    /// Check the configured private maker and advertised markets, without a wallet
    Makers,
    /// Review a sale locally. Add --request and the review ID to ask a private maker
    Quote(rfq::Ask),
    /// Review an exact private quote or submit its proof with explicit approval
    Accept(rfq::Accept),
    /// Check the adapter settlement and wallet credit on chain without querying a maker
    Status {
        trade_hash: B256,
        /// Confirmations required before preparing a proceeds withdrawal
        #[arg(long,value_parser=clap::value_parser!(u32).range(1..))]
        confirmations: u32,
    },
    /// Create a precommitment an RFQ counterparty pays its note to
    Precommitment {
        #[arg(long)]
        position: String,
    },
    /// Prove a leg, reserving notes until its deadline. May pay to commit a root
    Leg {
        #[arg(long)]
        position: String,
        #[arg(long)]
        shares: u128,
        /// The counterparty's precommitment, paid by output 0
        #[arg(long)]
        to_precommitment: String,
        /// No longer used: notes of this pool have no salt
        #[arg(long, hide = true)]
        salt: Option<String>,
        #[arg(long)]
        trade_hash: B256,
        #[arg(long)]
        adapter: Address,
        #[arg(long)]
        deadline: u64,
        /// Commitments of the notes to spend, comma-separated
        #[arg(long)]
        notes: Option<String>,
        /// The root of the counterparty's leg, when it was proved first. A maker's leg runs
        /// first in `RfqAdapter.settle`: it names this root when it holds the leg's notes, so a
        /// taker's leg proved against the pool's current root is committed, not left behind
        #[arg(long)]
        counterparty_root: Option<B256>,
        /// Save the expected payment with the leg. Use this account's RFQ precommitment.
        #[arg(long, num_args = 3, value_names = ["POSITION", "SHARES", "PRECOMMITMENT"])]
        receive: Vec<String>,
    },
    /// Record the note a settled trade paid to one of this account's precommitments
    Receive {
        #[arg(long)]
        position: String,
        #[arg(long)]
        shares: u128,
        /// No longer used: notes of this pool have no salt
        #[arg(long, hide = true)]
        salt: Option<String>,
        /// The precommitment it pays, from `rfq precommitment`
        #[arg(long)]
        precommitment: String,
    },
}

/// The Ethereum key that signs, sends and encrypts the wallet file.
fn signer(cli: &Cli) -> Result<Secp256k1Signer> {
    if let Some(path) = &cli.key_file {
        return rpc::signer(path);
    }
    if cli.raw_keys {
        return Zeroizing::new(
            std::env::var("SEAL_SENDER_PRIVATE_KEY")
                .context("--raw-keys needs --key-file or SEAL_SENDER_PRIVATE_KEY to send")?,
        )
        .trim()
        .parse()
        .map_err(|_| anyhow!("invalid SEAL_SENDER_PRIVATE_KEY"));
    }
    Err(Problem::new(
        "signer_required",
        "This live action requires --key-file or SEAL_KEY_FILE.",
    )
    .field("keyFile")
    .next(json!({"action":"doctor"}))
    .into())
}

/// `SEAL_FEE_SPEND_KEY`: eight canonical KoalaBear elements, comma-separated or a JSON array.
fn raw_spend_key() -> Result<[u32; 8]> {
    let text = Zeroizing::new(
        std::env::var("SEAL_FEE_SPEND_KEY").context("--raw-keys needs SEAL_FEE_SPEND_KEY")?,
    );
    let values: Vec<u32> = text
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .split(',')
        .map(|x| x.trim().parse::<u32>())
        .collect::<Result<_, _>>()
        .map_err(|_| anyhow!("SEAL_FEE_SPEND_KEY is eight canonical field elements"))?;
    let key: [u32; 8] = values
        .try_into()
        .map_err(|_| anyhow!("SEAL_FEE_SPEND_KEY is eight canonical field elements"))?;
    let _ = canonical(key)?;
    Ok(key)
}

fn words_from_file(path: &Path) -> Result<Zeroizing<String>> {
    words::read_recovery_text(&Zeroizing::new(read_limited(path, 200_000)?))
}

/// The words on standard input: a terminal is asked for them, and a pipe is read to its end.
fn words_from_stdin(interactive: bool) -> Result<Zeroizing<String>> {
    use std::io::{BufRead, Read};
    let stdin = std::io::stdin();
    let mut text = Zeroizing::new(String::new());
    if interactive && stdin.is_terminal() {
        eprintln!("Enter your 24 recovery words, on one line or several:");
        let mut lines = stdin.lock();
        let count = |text: &str| {
            text.split(|c: char| !c.is_alphabetic())
                .filter(|w| !w.is_empty())
                .count()
        };
        while count(&text) < 24 && text.len() <= 200_000 {
            if lines.read_line(&mut text)? == 0 {
                break;
            }
        }
    } else {
        stdin.lock().take(200_001).read_to_string(&mut text)?;
        ensure!(text.len() <= 200_000, "input is too large");
    }
    words::read_recovery_text(&text)
}

/// The chain, the wallet file (locked for writers) and its state, and the signer.
struct Opened {
    chain: Chain,
    store: Store,
    state: State,
    signer: Secp256k1Signer,
}

fn open(cli: &Cli, chain: Chain) -> Result<Opened> {
    let signer = signer(cli)?;
    let key = Zeroizing::new(signer.to_bytes().0);
    let store = if matches!(cli.command, Command::Wallet { .. }) {
        Store::reader(&cli.db, &key, chain.chain_id(), chain.pool)
    } else {
        Store::open(&cli.db,&key,chain.chain_id(),chain.pool)
        .map_err(|e| {
            if e.downcast_ref::<std::io::Error>().is_some_and(|io|io.kind() == std::io::ErrorKind::WouldBlock) {
                // A different live process might be making the very payment
                // the caller is asking for. Do not invite a blind replay.
                let mut problem = Problem::new("wallet_busy",
                    "Another process is using this wallet. Check its result before retrying a live action.")
                    .next(json!({"action":"balance"}));
                problem.retryable = matches!(cli.command, Command::Balance {..} | Command::Sync {..});
                problem.into()
            } else { e }
        })?
    };
    let state = store.load()?;
    Ok(Opened {
        chain,
        store,
        state,
        signer,
    })
}

/// The account's keys: the raw key, the words given, or the words saved.
fn keys(cli: &Cli, o: &mut Opened) -> Result<Keys> {
    if cli.raw_keys {
        let key = raw_spend_key()?;
        match &o.state.secret {
            None => o.state.secret = Some(Secret::RawKey(key)),
            Some(Secret::RawKey(k)) => ensure!(
                *k == key,
                "this wallet file holds another fee key; choose another --db"
            ),
            Some(Secret::Words(_)) => bail!("this wallet file holds an account of words"),
        }
        return Ok(Keys::Raw {
            sk: canonical(key)?,
        });
    }
    let saved = match &o.state.secret {
        Some(Secret::Words(w)) => Some(Zeroizing::new(w.clone())),
        Some(Secret::RawKey(_)) => {
            bail!("this wallet file holds a raw-key account: add --raw-keys")
        }
        None => None,
    };
    let words = match &cli.words_file {
        Some(path) => {
            let words = words_from_file(path)?;
            ensure!(
                saved.as_ref().is_none_or(|s| **s == *words),
                "this wallet file holds another account; choose another --db"
            );
            words
        }
        None => saved.ok_or_else(|| Problem::new("account_required",
            "This wallet has no account. Use `seal account new --words-out FILE` or `seal --words-file FILE account import --words`.")
            .next(json!({"action":"account.new","requiresApproval":true}))
            .next(json!({"action":"account.import","requiresApproval":true})))?,
    };
    Keys::from_words(&words, o.chain.chain_id(), o.chain.pool)
}

/// Strict, bounded JSON input from an explicit file or standard input. Do not
/// echo any untrusted field or path (including Serde's unknown-field errors).
fn read_input<T: serde::de::DeserializeOwned>(
    path: &Path,
    invalid: impl Fn() -> Problem,
) -> Result<T> {
    use std::io::Read;
    const LIMIT: usize = 16 * 1024;
    let text = if path == Path::new("-") {
        let mut text = String::new();
        std::io::stdin()
            .lock()
            .take(LIMIT as u64 + 1)
            .read_to_string(&mut text)
            .map_err(|_| invalid())?;
        if text.len() > LIMIT {
            return Err(invalid().into());
        }
        text
    } else {
        crate::ops::read_limited(path, LIMIT).map_err(|_| invalid())?
    };
    if !text.trim_start().starts_with('{') {
        return Err(invalid().into());
    }
    serde_json::from_str(&text).map_err(|_| invalid().into())
}

fn check_profile(matches: &clap::ArgMatches) -> Result<()> {
    if [
        "config",
        "rpc_url",
        "key_file",
        "words_file",
        "db",
        "raw_keys",
        "profiles",
    ]
    .into_iter()
    .any(|id| matches.value_source(id) == Some(ValueSource::CommandLine))
    {
        return Err(Problem::new(
            "profile_conflict",
            "Remove live deployment and wallet options when using a sandbox.",
        )
        .field("profile")
        .usage()
        .into());
    }
    Ok(())
}

async fn execute(cli: &Cli, matches: &clap::ArgMatches) -> Result<Value> {
    let check = match &cli.command {
        Command::Outcome { action } => match action {
            outcome::OutcomeCommand::List => return outcome::plan(None),
            outcome::OutcomeCommand::Plan(plan) => return outcome::plan(Some(plan)),
            outcome::OutcomeCommand::Check(request) => Some(request),
        },
        _ => None,
    };
    let explicit = |id| matches.value_source(id) == Some(ValueSource::CommandLine);
    if cli.profile.is_some()
        || matches!(
            cli.command,
            Command::Sandbox { .. } | Command::Operation { .. }
        )
    {
        check_profile(matches)?;
        return sandbox::execute(cli);
    }
    if let Command::Skill { action } = &cli.command {
        return skill::run(action);
    }
    if let Command::Payment {
        action: PaymentCommand::Send(send),
    } = &cli.command
        && send.position.is_none()
    {
        return Err(Problem::sandbox_required().into());
    }
    if let Command::Doctor { check_rpc } = &cli.command {
        return diagnostics::doctor(cli, *check_rpc).await;
    }
    let mut export_password = None;
    let mut import_file = None;
    if let Command::Account { action } = &cli.command {
        match action {
            AccountCommand::Encrypt(file) => return file.run(true, cli.json),
            AccountCommand::Decrypt(file) => return file.run(false, cli.json),
            AccountCommand::Export { protection, .. } if protection.requested() => {
                export_password = Some(protection.read(true, cli.json)?);
            }
            AccountCommand::Import {
                input: Some(path),
                protection,
                ..
            } => {
                // Authenticate the entire transfer before taking the wallet lock or contacting an RPC.
                let password = protection
                    .requested()
                    .then(|| protection.read(false, cli.json))
                    .transpose()?;
                import_file = Some(transport::account_file(path, password)?);
            }
            AccountCommand::New { words_out: None }
                if cli.json || !std::io::stdout().is_terminal() =>
            {
                return Err(Problem::new(
                    "private_output_required",
                    "Choose a new private file with --words-out FILE before creating an account.",
                )
                .field("wordsOut")
                .usage()
                .into());
            }
            AccountCommand::Import { words: true, .. }
                if cli.json
                    && (cli.words_file.is_none()
                        || (cli.words_file.as_deref() == Some(Path::new("-"))
                            && !explicit("words_file"))) =>
            {
                return Err(Problem::new(
                    "private_input_required",
                    "Pass --words-file FILE or --words-file - to read standard input explicitly.",
                )
                .field("wordsFile")
                .usage()
                .into());
            }
            _ => {}
        }
    }
    let config = diagnostics::deployment(cli)?;
    let status = check.map(outcome::Check::status);
    let deposit = match &cli.command {
        Command::DepositAddress { action } => Some(action),
        _ => status.as_ref(),
    };
    if let Some(action) = deposit {
        deposit_address::preflight(&config, action, cli.raw_keys)?;
    }
    let chain = Chain::new(config, cli.rpc_url.clone()).map_err(|_| {
        Problem::new(
            "rpc_required",
            "Provide an HTTP or HTTPS RPC in the deployment or SEAL_RPC_URL.",
        )
        .field("rpcUrl")
    })?;
    if let Command::Capabilities = &cli.command {
        return diagnostics::capabilities(&chain).await;
    }
    if let Command::Invoice { action } = &cli.command {
        return deposit_address::invoice::verify(&chain, action).await;
    }
    if let Command::Rfq { action } = &cli.command {
        match action {
            RfqCommand::Makers => return rfq::makers(&chain).await,
            RfqCommand::Quote(_) | RfqCommand::Accept(_) | RfqCommand::Status { .. }
                if !deposit_address::supported(chain.chain_id()) =>
            {
                return Err(Problem::new(
                    "unsupported_network",
                    "Hosted quotes require a supported local fork or Sepolia.",
                )
                .into());
            }
            _ => {}
        }
    }
    if let Command::Positions = &cli.command {
        diagnostics::check_chain(&chain).await?;
        let mut positions = Vec::new();
        for listed in chain::registered(&chain).await? {
            let total = chain
                .rpc
                .call(
                    chain.pool,
                    crate::abi::SealPool::totalSharesCall { id: listed.id },
                    "latest",
                )
                .await?;
            let mut row = listed.json(&chain.config);
            row["totalShares"] = json!(total.to_string());
            positions.push(row);
        }
        return Ok(
            json!({"chainId": chain.chain_id(), "pool": chain.pool, "positions": positions}),
        );
    }
    if let Command::Intent { action } = &cli.command {
        let solver = ops::Solver { chain: &chain };
        match action {
            IntentCommand::Quote { files } => {
                diagnostics::check_chain(&chain).await?;
                return solver.quote(files).await;
            }
            IntentCommand::Fill { files, execution } if !execution.execute => {
                diagnostics::check_chain(&chain).await?;
                return solver.fill(files, None).await;
            }
            _ => {}
        }
    }
    // Verify the network before touching deposit address recovery material.
    let mut o = if deposit.is_some() {
        diagnostics::check_chain(&chain).await?;
        open(cli, chain)?
    } else {
        let wallet = open(cli, chain)?;
        diagnostics::check_chain(&wallet.chain).await?;
        wallet
    };
    match &cli.command {
        Command::Intent {
            action: IntentCommand::Fill { files, .. },
        } => {
            return ops::Solver { chain: &o.chain }
                .fill(files, Some(&o.signer))
                .await;
        }
        Command::Account {
            action: AccountCommand::New { words_out },
        } => {
            ensure!(!cli.raw_keys, "a raw-key account has no words");
            ensure!(
                o.state.secret.is_none(),
                "this wallet file already holds an account; choose another --db"
            );
            let phrase = words::new_phrase();
            if let Some(path) = words_out {
                write_new_private(path, format!("{}\n", *phrase).as_bytes())?;
            }
            o.state.secret = Some(Secret::Words(phrase.to_string()));
            let keys = Keys::from_words(&phrase, o.chain.chain_id(), o.chain.pool)?;
            let mut w = Wallet::new(o.chain, o.store, o.state, o.signer, keys);
            w.sync().await?;
            let mut out = address_json(&w)?;
            match words_out {
                Some(path) => out["wordsFile"] = json!(path),
                None => out["words"] = json!(*phrase),
            }
            return Ok(out);
        }
        Command::Account {
            action: AccountCommand::Import { input: None, .. },
        } => {
            ensure!(!cli.raw_keys, "a raw-key account has no words");
            let phrase = match &cli.words_file {
                Some(path) if path == Path::new("-") => words_from_stdin(!cli.json)?,
                Some(path) => words_from_file(path)?,
                None => words_from_stdin(true)?,
            };
            match &o.state.secret {
                Some(Secret::Words(w)) => ensure!(
                    **w == *phrase,
                    "this wallet file holds another account; choose another --db"
                ),
                Some(Secret::RawKey(_)) => bail!("this wallet file holds a raw-key account"),
                None => o.state.secret = Some(Secret::Words(phrase.to_string())),
            }
            let keys = Keys::from_words(&phrase, o.chain.chain_id(), o.chain.pool)?;
            let mut w = Wallet::new(o.chain, o.store, o.state, o.signer, keys);
            let mut out = w.balances().await?;
            out["account"] = address_json(&w)?;
            return Ok(out);
        }
        _ => {}
    }
    let keys = keys(cli, &mut o)?;
    let mut w = Wallet::new(o.chain, o.store, o.state, o.signer, keys);
    if let Some(action) = deposit {
        return deposit_address::execute(&mut w, action, check).await;
    }
    match &cli.command {
        Command::Positions
        | Command::Doctor { .. }
        | Command::Invoice { .. }
        | Command::Wallet { .. }
        | Command::Capabilities
        | Command::Describe { .. }
        | Command::Skill { .. }
        | Command::Outcome { .. }
        | Command::DepositAddress { .. }
        | Command::Operation { .. }
        | Command::Sandbox { .. } => unreachable!(),
        Command::Balance {
            asset: Some(asset),
            notes,
        } => diagnostics::filter_balance(w.balances().await?, asset, *notes),
        Command::Balance { asset: None, .. } => w.balances().await,
        Command::Sync { rescan } => {
            if *rescan {
                w.rescan();
            }
            w.balances().await
        }

        Command::Account { action } => match action {
            AccountCommand::Address => address_json(&w),
            AccountCommand::Encrypt(_) | AccountCommand::Decrypt(_) => unreachable!(),
            AccountCommand::New { .. } | AccountCommand::Import { input: None, .. } => {
                unreachable!()
            }
            AccountCommand::Import {
                input: Some(path), ..
            } => {
                let vault = vault(&w)?;
                let bytes = import_file.as_deref().expect("validated import file");
                let other = store::import(path, bytes, &vault, w.chain.chain_id(), w.chain.pool)?;
                let found = other.is_some();
                if let Some(other) = other {
                    w.state.merge(other);
                    w.save()?;
                }
                let mut out = w.balances().await?;
                // A file of the same words may hold only other pools' records.
                out["imported"] = json!(found);
                Ok(out)
            }
            AccountCommand::Export { output, .. } => {
                let vault = vault(&w)?;
                let now = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)?
                    .as_millis() as u64;
                let bytes = store::export(&vault, w.chain.chain_id(), w.chain.pool, &w.state, now)?;
                transport::write_export(output, bytes, export_password)
            }
        },
        Command::Deposit {
            position,
            assets,
            min_shares,
            execution,
        } => {
            w.deposit(
                parse_position(position)?,
                *assets,
                *min_shares,
                execution.execute,
            )
            .await
        }
        Command::Withdraw {
            position,
            shares,
            recipient,
            from_note,
            min_assets,
            execution,
        } => {
            w.withdraw(
                parse_position(position)?,
                *shares,
                *recipient,
                *from_note,
                *min_assets,
                execution.execute,
            )
            .await
        }
        Command::Convert {
            source,
            destination,
            shares,
            from_note,
            min_shares,
            execution,
        } => {
            w.convert(
                parse_position(source)?,
                parse_position(destination)?,
                *shares,
                *from_note,
                *min_shares,
                execution.execute,
            )
            .await
        }
        Command::Consolidate {
            position,
            execution,
        } => {
            w.consolidate_position(parse_position(position)?, execution.execute)
                .await
        }
        Command::Payment { action } => match action {
            PaymentCommand::Send(send) => {
                w.payment_send(
                    parse_position(send.position.as_deref().context("missing position")?)?,
                    send.shares.context("missing shares")?,
                    send.recipient.as_deref().context("missing recipient")?,
                    send.output.as_deref().context("missing --output")?,
                    send.direct,
                    send.execution.execute,
                )
                .await
            }
            PaymentCommand::Link {
                position,
                shares,
                output,
                execution,
            } => {
                w.payment_link(
                    parse_position(position)?,
                    *shares,
                    output,
                    execution.execute,
                )
                .await
            }
            PaymentCommand::Import { input, role } => {
                let role = match role {
                    Role::Fee => "fee",
                    Role::Recipient | Role::Direct => "recipient",
                };
                w.payment_import(input, role).await
            }
            PaymentCommand::Export { commitment, output } => w.payment_export(commitment, output),
            PaymentCommand::List => w.payment_list().await,
            PaymentCommand::Claim {
                commitment,
                execution,
            } => w.claim(commitment, false, execution.execute).await,
            PaymentCommand::Reclaim {
                commitment,
                execution,
            } => w.claim(commitment, true, execution.execute).await,
        },
        Command::Intent { action } => match action {
            IntentCommand::Create(c) => {
                w.intent_create(
                    parse_position(&c.sell)?,
                    parse_position(&c.buy)?,
                    c.shares,
                    c.start_amount,
                    c.floor_amount,
                    c.delay,
                    c.duration,
                    c.hold,
                    c.execution.execute,
                )
                .await
            }
            IntentCommand::List => w.intent_list().await,
            IntentCommand::Export { id, output } => w.intent_export(*id, output),
            IntentCommand::Quote { .. } | IntentCommand::Fill { .. } => unreachable!(),
            IntentCommand::Cancel { id, execution } => {
                w.intent_cancel(*id, execution.execute).await
            }
        },
        Command::Fees {
            action:
                FeesCommand::Claim {
                    recipient,
                    positions,
                    dry_run,
                },
        } => {
            let ids = positions
                .iter()
                .map(|p| parse_position(p))
                .collect::<Result<Vec<_>>>()?;
            w.fees_claim(*recipient, &ids, *dry_run).await
        }
        Command::Rfq { action } => match action {
            RfqCommand::Makers => unreachable!(),
            RfqCommand::Quote(ask) => rfq::quote(&mut w, ask).await,
            RfqCommand::Accept(accept) => rfq::accept(&mut w, accept).await,
            RfqCommand::Status {
                trade_hash,
                confirmations,
            } => rfq::status(&mut w, *trade_hash, *confirmations).await,
            RfqCommand::Precommitment { position } => {
                let id = parse_position(position)?;
                w.precommitment("rfq", Some(id))
            }
            RfqCommand::Leg {
                position,
                shares,
                to_precommitment,
                trade_hash,
                adapter,
                deadline,
                notes,
                counterparty_root,
                receive,
                ..
            } => {
                let payment = match receive.as_slice() {
                    [] => None,
                    [position, shares, pre] => Some(ops::RfqPayment {
                        position: parse_position(position)?,
                        shares: shares.parse().context("invalid receiving shares")?,
                        precommitment: B256::from(crate::wallet::parse_uint(pre)?),
                    }),
                    _ => bail!("give --receive once with POSITION SHARES PRECOMMITMENT"),
                };
                w.rfq_leg(
                    parse_position(position)?,
                    *shares,
                    to_precommitment,
                    *trade_hash,
                    *adapter,
                    *deadline,
                    notes.as_deref(),
                    None,
                    *counterparty_root,
                    payment,
                )
                .await
            }
            RfqCommand::Receive {
                position,
                shares,
                precommitment,
                ..
            } => {
                w.rfq_receive(parse_position(position)?, *shares, precommitment)
                    .await
            }
        },
        Command::Exit { to, dry_run } => w.exit(*to, *dry_run).await,
    }
}

fn vault(w: &Wallet) -> Result<Zeroizing<[u8; 32]>> {
    match &w.keys {
        Keys::Words { vault, .. } => Ok(vault.clone()),
        Keys::Raw { .. } => bail!("a raw-key account has no words to encrypt an export with"),
    }
}

fn address_json(w: &Wallet) -> Result<Value> {
    let mut out = json!({"address": w.signer.address(),
        "pk": crate::wallet::b256(&w.keys.pk())});
    if let Some(a) = payment_address(w)? {
        out["paymentAddress"] = json!(a);
    }
    if let Keys::Words { viewing, .. } = &w.keys {
        out["viewingKey"] = json!(format!("0x{}", hex::encode(viewing.public().as_bytes())));
    }
    Ok(out)
}

pub async fn run() -> ExitCode {
    let args: Vec<_> = std::env::args_os().collect();
    if args.len() == 1 {
        println!(
            "SEAL {} · Private accounts\n\n{}\nUse `seal --help` for all commands.",
            env!("CARGO_PKG_VERSION"),
            discovery::quick_start()
        );
        return ExitCode::SUCCESS;
    }
    if args.len() == 2 && args[1] == "--json" {
        return discovery::show(&[], true);
    }
    let matches = match Cli::command().try_get_matches_from(&args) {
        Ok(matches) => matches,
        Err(error) => return discovery::parse_error(&args, error),
    };
    let cli = match Cli::from_arg_matches(&matches) {
        Ok(cli) => cli,
        Err(error) => return discovery::parse_error(&args, error),
    };
    if let Command::Describe { command } = &cli.command {
        return discovery::show(command, cli.json);
    }
    if let Command::Wallet { action } = &cli.command {
        if cli.profile.is_some()
            && let Err(err) = check_profile(&matches)
        {
            return output::finish(cli.json, Err(err));
        }
        return match action {
            browser::Action::Show {
                limit,
                include_closed,
            } => output::finish(
                cli.json,
                browser::snapshot(&cli, *limit, *include_closed).await,
            ),
            browser::Action::Open(args) => match browser::serve(&cli, args).await {
                Ok(()) => ExitCode::SUCCESS,
                Err(err) => output::finish(cli.json, Err(err)),
            },
        };
    }
    output::finish(cli.json, execute(&cli, &matches).await)
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::CommandFactory;

    #[test]
    fn the_command_line_is_consistent() {
        Cli::command().debug_assert();
    }

    /// The relayer's invocations still parse (its `--profiles` and `--salt` are ignored).
    #[test]
    fn relayer_invocations_parse() {
        for args in [
            "seal --json --config d.json --db w --profiles p --key-file k balance",
            "seal --json --config d.json rfq precommitment --position 0x0000000000000000000000000000000000000001",
            "seal --json rfq leg --position 0x01 --shares 5 --to-precommitment 7 --salt 1 \
             --trade-hash 0x0000000000000000000000000000000000000000000000000000000000000001 \
             --adapter 0x0000000000000000000000000000000000000002 --deadline 9 --notes 1,2",
            "seal --json rfq leg --position 0x01 --shares 5 --to-precommitment 7 \
             --trade-hash 0x0000000000000000000000000000000000000000000000000000000000000001 \
             --adapter 0x0000000000000000000000000000000000000002 --deadline 9 --receive eth 3 9",
            "seal --json rfq receive --position 0x01 --shares 5 --salt 3 --precommitment 7",
            "seal --json intent create 0x01 0x02 5 --start-amount 9 --floor-amount 8 --duration 60 --execute",
            "seal --json --raw-keys payment import --role fee ledger.json",
            "seal --json --raw-keys fees claim --recipient 0x0000000000000000000000000000000000000002 --position 0x01",
            "seal --json account new --words-out w.txt",
            "seal --json deposit 0x01 100 --min-shares 99 --execute",
        ] {
            Cli::try_parse_from(args.split_whitespace()).unwrap_or_else(|e| panic!("{args}: {e}"));
        }
    }
}
