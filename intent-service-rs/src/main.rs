use alloy::{
    primitives::{Address, U256},
    signers::local::Secp256k1Signer,
};
use serde_json::{Map, Value};
use std::{
    collections::BTreeMap,
    env,
    fs::OpenOptions,
    io::{self, Read, Write},
    os::unix::fs::OpenOptionsExt,
    path::PathBuf,
    process::ExitCode,
    str::FromStr,
};
use tokio::signal::{self, unix};
use zeroize::Zeroize;

mod batch;
mod config;
mod crypto;
mod dispenser;
mod domain;
mod runtime;
mod storage;
mod transport;
mod xwing;

fn main() -> ExitCode {
    let service = tokio::runtime::Runtime::new().expect("start the service runtime");
    let result = service.block_on(run());
    // Aborting a supervisor schedules its cancellation. Give Tokio time to drop the
    // child handles before exiting, or Tor and Kubo can outlive us and hold both
    // repositories across a restart. Never wait indefinitely on blocking work.
    service.shutdown_timeout(std::time::Duration::from_secs(2));
    if let Err(error) = result {
        // Print only typed static context, never provider/database error chains.
        if let Some(failure) = error.downcast_ref::<config::ConfigurationFailure>() {
            eprintln!("Intent service command failed: {failure}");
        } else if let Some(failure) = error.downcast_ref::<runtime::standalone::StartupFailure>() {
            eprintln!("Intent service command failed: {failure}");
        } else {
            eprintln!(
                "Intent service command failed; check its configuration and service availability."
            );
        }
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}

async fn run() -> anyhow::Result<()> {
    // Preserve an explicit launcher choice before loading a private environment.
    let inherited_subsidy = env::var_os("SEAL_SUBSIDIZE_TESTNET_GAS");
    if let Some(run) = env::var_os("SEAL_DEPLOYMENT_RUN")
        .or_else(|| env::var_os("SEAL_TESTNET_RUN"))
        .filter(|run| !run.is_empty())
    {
        let _ = runtime::standalone::LAUNCHER_RUN.set(run.into());
    }
    let mut args = env::args().skip(1);
    let mut command = args.next().unwrap_or_else(|| "help".into());
    let mut env_path = env::current_dir()?.join(".env");
    let explicit_env = command == "--env";
    if explicit_env {
        let path = args
            .next()
            .ok_or_else(|| anyhow::anyhow!("Missing environment file"))?;
        // Absolute, as `make run` passes `.env`: rewriting the file syncs its directory, and a
        // bare file name has an empty one.
        env_path = env::current_dir()?.join(path);
        command = args.next().unwrap_or_else(|| "help".into());
        if env_path.exists() || !matches!(command.as_str(), "setup" | "init") {
            runtime::standalone::load_env(&env_path)?;
        }
    }
    match command.as_str() {
        "deployment-directory" => {
            let path = env::var("SEAL_DEPLOYMENT_RUN")?;
            anyhow::ensure!(
                std::path::Path::new(&path).is_absolute() && !path.chars().any(char::is_control),
                "Invalid deployment directory"
            );
            println!("{path}");
        }
        "init" => {
            let executor = match args.collect::<Vec<_>>().as_slice() {
                [] => None,
                [flag, address] if explicit_env && flag == "--executor-address" => {
                    Some(address.parse::<Address>()?)
                }
                _ => anyhow::bail!(runtime::standalone::StartupFailure(
                    "Use init or --env NETWORK.env init --executor-address PUBLIC_ADDRESS."
                )),
            };
            runtime::standalone::initialize(&env::current_dir()?, &env_path, executor)?;
        }
        "run-all" | "check-all" | "simplify-env" if !explicit_env => {
            runtime::networks::supervise(args, &command).await?;
        }
        "network-worker" | "simplify-worker" if explicit_env => {
            let chain = args.next().unwrap_or_default().parse::<u64>()?;
            let directory = PathBuf::from(args.next().unwrap_or_default());
            let mut options = runtime::standalone::RunOptions::parse(args, None)?;
            options.worker = Some(runtime::networks::Worker {
                chain,
                directory,
                simplify: command == "simplify-worker",
            });
            runtime::standalone::run(options, &env_path).await?;
        }
        "setup" => {
            let mut execute = false;
            let mut source = None;
            while let Some(arg) = args.next() {
                match arg.as_str() {
                    "--execute" if !execute => execute = true,
                    "--from-env" if source.is_none() => {
                        source = Some(PathBuf::from(args.next().ok_or_else(|| {
                            anyhow::anyhow!(runtime::standalone::StartupFailure(
                                "--from-env requires the existing private environment path."
                            ))
                        })?));
                    }
                    _ => anyhow::bail!(runtime::standalone::StartupFailure(
                        "Use setup [--execute] [--from-env EXISTING_ENV]."
                    )),
                }
            }
            let root = env::current_dir()?;
            if let Some(source) = source {
                runtime::standalone::setup_from_env(&root, &env_path, &source, execute).await?;
            } else {
                runtime::standalone::setup(&root, &env_path, execute).await?;
            }
        }
        "run" => {
            let options =
                runtime::standalone::RunOptions::parse(args, inherited_subsidy.as_deref())?;
            runtime::standalone::run(options, &env_path).await?;
        }
        // Drops every account and note datum this service stores; see `runtime/reset.rs`.
        "reset" => {
            let mut options = runtime::reset::Options::default();
            while let Some(arg) = args.next() {
                match arg.as_str() {
                    "--execute" => options.execute = true,
                    "--mainnet" => options.mainnet = true,
                    "--pool" if options.pool.is_none() => {
                        options.pool = Some(args.next().unwrap_or_default());
                    }
                    _ => anyhow::bail!(runtime::standalone::StartupFailure(
                        "Use reset [--execute [--pool POOL_ADDRESS] [--mainnet]]."
                    )),
                }
            }
            runtime::reset::run(&env::current_dir()?, &env_path, options).await?;
        }
        "check-handover" => {
            anyhow::ensure!(
                explicit_env && args.next().is_none(),
                runtime::standalone::StartupFailure("Use --env PRIVATE_ENV_FILE check-handover.")
            );
            runtime::standalone::check_handover(&env::current_dir()?, &env_path).await?;
        }
        "check-config" => runtime::standalone::check_config(&env::current_dir()?)?,
        // The operator's pricing in the saved configuration, such as `set serviceMarkupBps=1000`.
        "set" => runtime::standalone::set_policy(
            &env::current_dir()?,
            &args.by_ref().collect::<Vec<_>>(),
        )?,
        // The maker runs inside the relayer, on its routes, and settles through its executor.
        "maker" => anyhow::bail!(
            "The maker runs inside the relayer: set SEAL_MAKER_CONFIG to its configuration and start the relayer with run"
        ),
        "mirror-build-target" => {
            anyhow::ensure!(
                args.next().is_none(),
                "Unexpected mirror-build-target argument"
            );
            if let Some(target) = runtime::mirror::build_target()? {
                println!("{target}");
            }
        }
        "mirror" => {
            anyhow::ensure!(args.next().is_none(), "Unexpected mirror argument");
            runtime::mirror::run_alone(shutdown()).await?;
        }
        "delivery-migrate" => runtime::standalone::migrate_delivery().await?,
        "prepare-run" => {
            anyhow::ensure!(args.next().is_none(), "Unexpected prepare-run argument");
            runtime::reset::upgrade_for_run(&env::current_dir()?, &env_path).await?;
        }
        "postgres" => runtime::standalone::provision_postgres(&env_path).await?,
        "price-feeds" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase", deny_unknown_fields)]
            struct Input {
                chain_id: u64,
                block_number: u64,
                block_hash: String,
                feeds: BTreeMap<String, Vec<config::Feed>>,
            }
            let mut body = Vec::new();
            io::stdin().take(65537).read_to_end(&mut body)?;
            let input: Input = transport::wire::parse(&body, 65536)?;
            anyhow::ensure!(
                !input.feeds.is_empty() && input.feeds.len() <= 128,
                "Invalid feed set"
            );
            let rpc = transport::rpc::Rpc::new()?;
            anyhow::ensure!(
                transport::rpc::number(&rpc.request("eth_chainId", serde_json::json!([])).await?)?
                    == input.chain_id,
                "Wrong oracle chain"
            );
            let block = rpc
                .request(
                    "eth_getBlockByNumber",
                    serde_json::json!([format!("0x{:x}", input.block_number), false]),
                )
                .await?;
            anyhow::ensure!(
                block["hash"] == input.block_hash,
                "Oracle checkpoint mismatch"
            );
            let head = transport::rpc::Head {
                number: input.block_number,
                timestamp: transport::rpc::number(&block["timestamp"])?,
                hash: input.block_hash,
                max_fee: U256::ZERO,
                priority: U256::ZERO,
                base_fee: U256::ZERO,
                next_base_fee: U256::ZERO,
            };
            let mut prices = Map::new();
            for (name, feeds) in input.feeds {
                anyhow::ensure!(
                    name.len() <= 128
                        && feeds.iter().all(|feed| !feed.address.is_zero()
                            && feed.decimals <= 18
                            && (1..=604800).contains(&feed.max_age_seconds)),
                    "Invalid feed policy"
                );
                prices.insert(
                    name,
                    serde_json::json!(rpc.price(&feeds, &head).await?.to_string()),
                );
            }
            rpc.canonical(&head).await?;
            println!("{}", Value::Object(prices));
        }
        "direct-quote" | "direct-evaluate" | "direct-recover" => {
            let mut body = Vec::new();
            io::stdin()
                .take((transport::wire::MAX_BODY + 4096 + 1) as u64)
                .read_to_end(&mut body)?;
            let config = config::Config::load()?;
            let rpc = transport::rpc::Rpc::new()?;
            let quote_key = secret("SEAL_QUOTE_KEY")?;
            let value = if command == "direct-quote" {
                #[derive(serde::Deserialize)]
                #[serde(rename_all = "camelCase", deny_unknown_fields)]
                struct Input {
                    operation: String,
                    fee_position: alloy::primitives::B256,
                    #[serde(default)]
                    new_root: bool,
                }
                let input: Input = transport::wire::parse(&body, 1024)?;
                serde_json::to_value(
                    domain::fee_grid::FeeGrid::default()
                        .direct(
                            &config,
                            &rpc,
                            &quote_key,
                            &domain::stark::FeeKey::load()?,
                            &input.operation,
                            input.fee_position,
                            input.new_root,
                            domain::quote::quote_seconds(&config, &input.operation),
                        )
                        .await?,
                )?
            } else if command == "direct-evaluate" {
                let input: runtime::worker::DirectInput =
                    transport::wire::parse(&body, transport::wire::MAX_BODY + 4096)?;
                if input.enqueue.quote.operation == "deposit" {
                    config.load_deposit_screening().await;
                }
                runtime::worker::evaluate_direct(
                    &config,
                    &rpc,
                    input,
                    &quote_key,
                    &submission_keys()?,
                    &domain::stark::FeeKey::load()?,
                    runtime::worker::Worker::signer(&config)?.as_ref(),
                )
                .await?
            } else {
                runtime::worker::recover_direct(
                    &config,
                    &rpc,
                    transport::wire::parse(&body, transport::wire::MAX_BODY + 4096)?,
                    &quote_key,
                )
                .await?
            };
            println!("{}", serde_json::to_string(&value)?);
        }
        "validate" => {
            let config = config::Config::load()?;
            println!("Intent service configuration valid ({} mode).", config.mode);
            let rpc = transport::rpc::Rpc::new()?;
            let head = rpc.head(&config).await?;
            rpc.verify_deployment(&config, &head).await?;
            println!(
                "RPC chain, deployment bytecode, pool scope, gas policy and head freshness verified."
            );
        }
        "export-fees" => {
            let config = config::Config::load()?;
            let fee_key = domain::stark::FeeKey::load()?;
            // Fee notes the service's journal and its ledger hold. Each is checked against its own
            // opening and exported once. A row that fails a check stops the export.
            let notes = match export_fees(&config, &fee_key).await {
                Ok(notes) => notes,
                Err(error) => {
                    eprintln!("{error}");
                    anyhow::bail!(config::ConfigurationFailure(
                        "A fee note could not be read. No row is skipped, so nothing was exported."
                    ));
                }
            };
            let mut file = OpenOptions::new()
                .create_new(true)
                .write(true)
                .mode(0o600)
                .open(
                    args.next()
                        .ok_or_else(|| anyhow::anyhow!("Private output path required"))?,
                )?;
            // The operator can match these openings against settled outputs on /maker
            // without giving the browser the fee spending key. Keep this file private.
            serde_json::to_writer_pretty(
                &mut file,
                &serde_json::json!({
                    "chainId": config.chain_id,
                    "pool": config.pool,
                    "executor": config.executor,
                    "feePublicKey": fee_key.pk(),
                    "exportedAt": transport::rpc::now() * 1000,
                    "notes": notes,
                }),
            )?;
            file.write_all(b"\n")?;
            file.sync_all()?;
            println!(
                "Fee notes exported. Import them with seal --raw-keys payment import --role fee."
            );
        }
        // The solver alone, beside a `run` service whose environment leaves its key out. It reads
        // the intent book from that service's database.
        "solver" => {
            let config = config::Config::load()?;
            let db = storage::db::connect("SEAL_DATABASE_URL").await?;
            let key = env::var(runtime::solver::KEY).ok();
            let Some(solver) = runtime::solver::start(
                &config,
                transport::rpc::Rpc::new()?,
                db,
                key.as_deref(),
                None,
            )
            .await?
            else {
                anyhow::bail!(config::ConfigurationFailure(
                    "No solver is configured, SEAL_SOLVER_PRIVATE_KEY is missing, or signing is paused."
                ));
            };
            // A standalone solver has no executor to report its operational counters.
            let mut solver = solver;
            let mut interval = tokio::time::interval(std::time::Duration::from_secs(
                runtime::direct::SUMMARY_SECONDS,
            ));
            interval.tick().await;
            let stopped = shutdown();
            tokio::pin!(stopped);
            loop {
                tokio::select! {
                    result = &mut solver => { result?; break; },
                    _ = &mut stopped => break,
                    _ = interval.tick() => runtime::diagnostics::flush(),
                }
            }
            runtime::diagnostics::flush();
        }
        "pin-code" => {
            let config = config::Config::load()?;
            let rpc = transport::rpc::Rpc::new()?;
            let head = rpc.head(&config).await?;
            println!(
                "{}",
                serde_json::to_string_pretty(&rpc.deployment_hashes(&config, &head).await?)?
            );
        }
        "keys" => {
            create_keys(
                args.next()
                    .ok_or_else(|| anyhow::anyhow!("Private output path required"))?,
                true,
                None,
            )?;
        }
        _ => println!(
            "seal-intent-service [--env PRIVATE_ENV_FILE] setup [--execute] [--from-env EXISTING_ENV] | check-config | --env PRIVATE_ENV_FILE check-handover | [--env PRIVATE_ENV_FILE] init [--executor-address PUBLIC_ADDRESS] | check-all DIRECTORY | simplify-env DIRECTORY | run-all DIRECTORY [--testnet] [--subsidize] | [--env PRIVATE_ENV_FILE] run [--testnet|--testnet-if-supported] [--subsidize] | [--env PRIVATE_ENV_FILE] set FIELD=VALUE... | [--env PRIVATE_ENV_FILE] reset [--execute [--pool POOL_ADDRESS] [--mainnet]] | [--env PRIVATE_ENV_FILE] mirror | delivery-migrate | price-feeds | solver | validate | pin-code | keys PRIVATE_OUTPUT | export-fees PRIVATE_OUTPUT"
        ),
    }
    Ok(())
}

fn submission_keys() -> anyhow::Result<crypto::SubmissionKeys> {
    Ok(crypto::SubmissionKeys::new(&zeroize::Zeroizing::new(
        secret("SEAL_SUBMISSION_SEED")?,
    )))
}
/// Every fee note of the configured pool, as the rows `seal --raw-keys payment import --role fee`
/// reads: `{position, shares, blind}`. Each row is checked against the commitment it was recorded
/// under, and exported once.
async fn export_fees(
    config: &config::Config,
    key: &domain::stark::FeeKey,
) -> anyhow::Result<Vec<Value>> {
    let mut found: Vec<(String, String, String)> = Vec::new();
    if let Ok(path) = env::var("SEAL_JOURNAL_PATH").map(PathBuf::from) {
        let identity = runtime::restart::identity(config);
        if let Some(journal) =
            storage::journal::Journal::open(path.clone(), secret("SEAL_JOURNAL_KEY")?, &identity)?
        {
            for (id, payload) in &journal.data.fee_notes {
                found.push(("journal fee notes".into(), id.clone(), payload.clone()));
            }
        }
        for (id, payload) in storage::journal::ledger_notes(config, &path)? {
            found.push(("fee-notes.jsonl".into(), id, payload));
        }
    }
    let mut seen = std::collections::BTreeSet::new();
    let mut rows = Vec::new();
    for (place, id, payload) in found {
        let row: Value = serde_json::from_str(&payload)
            .map_err(|_| anyhow::anyhow!("{place} row {id}: is not a fee note row"))?;
        let commitment = key
            .row_commitment(&row)
            .map_err(|error| anyhow::anyhow!("{place} row {id}: {error}"))?;
        anyhow::ensure!(
            crypto::fixed::<32>(&id).ok() == Some(commitment.0),
            "{place} row {id}: does not match its commitment"
        );
        if seen.insert(commitment) {
            rows.push(row);
        }
    }
    Ok(rows)
}
fn secret(name: &str) -> anyhow::Result<[u8; 32]> {
    let mut value = env::var(name)?;
    let result = crypto::fixed::<32>(&value);
    value.zeroize();
    result
}
async fn shutdown() {
    #[cfg(unix)]
    {
        let mut terminate = unix::signal(unix::SignalKind::terminate()).expect("signal handler");
        tokio::select! { _ = signal::ctrl_c() => {}, _ = terminate.recv() => {} }
    }
    #[cfg(not(unix))]
    {
        let _ = signal::ctrl_c().await;
    }
}
/// Writes a new executor identity. `reserve` adds the mainnet reserve key, which tops up the
/// executor and is never the executor's or the filler's.
fn create_keys(path: String, reserve: bool, external: Option<Address>) -> anyhow::Result<()> {
    let mut file = OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(path)?;
    let submission = zeroize::Zeroizing::new(crypto::random_key());
    let spend = zeroize::Zeroizing::new(domain::stark::FeeKey::random_text());
    let fee_pk = domain::stark::FeeKey::parse(&spend)?.pk();
    let executor = if let Some(address) = external {
        address
    } else {
        let key = zeroize::Zeroizing::new(hex::encode(crypto::random_key()));
        let address = Secp256k1Signer::from_str(&key)?.address();
        writeln!(file, "SEAL_EXECUTOR_PRIVATE_KEY={}", key.as_str())?;
        address
    };
    let quote_key = crypto::random_key();
    for (name, value) in [
        ("SEAL_SUBMISSION_SEED", hex::encode(*submission)),
        ("SEAL_FEE_SPEND_KEY", spend.to_string()),
        ("SEAL_QUOTE_KEY", hex::encode(quote_key)),
        ("SEAL_ADMISSION_KEY", hex::encode(crypto::random_key())),
    ] {
        writeln!(file, "{name}={value}")?;
    }
    let mut summary = serde_json::json!({"executor":executor,"submissionKey":crypto::SubmissionKeys::new(&submission).public().prefixed(),"feePublicKey":fee_pk});
    if reserve {
        let reserve = Secp256k1Signer::random();
        anyhow::ensure!(
            reserve.address() != executor,
            "Reserve and executor must differ"
        );
        writeln!(
            file,
            "{}={}",
            runtime::treasury::KEY,
            hex::encode(reserve.to_bytes())
        )?;
        summary["reserve"] = serde_json::json!(reserve.address());
    }
    file.sync_all()?;
    println!("{}", serde_json::to_string_pretty(&summary)?);
    Ok(())
}

#[cfg(test)]
mod tests;
