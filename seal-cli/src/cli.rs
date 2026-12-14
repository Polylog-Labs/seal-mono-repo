//! `seal`: the command line, its JSON envelope, and opening the account.

use std::{
    path::{Path, PathBuf},
    process::ExitCode,
};

use alloy::{
    primitives::{Address, B256, U256},
    signers::local::Secp256k1Signer,
};
use anyhow::{Context, Result, anyhow, bail, ensure};
use clap::{Args, Parser, Subcommand};
use serde_json::{Value, json};
use zeroize::Zeroizing;

use crate::{
    chain::{self, Chain},
    config::Config,
    ops::{self, payment_address, read_limited},
    rpc,
    store::{self, Secret, State, Store},
    util::write_new_private,
    wallet::{Keys, Wallet, canonical, parse_position},
    words,
};

#[derive(Parser)]
#[command(name = "seal", version, about = "Manage a private SEAL account")]
struct Cli {
    /// SEAL deployment JSON, with a sealPool section
    #[arg(long, env = "SEAL_CONFIG", global = true)]
    config: Option<PathBuf>,
    /// RPC override
    // An RPC URL can carry a provider key, so help never prints the environment's value.
    #[arg(long, env = "SEAL_RPC_URL", hide_env_values = true, global = true)]
    rpc_url: Option<String>,
    /// Path to a hex Ethereum signing key. It signs and pays for transactions and encrypts the
    /// wallet file; the account's keys come from its 24 words, never from this key
    #[arg(long, env = "SEAL_KEY_FILE", global = true)]
    key_file: Option<PathBuf>,
    /// The account's 24 recovery words: the app's recovery PDF, or a text file holding just the
    /// words. Defaults to the words saved in the wallet file by `account new` or `account import
    /// --words`
    #[arg(long, env = "SEAL_WORDS_FILE", global = true)]
    words_file: Option<PathBuf>,
    /// The wallet file: encrypted, one account on one pool
    #[arg(
        long,
        env = "SEAL_DB",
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
    /// Open the raw-key account in SEAL_FEE_SPEND_KEY (8 canonical KoalaBear elements, such as
    /// a relayer's fee account) instead of an account with words. Transactions are sent and
    /// paid by --key-file, or by SEAL_SENDER_PRIVATE_KEY
    #[arg(long, global = true)]
    raw_keys: bool,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// List the pool's registered idle and Aave positions
    Positions,
    /// Show spendable shares and estimated underlying assets
    Balance,
    /// Read the pool's new logs and show the balances
    Sync,
    /// Create, import, export or show the account
    Account {
        #[command(subcommand)]
        action: AccountCommand,
    },
    /// Deposit underlying token units into a private position
    Deposit {
        position: String,
        assets: U256,
        #[arg(long)]
        min_shares: Option<U256>,
        #[command(flatten)]
        execution: Execution,
    },
    /// Withdraw private shares to an Ethereum address
    Withdraw {
        position: String,
        shares: u128,
        #[arg(long)]
        recipient: Option<Address>,
        #[arg(long)]
        min_assets: Option<U256>,
        #[command(flatten)]
        execution: Execution,
    },
    /// Convert shares between a token's idle and Aave positions
    Convert {
        source: String,
        destination: String,
        shares: u128,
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
    /// Prove and receive private RFQ legs, which the RfqAdapter settles in pairs
    Rfq {
        #[command(subcommand)]
        action: RfqCommand,
    },
    /// Claim received payments and withdraw every position to one address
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
        /// Write the words to this new file instead of printing them
        #[arg(long)]
        words_out: Option<PathBuf>,
    },
    /// Open an account from its 24 words and rebuild it from the chain, or add this pool's records
    /// from an account file (`account export`, or the web app's) to this account
    Import {
        /// An account file the same words wrote: `account export`, or the web app's
        #[arg(conflicts_with = "words", required_unless_present = "words")]
        input: Option<PathBuf>,
        /// Take the 24 words from --words-file, or from standard input
        #[arg(long)]
        words: bool,
    },
    /// Write what the words cannot rebuild (received notes, handed-out precommitments, sent
    /// payments, intents) to an account file only the words open; the web app opens it too
    Export { output: PathBuf },
}

#[derive(Subcommand)]
enum PaymentCommand {
    /// Pay a SEAL address: reclaimable by default (the receiver claims it; you can take it back
    /// seven days after its root if unclaimed), or final with --direct
    Send {
        position: String,
        shares: u128,
        /// The receiver's SEAL address (`account address`), `SEAL_` and 1,753 letters
        recipient: String,
        /// Where the payment file for the receiver is written
        #[arg(long)]
        output: PathBuf,
        /// A final ordinary note to the address's key with a fresh blind (sent in the memo and the
        /// file): it lands in the receiver's balance with no claim and cannot be reclaimed
        #[arg(long)]
        direct: bool,
        #[command(flatten)]
        execution: Execution,
    },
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
    Export {
        commitment: String,
        output: PathBuf,
    },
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
    /// Prove an intent and save it locally. Nothing is sent onchain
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
    /// Merge each position's fee notes and withdraw them to the recipient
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
    /// Create a precommitment an RFQ counterparty pays its note to
    Precommitment {
        #[arg(long)]
        position: String,
    },
    /// Prove a leg bound to a trade hash, with the adapter as executor. Nothing is sent onchain;
    /// its notes stay reserved until its deadline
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
    bail!("--key-file is required")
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
fn words_from_stdin() -> Result<Zeroizing<String>> {
    use std::io::{BufRead, IsTerminal, Read};
    let stdin = std::io::stdin();
    let mut text = Zeroizing::new(String::new());
    if stdin.is_terminal() {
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

/// The chain, the wallet file (locked) and its state, and the signer.
struct Opened {
    chain: Chain,
    store: Store,
    state: State,
    signer: Secp256k1Signer,
}

fn open(cli: &Cli, config: Config) -> Result<Opened> {
    let chain = Chain::new(config, cli.rpc_url.clone())?;
    let signer = signer(cli)?;
    let store = Store::open(&cli.db, &signer.to_bytes().0, chain.chain_id(), chain.pool)?;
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
        None => saved.context(
            "this wallet has no account: run `seal account new`, or `seal account import --words`",
        )?,
    };
    Keys::from_words(&words, o.chain.chain_id(), o.chain.pool)
}

async fn execute(cli: &Cli) -> Result<Value> {
    let config = Config::read(cli.config.as_deref().context("--config is required")?)?;
    if let Command::Positions = &cli.command {
        let chain = Chain::new(config, cli.rpc_url.clone())?;
        chain.check_chain().await?;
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
    let mut o = open(cli, config)?;
    o.chain.check_chain().await?;
    let solver = ops::Solver {
        chain: &o.chain,
        signer: &o.signer,
    };
    match &cli.command {
        Command::Intent {
            action: IntentCommand::Quote { files },
        } => return solver.quote(files).await,
        Command::Intent {
            action: IntentCommand::Fill { files, execution },
        } => return solver.fill(files, execution.execute).await,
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
                Some(path) => words_from_file(path)?,
                None => words_from_stdin()?,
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
    match &cli.command {
        Command::Positions => unreachable!(),
        Command::Balance | Command::Sync => w.balances().await,
        Command::Account { action } => match action {
            AccountCommand::Address => address_json(&w),
            AccountCommand::New { .. } | AccountCommand::Import { input: None, .. } => {
                unreachable!()
            }
            AccountCommand::Import {
                input: Some(path), ..
            } => {
                let vault = vault(&w)?;
                let bytes = std::fs::read(path)
                    .with_context(|| format!("cannot read {}", path.display()))?;
                let other = store::import(path, &bytes, &vault, w.chain.chain_id(), w.chain.pool)?;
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
            AccountCommand::Export { output } => {
                let vault = vault(&w)?;
                let now = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)?
                    .as_millis() as u64;
                let bytes = store::export(&vault, w.chain.chain_id(), w.chain.pool, &w.state, now)?;
                write_new_private(output, &bytes)?;
                Ok(json!({"file": output}))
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
            min_assets,
            execution,
        } => {
            w.withdraw(
                parse_position(position)?,
                *shares,
                *recipient,
                *min_assets,
                execution.execute,
            )
            .await
        }
        Command::Convert {
            source,
            destination,
            shares,
            min_shares,
            execution,
        } => {
            w.convert(
                parse_position(source)?,
                parse_position(destination)?,
                *shares,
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
            PaymentCommand::Send {
                position,
                shares,
                recipient,
                output,
                direct,
                execution,
            } => {
                w.payment_send(
                    parse_position(position)?,
                    *shares,
                    recipient,
                    output,
                    *direct,
                    execution.execute,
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
    let cli = match Cli::try_parse() {
        Ok(cli) => cli,
        Err(error) if error.use_stderr() && std::env::args_os().any(|arg| arg == "--json") => {
            println!(
                "{}",
                json!({"schemaVersion":1,"ok":false,"error":{"code":"invalid_arguments","message":error.to_string()}})
            );
            return ExitCode::from(2);
        }
        Err(error) => error.exit(),
    };
    match execute(&cli).await {
        Ok(data) => {
            if cli.json {
                println!("{}", json!({"schemaVersion":1,"ok":true,"data":data}));
            } else {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&data).expect("JSON output")
                );
            }
            ExitCode::SUCCESS
        }
        Err(error) => {
            let message = format!("{error:#}");
            if cli.json {
                println!(
                    "{}",
                    json!({"schemaVersion":1,"ok":false,"error":{"code":"command_failed","message":message}})
                );
            } else {
                eprintln!("seal: {message}");
            }
            ExitCode::FAILURE
        }
    }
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
