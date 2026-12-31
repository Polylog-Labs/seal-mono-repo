//! Native foreground CLI. Existing keys, journals, database schema and TLS proxy are preserved.

use super::super::{
    config::{self, Config},
    create_keys, crypto, secret, shutdown,
    storage::{
        db,
        delivery::Store,
        journal::{private_dir, private_write},
    },
    transport::{
        api,
        rpc::{self, Rpc},
    },
};
use super::{direct, postgres, restart, worker::Worker};
use alloy::{primitives::Address, signers::local::Secp256k1Signer};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    env,
    error::Error,
    ffi::OsStr,
    fmt::{Display, Formatter, Result as FmtResult},
    fs::{self, OpenOptions},
    future::IntoFuture,
    net::SocketAddr,
    os::unix::{
        fs as unix_fs,
        fs::{MetadataExt, OpenOptionsExt},
    },
    path::{Path, PathBuf},
    sync::{Arc, OnceLock},
    time::Duration,
};
use tokio::{net::TcpListener, process::Command, sync::watch, time};
use zeroize::Zeroizing;

mod environment;
pub(super) use environment::{Simplification, managed_path, snapshot};
pub use environment::{load_env, private_env};
mod handover;
pub use handover::check_handover;

/// Static operator-facing context. The underlying error may contain secrets.
#[derive(Debug)]
pub struct StartupFailure(pub &'static str);
impl Display for StartupFailure {
    fn fmt(&self, f: &mut Formatter<'_>) -> FmtResult {
        f.write_str(self.0)
    }
}
impl Error for StartupFailure {}

pub fn requested_subsidy(cli: bool, inherited: Option<&OsStr>) -> Result<bool> {
    match inherited.map(OsStr::to_str) {
        None | Some(Some("0")) => Ok(cli),
        Some(Some("1")) => Ok(true),
        _ => Err(anyhow::anyhow!(StartupFailure(
            "SEAL_SUBSIDIZE_TESTNET_GAS must be 0 or 1.",
        ))),
    }
}

#[derive(Default, PartialEq)]
enum DispenserMode {
    #[default]
    Off,
    IfSupported,
    Required,
}

impl DispenserMode {
    fn enabled(&self, config: &Config) -> Result<bool> {
        if *self == Self::Off {
            return Ok(false);
        }
        let supported = crate::dispenser::supported(config);
        ensure!(
            supported || *self != Self::Required,
            StartupFailure(
                "The payment dispenser requires a Sepolia pool, a deployment block and USDC or USDT. Check the selected deployment."
            )
        );
        Ok(supported)
    }
}

#[derive(Default)]
pub struct RunOptions {
    subsidize: bool,
    dispenser: DispenserMode,
    pub(crate) worker: Option<super::networks::Worker>,
}

impl RunOptions {
    pub fn parse(args: impl Iterator<Item = String>, subsidy: Option<&OsStr>) -> Result<Self> {
        let mut flags = Self::default();
        for arg in args {
            match arg.as_str() {
                "--testnet" if flags.dispenser == DispenserMode::Off => {
                    flags.dispenser = DispenserMode::Required;
                }
                "--testnet-if-supported" if flags.dispenser == DispenserMode::Off => {
                    flags.dispenser = DispenserMode::IfSupported;
                }
                "--subsidize" if !flags.subsidize => flags.subsidize = true,
                _ => {
                    return Err(anyhow::anyhow!(StartupFailure(
                        "Use run [--testnet|--testnet-if-supported] [--subsidize]"
                    )));
                }
            }
        }
        flags.subsidize = requested_subsidy(flags.subsidize, subsidy)?;
        Ok(flags)
    }
}

pub async fn run(mut options: RunOptions, env_file: &Path) -> Result<()> {
    require_keys(&SEEDS, |name| {
        env::var(name).is_ok_and(|value| !value.is_empty())
    })?;
    let (saved, selected) = load_selection(&env::current_dir()?)?;
    let mut config = selected.clone();
    super::diagnostics::label(config.chain_id);
    let dispenser_enabled = options.dispenser.enabled(&config)?;
    if options.subsidize {
        config.subsidize_testnet_gas = true;
        config.validate().context(StartupFailure(
            "Gas sponsorship requires Sepolia test-subsidy mode. Check the active policy.",
        ))?;
    }
    // Quotes price measured gas where this checkout has measurements; never saved with the
    // operator's settings.
    config.load_measured_gas()?;
    let production = options
        .worker
        .as_ref()
        .is_some_and(|worker| matches!(worker.chain, 1 | 8453));
    let supervisor = if let Some(worker) = &mut options.worker {
        let run = Run::selected(&env::current_dir()?)?;
        ensure!(
            run.deployment["chainId"] == worker.chain && config.chain_id == worker.chain,
            StartupFailure("Worker, deployment and configuration must name the same network.")
        );
        checked(selected_config(config.clone(), &run.deployment, &run.pins))?;
        let rpc = Rpc::new()?;
        run.require_rehearsal_rpc(rpc.url())?;
        let mut keys = private_env(env_file)?;
        worker.load_signers(&mut keys)?;
        check_identity(&keys, &config).context(StartupFailure(
            "The worker keys do not match this network's configuration.",
        ))?;
        if production {
            production_worker(
                &mut config,
                seal_pool(&run.deployment)?,
                env::var("SEAL_SOLVER_PRIVATE_RPC_URL")
                    .ok()
                    .filter(|url| !url.is_empty()),
                env::var(super::solver::KEY).is_ok_and(|key| !key.is_empty()),
                run.rehearsal().then_some(rpc.url()),
            )?;
            eprintln!("Chain {} executor {}", config.chain_id, config.executor);
            if let Some(key) = keys.get(super::solver::KEY).filter(|key| !key.is_empty()) {
                let solver = key
                    .parse::<Secp256k1Signer>()
                    .context(StartupFailure("Invalid solver key."))?;
                eprintln!("Chain {} solver {}", config.chain_id, solver.address());
            }
        }
        config.validate()?;
        let Some(control) = worker.ready(&config, env_file).await? else {
            return Ok(());
        };
        Some(control)
    } else {
        None
    };
    // Each pricing and limit setting, and whether it is this release's default or the operator's.
    super::diagnostics::settings(&config)?;
    let backup_max_bytes = super::backup::max_bytes()?;
    let lock = executor_lock(&config)?;
    if lock.try_lock().is_err() {
        eprintln!("This executor is already running. Stop the other process before retrying.");
        anyhow::bail!("Executor locked");
    }
    ensure_no_pending_reset()?;
    // Claim the port before any state changes: a second instance of this service, perhaps under
    // another account whose executor lock this one cannot see, fails here and changes nothing.
    let bind = env::var("SEAL_BIND")
        .unwrap_or("127.0.0.1:8789".into())
        .parse::<SocketAddr>()?;
    ensure!(
        bind.ip().is_loopback() && bind.port() >= 1024,
        "Bind to a loopback port behind HTTPS"
    );
    let listener = TcpListener::bind(bind).await.context(StartupFailure(
        "Cannot bind the worker port. Check SEAL_BIND and whether another process is listening.",
    ))?;
    // A host that owns its database starts it here and stops it when the service stops.
    let owned = postgres::Cluster::owned().context(StartupFailure(
        "Cannot use the owned PostgreSQL. Check that PostgreSQL is installed and its directory is intact.",
    ))?;
    // Held until this function returns, by any path, so a failed start never leaves it running.
    let _database = match owned {
        Some(cluster) => {
            let running = postgres::Running::start(cluster).context(StartupFailure(
                "Owned PostgreSQL did not start. Inspect server.log in its data directory.",
            ))?;
            Some(running)
        }
        None => None,
    };
    let db_url = env::var("SEAL_DATABASE_URL").context(StartupFailure(
        "Set SEAL_DATABASE_URL in the private environment file, or run make run to create a local database.",
    ))?;
    let pool = db::lazy_pool(&db_url).context(StartupFailure(
        "Invalid SEAL_DATABASE_URL. Use a PostgreSQL URL with verified TLS.",
    ))?;
    // One client for the whole service: the engine, admission, solver and treasury share its
    // rate limit, with signing and submission ahead of background reads.
    let mut rpc = Rpc::new().context(StartupFailure("Invalid or missing SEAL_RPC_URL."))?;
    if matches!(config.chain_id, 1 | 8453) {
        let run = Run::selected(&env::current_dir()?)?;
        run.require_rehearsal_rpc(rpc.url())?;
        if production
            && let Some(fallback) = super::networks::worker_rpc_fallback(&run.deployment, rpc.url())
        {
            // An existing operator can upgrade without rewriting a signer file.
            rpc = Rpc::at(fallback.into())?;
            eprintln!(
                "Chain {} uses the deployment fallback for the default public RPC.",
                config.chain_id
            );
        }
        if !production
            && config.chain_id == 1
            && let Ok(endpoint) = env::var("SEAL_SOLVER_PRIVATE_RPC_URL")
            && !endpoint.is_empty()
        {
            ensure!(
                !run.rehearsal(),
                "Use a local solver configuration for rehearsals"
            );
            ensure!(
                env::var(super::solver::KEY).is_ok_and(|key| !key.is_empty()),
                "Ethereum routing needs a separate SEAL_SOLVER_PRIVATE_KEY"
            );
            bind_ethereum_solver(&mut config, seal_pool(&run.deployment)?, endpoint)?;
            config.validate()?;
        }
        run.check_fork(&rpc).await?;
    }
    super::diagnostics::configure(&config, rpc.url());
    let head = rpc.head(&config).await.context(StartupFailure(
        "Cannot read the blockchain head. Check RPC availability, chain ID and head freshness.",
    ))?;
    rpc.verify_deployment(&config, &head).await.context(StartupFailure("Deployment verification failed. Check the selected pool, adapters and runtime code hashes."))?;
    config.start_deposit_screening();
    // Renewed before it expires, so no request waits on the deployment's ninety calls; and one
    // block watch, so the engine re-checks waiting work on every new block.
    tokio::spawn(rpc.clone().keep_deployment_verified(config.clone()));
    tokio::spawn(rpc.clone().watch_blocks(rpc::block_poll(config.chain_id)?));
    let fee_key = crate::domain::stark::FeeKey::load().context(StartupFailure(
        "SEAL_FEE_SPEND_KEY is missing or invalid: eight KoalaBear elements, comma separated.",
    ))?;
    let worker = Worker {
        config: config.clone(),
        signer: Worker::signer(&config).context(StartupFailure(
            "Executor signing key is missing, invalid or does not match the configured executor.",
        ))?,
        rpc: rpc.clone(),
        db: pool.clone(),
        quote_key: secret("SEAL_QUOTE_KEY")?,
        submission_key: crate::submission_keys()?,
        fee_key: fee_key.clone(),
    };
    worker.validate_keys().context(StartupFailure(
        "Submission or fee keys do not match the worker configuration.",
    ))?;
    let journal = restart::journal(
        &saved,
        &config,
        &rpc,
        &pool,
        env::var("SEAL_JOURNAL_PATH")?.into(),
        secret("SEAL_JOURNAL_KEY")?,
    ).await.map_err(|error| if error.is::<StartupFailure>() { error } else { error.context(StartupFailure(
        "Cannot safely resume the recovery journal. Keep the existing .env and journal; check that the journal key and saved configuration match before retrying make run.",
    )) })?;
    // Commit journal identity first. A restart can read either identity if this
    // atomic configuration replacement is interrupted. Never persist CLI subsidy.
    // Saved without this release's defaults (`config::policy`), so a file an earlier release
    // wrote its defaults into is rewritten once.
    let target = selected.saved_value()?;
    if Config::read_file()? != target {
        replace_private(Path::new(&env::var("SEAL_RELAYER_CONFIG")?),
            &serde_json::to_vec_pretty(&target)?)
            .context(StartupFailure("Cannot save the verified deployment configuration. Keep the existing .env and journal and retry make run."))?;
        direct::log(
            if saved.pool == selected.pool {
                "saved configuration updated"
            } else {
                "selected deployment applied"
            },
            json!({"pool":config.pool,"executor":config.executor,"keysPreserved":true}),
        );
    }
    // Only once every check above passed, so a start that fails changes no table: an instance of
    // another version may share this database. Repeatable. A configured database gets them too: its
    // setup may predate the intent book, and the hub cannot list or sweep intents without it.
    let schemas = apply_schemas().await;
    if _database.is_some() {
        schemas.context(StartupFailure(
            "Cannot prepare the owned PostgreSQL schema.",
        ))?;
    } else if schemas.is_err() {
        let current = delivery_store(&db_url)?.current().await;
        ensure!(
            current.unwrap_or(true),
            StartupFailure(
                "The configured database refused the transfer schema, and its tables do not take this version's envelopes. Run make delivery-migrate as the database owner, or use a new database."
            )
        );
        direct::log(
            "database schema not applied",
            json!({"reason":"The configured database refused the transfer or intent book schema. Give this role CREATE on its database, or run make delivery-migrate as the database owner."}),
        );
    }
    // The key that signs fills. The relayer keeps it funded once it runs.
    let env_file = options
        .worker
        .as_ref()
        .map_or(env_file, |worker| worker.environment());
    let solver_key = solver_key(env_file, &config)?;
    let reserve_key = reserve_key(env_file, &config)?;
    let journal_path = PathBuf::from(env::var("SEAL_JOURNAL_PATH")?);
    // The executor certifies the key that signs quotes, so a quote is evidence against it.
    let quote_certificate = match &worker.signer {
        Some(executor) => Some(crate::domain::quote::signing::certificate(
            executor,
            crate::domain::quote::signing::signer(&worker.quote_key)?.address(),
        )?),
        None => None,
    };
    let (direct, task) = direct::Direct::start(worker, journal);
    let funding = solver_key
        .as_deref()
        .filter(|_| {
            config.mode != "simulate"
                && !config.pause_signing
                && config.solver.is_some()
                && config.intent_adapter.is_some()
        })
        .and_then(|key| key.parse::<Secp256k1Signer>().ok())
        .map(|filler| {
            tokio::spawn(super::solver::keep_funded(
                config.clone(),
                rpc.clone(),
                direct.clone(),
                filler.address(),
            ))
        });
    let mut api = api::Api::new(
        config.clone(),
        rpc,
        pool,
        secret("SEAL_QUOTE_KEY")?,
        secret("SEAL_ADMISSION_KEY")?,
    );
    if dispenser_enabled {
        api.dispenser = Some(crate::dispenser::Dispenser::open(&api).await.context(
            StartupFailure("Could not open the Sepolia payment dispenser."),
        )?);
    }
    api.quote_certificate = quote_certificate;
    api.fee_key = Some(fee_key);
    let delivery = delivery_store(&db_url)?;
    // Encrypted account backups live in the main database. A slot this relayer lacks is read
    // through from peers, verified and returned without storing it locally.
    let backups = crate::transport::backup::Backups::new(
        crate::storage::backup::Store {
            pool: api.db.clone(),
            max_bytes: backup_max_bytes,
        },
        super::backup::peers(&config.archive_peers)?,
    );
    api.backup = Some(backups);
    // A relayed transfer's own envelopes are kept once it is confirmed.
    direct.keep_transfers(delivery.clone());
    // Batches settle where the deployment names its batch settlement (`crate::batch`).
    api.batch = crate::batch::start(
        &config,
        &api.rpc,
        api.db.clone(),
        secret("SEAL_QUOTE_KEY")?,
        api.fee_key.clone().expect("fee key"),
        direct.clone(),
    )
    .await
    .context(StartupFailure(
        "Cannot prepare the batch queue's PostgreSQL schema.",
    ))?;
    api.direct = Some(direct);
    api.delivery = Some(delivery);
    direct::log(
        "intent service ready",
        json!({"executor":config.executor,"chainId":config.chain_id,"policy":config.mode,"bind":bind.to_string(),"runtime":"rust","subsidizeTestnetGas":config.subsidize_testnet_gas,"testnetDispenser":api.dispenser.is_some()}),
    );
    let api = Arc::new(api);
    // Fees priced once a block, so a quote request only signs (`domain::fee_grid`).
    tokio::spawn(crate::domain::fee_grid::run(
        api.fee_grid.clone(),
        api.config.clone(),
        api.rpc.clone(),
    ));
    super::book::verify(&api).await?;
    let book = tokio::spawn(super::book::run(api.clone()));
    let archive = tokio::spawn(super::archive::run(api.clone()));
    let history = tokio::spawn(super::history::run(api.clone()));
    let dispenser = api
        .dispenser
        .clone()
        .map(|service| tokio::spawn(service.cleanup()));
    // One-time deposit addresses the app registered, swept once funds arrive. Off without a
    // factory, with `depositSweeps.enabled` false, or in simulation.
    let deposit_watch = tokio::spawn(super::deposit_sweeps::run(api.clone()));
    // A solver that cannot start leaves the relayer running; it says why once.
    let contract = config.solver.as_ref().map(|solver| solver.contract);
    let key = solver_key.as_deref();
    let (mut sweeps, swept) = match config.treasury {
        Some(_) => {
            let (sender, receiver) = tokio::sync::mpsc::channel(1);
            (Some(sender), Some(receiver))
        }
        None => (None, None),
    };
    let solver = match super::solver::start(&config, api.rpc.clone(), api.db.clone(), key, swept)
        .await
    {
        Ok(Some(solver)) => {
            api.health.solver("ready", contract, key, None);
            Some(solver)
        }
        Ok(None) => {
            let reason = if config.solver.is_none() || config.intent_adapter.is_none() {
                "not_configured"
            } else if config.pause_signing || config.mode == "simulate" {
                "signing_paused"
            } else {
                "no_key"
            };
            api.health.solver("off", contract, key, Some(reason));
            None
        }
        Err(_) => {
            api.health
                .solver("off", contract, key, Some("start_failed"));
            direct::log(
                "solver_off",
                json!({"reason":"The solver could not start: its key is the executor's, its contract serves another intent adapter, or the RPC did not answer."}),
            );
            None
        }
    };
    if solver.is_none() {
        sweeps = None;
    }
    let maker_directory = journal_path.parent().map(|state| state.join("maker"));
    let treasury = start_treasury(
        &config,
        &api,
        reserve_key,
        solver.as_ref().and(solver_key.as_deref()),
        sweeps,
        journal_path,
    )?;
    // The first Ctrl+C or SIGTERM stops the service within a bounded time; a second exits at once.
    // Exiting early is safe: the journal commits each transaction before it is broadcast, by
    // atomic rename, and the next start recovers from it.
    let (stop, stopping) = watch::channel(false);
    tokio::spawn(async move {
        tokio::select! {
            _ = shutdown() => {}
            _ = super::networks::stopped(supervisor) => {}
        }
        direct::log(
            "shutdown",
            json!({"stage":"requested","boundSeconds":2 * DRAIN_SECONDS}),
        );
        let _ = stop.send(true);
        shutdown().await;
        direct::log("shutdown", json!({"stage":"forced"}));
        std::process::exit(130);
    });
    let stopped = |mut stopping: watch::Receiver<bool>| async move {
        let _ = stopping.wait_for(|stop| *stop).await;
    };
    // The web app as a mirror, and its onion service, when configured. Stopped when `run` returns.
    let reached = api.clone();
    let _mirror = super::mirror::start(
        stopped(stopping.clone()),
        Some(api::onion_router(api.clone())),
        move |reach| reached.checks.mirrored(reach),
    )
    .await?;
    // The maker this relayer hosts, when SEAL_MAKER_CONFIG names its configuration: it answers
    // on `/relay/rfq/*` and settles through the executor. A maker that cannot start leaves the
    // relayer running, and the RFQ routes answer that none is hosted.
    let maker_config = if production {
        None
    } else {
        env::var_os("SEAL_MAKER_CONFIG")
    };
    let maker = match maker_config {
        Some(path) => {
            match super::maker::host(Path::new(&path), &api.config, &api.rpc, api.direct.clone()) {
                Ok(desk) => {
                    let _ = api.rfq.set(desk.clone());
                    let stopping = stopping.clone();
                    let health = api.clone();
                    let status = super::maker::status_router(desk.clone());
                    Some(tokio::spawn(super::maker::run(
                        desk,
                        move |report| health.health.maker(report),
                        Some(status),
                        stopped(stopping),
                    )))
                }
                Err(error) => {
                    direct::log("maker unavailable", json!({"reason":format!("{error:#}")}));
                    None
                }
            }
        }
        // On Sepolia the relayer runs its own, for test USDC and test USDT, from the test tokens
        // its executor holds.
        None => match (&api.direct, maker_directory) {
            (Some(direct), Some(directory))
                if api.config.chain_id == 11155111
                    && api.config.mode == "test-subsidy"
                    && !api.config.pause_signing =>
            {
                super::maker::testnet::start(
                    super::maker::testnet::Host {
                        config: api.config.clone(),
                        rpc: api.rpc.background(),
                        direct: direct.clone(),
                        api: api.clone(),
                        directory,
                    },
                    &Run::selected(&env::current_dir()?)?.deployment,
                    stopped(stopping.clone()),
                )
            }
            _ => None,
        },
    };
    // Once the service answers, read each public route through the proxy in front of it, so an
    // operator learns of a route the proxy misses from this log rather than from users.
    if let Ok(origin) = env::var("SEAL_RELAYER_ORIGIN") {
        let executor = api.config.executor;
        let dispenser_pool = api.dispenser.as_ref().map(|_| api.config.pool);
        tokio::spawn(async move {
            time::sleep(Duration::from_secs(5)).await;
            super::public_check::check(&origin, executor, dispenser_pool).await;
        });
    }
    let mut abandoned = Vec::new();
    let mut server = Box::pin(
        axum::serve(
            listener,
            api::router(api).into_make_service_with_connect_info::<SocketAddr>(),
        )
        .with_graceful_shutdown(stopped(stopping.clone()))
        .into_future(),
    );
    // Open keep-alive connections, from the proxy for one, would hold a graceful drain open.
    tokio::select! {
        result = &mut server => result?,
        () = async {
            stopped(stopping.clone()).await;
            time::sleep(Duration::from_secs(DRAIN_SECONDS)).await;
        } => abandoned.push("http_connections"),
    }
    drop(server);
    // The book's sweep holds the API, and with it the relayer's command sender, until it ends.
    book.abort();
    let _ = book.await;
    archive.abort();
    history.abort();
    if let Some(dispenser) = dispenser {
        dispenser.abort();
        let _ = dispenser.await;
    }
    let _ = archive.await;
    deposit_watch.abort();
    let _ = deposit_watch.await;
    if let Some(funding) = funding {
        funding.abort();
        let _ = funding.await;
    }
    if let Some(maker) = maker {
        maker.abort();
        let _ = maker.await;
    }
    if let Some(solver) = solver {
        solver.abort();
        let _ = solver.await;
    }
    // A conversion in flight completes onchain or is planned again by the next start.
    if let Some(treasury) = treasury {
        treasury.abort();
        let _ = treasury.await;
    }
    // The relayer finishes the command in hand; one still waiting on the chain is resumed from
    // the journal by the next start.
    match time::timeout(Duration::from_secs(DRAIN_SECONDS), task).await {
        Ok(finished) => finished?,
        Err(_) => abandoned.push("relayer_command"),
    }
    super::diagnostics::flush();
    direct::log(
        "shutdown",
        json!({"stage":"complete","abandoned":abandoned}),
    );
    drop(lock);
    Ok(())
}

/// The shared operator runs a public intent solver, never an RFQ desk, on both production
/// chains. Apply this policy before the three-worker barrier, without persisting any endpoint.
fn production_worker(
    config: &mut Config,
    seal: &Value,
    private: Option<String>,
    has_key: bool,
    rehearsal_rpc: Option<&str>,
) -> Result<()> {
    use crate::domain::treasury;
    ensure!(
        matches!(config.chain_id, 1 | 8453),
        "Expected Ethereum or Base"
    );
    config.rfq = None;
    if config.treasury.is_none() {
        config.treasury = Some(treasury::Policy::gas_wallet(config)?);
    }
    let active = config.mode == "profitable" && !config.pause_signing;
    ensure!(
        !active || has_key,
        StartupFailure(
            "Set a separate SEAL_SOLVER_PRIVATE_KEY for each signing production worker."
        )
    );
    if !active && !has_key && private.is_none() && config.solver.is_none() {
        return Ok(());
    }
    if let Some(local) = rehearsal_rpc {
        let saved = config
            .solver
            .as_ref()
            .and_then(|s| s.private_rpc_url.as_deref());
        ensure!(
            [private.as_deref(), saved]
                .into_iter()
                .flatten()
                .all(|url| url == local),
            StartupFailure("Use the selected loopback RPC for rehearsal fills.")
        );
    }
    let adapter = serde_json::from_value::<Address>(seal["intentAdapter"].clone()).context(
        StartupFailure("The production run must pin an intent adapter."),
    )?;
    let contract = serde_json::from_value::<Address>(seal["routeSolver"].clone()).context(
        StartupFailure("The production run must pin a route solver."),
    )?;
    ensure!(
        config.intent_adapter == Some(adapter)
            && config.code_hashes.contains_key(&adapter)
            && config.code_hashes.contains_key(&contract),
        StartupFailure("The production run must pin the intent adapter and route solver.")
    );
    let margin = config.service_markup_bps.max(500);
    if let Some(settings) = &mut config.solver {
        settings.min_gas_margin_bps = settings.min_gas_margin_bps.max(margin);
        ensure!(
            settings.contract == contract && settings.mock_market.is_none() && private.is_none(),
            StartupFailure(
                "Use the pinned solver without a mock market. Set the private RPC in only one place."
            )
        );
    } else {
        let mut settings = if config.chain_id == 1 {
            let endpoint = private.context(StartupFailure(
                "Set SEAL_SOLVER_PRIVATE_RPC_URL for Ethereum fills.",
            ))?;
            super::solver::ethereum_defaults(contract, config.max_fee_per_gas_wei.clone(), endpoint)
        } else {
            let venue = treasury::Policy::for_chain(8453);
            config::Solver {
                contract,
                swap_router: venue.router,
                wrapped_native: Some(venue.weth),
                pool_fee: 500,
                poll_seconds: 2,
                max_fee_per_gas_wei: config.max_fee_per_gas_wei.clone(),
                quoter: Some(venue.quoter),
                fee_tiers: vec![100, 500, 3000, 10000],
                via: vec![venue.weth, treasury::BASE_USDC],
                mock_market: None,
                min_notional_usd: 0,
                min_gas_margin_bps: 500,
                private_rpc_url: private,
                public_fallback_blocks: 5,
            }
        };
        settings.min_gas_margin_bps = settings.min_gas_margin_bps.max(margin);
        config.solver = Some(settings);
    }
    Ok(())
}

/// The single-network opt-in profile stays in memory and never saves a private endpoint.
fn bind_ethereum_solver(config: &mut Config, seal: &Value, endpoint: String) -> Result<()> {
    ensure!(
        config.chain_id == 1 && config.solver.is_none(),
        "Use either explicit solver settings or SEAL_SOLVER_PRIVATE_RPC_URL on Ethereum"
    );
    let contract = serde_json::from_value::<Address>(seal["routeSolver"].clone())?;
    let adapter = serde_json::from_value::<Address>(seal["intentAdapter"].clone())?;
    ensure!(
        config.intent_adapter == Some(adapter)
            && config.code_hashes.contains_key(&adapter)
            && config.code_hashes.contains_key(&contract),
        "The selected deployment must pin the intent adapter and route solver"
    );
    config.solver = Some(super::solver::ethereum_defaults(
        contract,
        config.max_fee_per_gas_wei.clone(),
        endpoint,
    ));
    Ok(())
}

/// The key that signs fills: `SEAL_SOLVER_PRIVATE_KEY`, or on Sepolia one created once and saved
/// in the private environment, like the executor's.
fn solver_key(env_file: &Path, config: &Config) -> Result<Option<String>> {
    if let Some(key) = env::var(super::solver::KEY)
        .ok()
        .filter(|key| !key.is_empty())
    {
        return Ok(Some(key));
    }
    if config.chain_id != 11155111 || config.solver.is_none() || config.intent_adapter.is_none() {
        return Ok(None);
    }
    let key = format!("0x{}", hex::encode(crypto::random_key()));
    let filler = key.parse::<Secp256k1Signer>()?.address();
    environment::save_key(env_file, super::solver::KEY, &key).context(StartupFailure(
        "Cannot save the new solver key in the private environment file.",
    ))?;
    direct::log("solver key created", json!({ "filler": filler }));
    Ok(Some(key))
}

/// The reserve key that tops up the executor on mainnet: `SEAL_RESERVE_PRIVATE_KEY`, or, when the
/// configuration has a treasury and the private environment none, one created once and saved there.
fn reserve_key(env_file: &Path, config: &Config) -> Result<Option<String>> {
    if config.treasury.is_none() {
        return Ok(None);
    }
    if let Some(key) = env::var(super::treasury::KEY)
        .ok()
        .filter(|key| !key.is_empty())
    {
        return Ok(Some(key));
    }
    let key = format!("0x{}", hex::encode(crypto::random_key()));
    let reserve = key.parse::<Secp256k1Signer>()?.address();
    environment::save_key(env_file, super::treasury::KEY, &key).context(StartupFailure(
        "Cannot save the new reserve key in the private environment file.",
    ))?;
    direct::log(
        "reserve key created",
        json!({"reserve": reserve, "action": if config.treasury.as_ref().is_some_and(|p| p.gas_wallet.is_some()) {
            "The executor funds this fee-claim account only when needed."
        } else { "Send ETH to this reserve address; the service tops up the executor from it." }}),
    );
    Ok(Some(key))
}

/// Starts the mainnet treasury when the configuration has one and signing is enabled.
fn start_treasury(
    config: &Config,
    api: &Arc<api::Api>,
    reserve_key: Option<String>,
    filler_key: Option<&str>,
    sweeps: Option<tokio::sync::mpsc::Sender<super::solver::Sweep>>,
    journal: PathBuf,
) -> Result<Option<tokio::task::JoinHandle<()>>> {
    let (Some(policy), Some(direct)) = (&config.treasury, &api.direct) else {
        return Ok(None);
    };
    if config.pause_signing || config.mode == "simulate" {
        direct::log(
            "treasury_off",
            json!({"reason":"Signing is paused or the service only simulates; the treasury sends nothing."}),
        );
        return Ok(None);
    }
    let filler = filler_key
        .and_then(|key| key.parse::<Secp256k1Signer>().ok())
        .map(|signer| signer.address());
    let reserve = reserve_key
        .as_deref()
        .map(|key| {
            crate::domain::treasury::Reserve::new(
                key,
                config.chain_id,
                config.executor,
                &filler.into_iter().collect::<Vec<_>>(),
            )
        })
        .transpose()
        .context(StartupFailure(
            "SEAL_RESERVE_PRIVATE_KEY is invalid, or it is the executor's or the filler's key.",
        ))?;
    let handle = super::treasury::start(super::treasury::Context {
        config: config.clone(),
        policy: policy.clone(),
        direct: direct.clone(),
        api: api.clone(),
        reserve,
        reserve_key,
        filler,
        sweeps,
        journal,
    })?;
    Ok(Some(handle))
}

/// Gives a host without a usable database one of its own.
///
/// A configured database is kept when this service may create its tables there. One that refuses
/// them, as a role without CREATE does, is replaced: its settings stay in the private environment
/// as comments, and the service uses a cluster of its own instead. One that cannot be reached is
/// kept, so an outage never moves the service's data.
///
/// The cluster is created next to the recovery journal, and its connection settings are added to
/// the private environment file. Running this again changes nothing.
pub async fn provision_postgres(env_file: &Path) -> Result<()> {
    ensure_no_pending_reset()?;
    let file = managed_path(env_file)?;
    let env_file = file.as_path();
    let mut keys = private_env(env_file)?;
    require_keys(&SEEDS, |name| keys.contains_key(name))?;
    let configured = keys
        .get("SEAL_DATABASE_URL")
        .is_some_and(|url| !url.is_empty());
    let owned = keys
        .get(postgres::OWNED_VARIABLE)
        .filter(|path| !path.is_empty())
        .cloned();
    let mut retire = false;
    if configured && owned.is_none() {
        match may_apply_schemas().await {
            Ok(true) => {
                println!("Using the database configured in SEAL_DATABASE_URL.");
                return Ok(());
            }
            Ok(false) => {
                println!(
                    "The database in SEAL_DATABASE_URL does not let this service create its tables. Using the service's own PostgreSQL instead; the old settings stay in {} as comments.",
                    env_file.display()
                );
                retire = true;
            }
            Err(_) => {
                println!(
                    "Using the database configured in SEAL_DATABASE_URL. It could not be reached to check its tables; the service tries again when it starts."
                );
                return Ok(());
            }
        }
    }
    let owned = owned.as_ref();
    let directory = match owned {
        Some(path) => PathBuf::from(path),
        None if postgres::running_as_root() => PathBuf::from(postgres::ROOT_DIRECTORY),
        None => keys
            .get("SEAL_JOURNAL_PATH")
            .and_then(|journal| Path::new(journal).parent().map(Path::to_path_buf))
            .or_else(|| env_file.parent().map(|parent| parent.join(".local")))
            .context(StartupFailure(
                "Cannot choose a directory for the local database.",
            ))?
            .join("postgres"),
    };
    let cluster = postgres::Cluster::at(&directory).context(StartupFailure(
        "Cannot prepare a local PostgreSQL. Install PostgreSQL, or set SEAL_DATABASE_URL to an existing database.",
    ))?;
    let created = !cluster.initialized();
    let url = cluster.initialize().context(StartupFailure(
        "Cannot create the local PostgreSQL data directory.",
    ))?;
    let settings = [
        ("SEAL_DATABASE_URL", url),
        (
            postgres::OWNED_VARIABLE,
            cluster.directory().to_string_lossy().into_owned(),
        ),
        (
            postgres::CA_VARIABLE,
            cluster.certificate().to_string_lossy().into_owned(),
        ),
    ];
    if settings
        .iter()
        .any(|(key, value)| keys.get(*key) != Some(value))
    {
        let retired = |line: &str| {
            retire
                && ["SEAL_DATABASE_URL=", "SEAL_TRANSFER_DATABASE_URL="]
                    .iter()
                    .any(|key| line.trim_start().starts_with(key))
        };
        let text: String = fs::read_to_string(env_file)?
            .lines()
            .map(|line| {
                if retired(line) {
                    format!(
                        "# Refused this service's tables; replaced by its own PostgreSQL.\n# {line}"
                    )
                } else {
                    line.to_owned()
                }
            })
            .map(|line| format!("{line}\n"))
            .collect();
        let text = with_settings(&text, &settings, &[])?;
        replace_private(env_file, text.as_bytes())?;
        keys.clear();
    }
    println!(
        "{} local PostgreSQL in {}. It listens on loopback only and starts and stops with the service.",
        if created { "Created" } else { "Using" },
        cluster.directory().display()
    );
    Ok(())
}

/// A private environment's text with `settings` replaced and the keys in `removed` left out.
/// Every other line, comments included, is kept as written.
pub(super) fn with_settings(
    text: &str,
    settings: &[(&str, String)],
    removed: &[&str],
) -> Result<String> {
    let mut kept: String = text
        .lines()
        .filter(|line| {
            !settings
                .iter()
                .map(|(key, _)| *key)
                .chain(removed.iter().copied())
                .any(|key| assigns(line, key))
        })
        .map(|line| format!("{line}\n"))
        .collect();
    kept.push_str(&env_text(
        settings
            .iter()
            .map(|(key, value)| ((*key).to_owned(), value.clone()))
            .collect(),
    )?);
    Ok(kept)
}

/// Whether a line of a private environment sets `key`, `export` or not.
fn assigns(line: &str, key: &str) -> bool {
    let line = line.trim_start();
    let line = line
        .strip_prefix("export")
        .filter(|rest| rest.starts_with(char::is_whitespace))
        .unwrap_or(line);
    line.trim_start()
        .strip_prefix(key)
        .is_some_and(|rest| rest.trim_start().starts_with('='))
}

/// An interrupted `reset` is finished before anything starts on what it left.
fn ensure_no_pending_reset() -> Result<()> {
    ensure!(
        !env::var_os("SEAL_JOURNAL_PATH")
            .is_some_and(|path| super::reset::pending(Path::new(&path))),
        StartupFailure("A reset did not finish. Run make reset with --execute again first.")
    );
    Ok(())
}

/// Serializes a private environment the way `init` writes it.
fn env_text(keys: BTreeMap<String, String>) -> Result<String> {
    let mut text = String::new();
    for (key, value) in keys {
        ensure!(
            !value.chars().any(|c| c.is_control() || c == '\''),
            "Invalid environment value"
        );
        text.push_str(&format!("{key}='{value}'\n"));
    }
    Ok(text)
}

/// A deployed Ethereum, Base or Sepolia run: the files `init` binds a new configuration to, and `run` checks a
/// saved one against.
struct Run {
    deployment: Value,
    pins: Value,
}

/// The run the launcher selected with `SEAL_TESTNET_RUN`, read before the private environment is
/// loaded. It wins over a `SEAL_TESTNET_RUN` saved there, which can name a run that was removed.
pub static LAUNCHER_RUN: OnceLock<PathBuf> = OnceLock::new();

impl Run {
    /// The launcher's run, else the private environment's `SEAL_TESTNET_RUN`, else this
    /// checkout's committed one.
    fn directory(root: &Path) -> PathBuf {
        LAUNCHER_RUN
            .get()
            .cloned()
            .or_else(|| env::var_os("SEAL_DEPLOYMENT_RUN").map(PathBuf::from))
            .or_else(|| env::var_os("SEAL_TESTNET_RUN").map(PathBuf::from))
            .unwrap_or_else(|| root.join(DEFAULT_RUN))
    }
    fn selected(root: &Path) -> Result<Self> {
        Self::read(&Self::directory(root))
    }

    fn read(directory: &Path) -> Result<Self> {
        let read = |name: &str, message: &'static str| -> Result<Value> {
            let bytes = fs::read(directory.join(name)).context(StartupFailure(message))?;
            serde_json::from_slice(&bytes).context(StartupFailure(message))
        };
        let mainnet = directory.join("mainnet-config.json").try_exists()?;
        let catalog = if mainnet {
            ensure!(
                !directory.join("testnet-config.json").try_exists()?,
                "Ambiguous deployment directory"
            );
            "mainnet-config.json"
        } else {
            "testnet-config.json"
        };
        let deployment = read(
            catalog,
            "Cannot read the selected deployment catalog and runtime pins.",
        )?;
        ensure!(
            matches!(
                (mainnet, deployment["chainId"].as_u64()),
                (true, Some(1 | 8453)) | (false, Some(11155111))
            ),
            "Deployment catalog and chain disagree"
        );
        let pins = read(
            "relayer-pins.json",
            "Cannot read the selected relayer-pins.json. Restore the complete deployed run directory.",
        )?;
        let run = Self { deployment, pins };
        run.verify().context(StartupFailure(
            "The selected deployment has no runtime pin for its pool, or the selected chain or contract pins disagree.",
        ))?;
        Ok(run)
    }

    /// A live deployment of the hash-based pool whose contracts each carry a runtime pin.
    fn rehearsal(&self) -> bool {
        self.deployment["local"] == true
            && matches!(self.deployment["chainId"].as_u64(), Some(1 | 8453))
            && self.deployment["fork"]["chainId"] == self.deployment["chainId"]
    }

    async fn check_fork(&self, rpc: &Rpc) -> Result<()> {
        if self.rehearsal() {
            let info = rpc.request("anvil_nodeInfo", json!([])).await?;
            let anchor = self.deployment["fork"]["blockNumber"]
                .as_u64()
                .context("Missing rehearsal block")?;
            ensure!(
                info["forkConfig"]["forkBlockNumber"].as_u64() == Some(anchor),
                "Rehearsal is on another fork"
            );
            let block = rpc
                .request(
                    "eth_getBlockByNumber",
                    json!([format!("{anchor:#x}"), false]),
                )
                .await?;
            ensure!(
                block["hash"].is_string() && block["hash"] == self.deployment["fork"]["blockHash"],
                "Rehearsal fork hash mismatch"
            );
        }
        Ok(())
    }

    fn require_rehearsal_rpc(&self, url: &str) -> Result<()> {
        if self.rehearsal() {
            let parsed = reqwest::Url::parse(url)?;
            ensure!(
                matches!(parsed.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
                    && matches!(parsed.scheme(), "http" | "https"),
                "Rehearsal requires the loopback fork RPC"
            );
            ensure!(
                self.deployment["rpcUrl"].as_str() == Some(url),
                "The rehearsal RPC must match its catalog"
            );
        }
        Ok(())
    }

    fn verify(&self) -> Result<()> {
        let (deployment, pins) = (&self.deployment, &self.pins);
        let seal = seal_pool(deployment)?;
        ensure!(
            deployment["version"] == 1
                && pins["version"] == 1
                && matches!(deployment["chainId"].as_u64(), Some(1 | 8453 | 11155111))
                && seal["chainId"] == deployment["chainId"]
                && (deployment["local"] == false || self.rehearsal()),
            "Select a verified Ethereum, Base or Sepolia deployment"
        );
        ensure!(
            pins["chainId"] == deployment["chainId"] && pins["pool"] == seal["pool"],
            "Deployment pins mismatch"
        );
        let hashes = pins["codeHashes"]
            .as_object()
            .context("Missing deployment runtime pins")?;
        let address = seal["pool"].as_str().context("Missing pool address")?;
        let hash = hashes
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(address))
            .and_then(|(_, value)| value.as_str())
            .context("Unpinned deployment pool")?;
        ensure!(
            hash.len() == 66
                && hash.starts_with("0x")
                && hash[2..].bytes().all(|c| c.is_ascii_hexdigit())
                && hash[2..].bytes().any(|c| c != b'0'),
            "Invalid deployment runtime pin"
        );
        if matches!(deployment["chainId"].as_u64(), Some(1 | 8453)) {
            let wallet_pool: Address = serde_json::from_value(deployment["pool"].clone())?;
            ensure!(wallet_pool == self.pool()?, "Wallet pool mismatch");
            let relayer: BTreeMap<Address, String> =
                serde_json::from_value(pins["codeHashes"].clone())?;
            for source in [&deployment["codeHashes"], &seal["codeHashes"]] {
                let wallet: BTreeMap<Address, String> = serde_json::from_value(source.clone())?;
                ensure!(
                    wallet.contains_key(&wallet_pool)
                        && wallet
                            .iter()
                            .all(|(address, hash)| relayer.get(address) == Some(hash)),
                    "Wallet and relayer code pins disagree"
                );
            }
        }
        Ok(())
    }

    fn pool(&self) -> Result<Address> {
        Ok(serde_json::from_value(
            seal_pool(&self.deployment)?["pool"].clone(),
        )?)
    }

    /// A configuration saved for another pool, rebuilt for this run. Only the operator's own
    /// settings carry over. Everything bound to the old deployment is replaced, including
    /// settings this release no longer has, such as an order book or swap adapter; their names
    /// are logged.
    fn moved(&self, saved: &Value) -> Result<Config> {
        let saved = saved.as_object().context("Invalid configuration")?;
        let mut config = config::policy::effective(&default_policy())?;
        let mut retired = Vec::new();
        for (field, value) in saved {
            if OPERATOR_FIELDS.contains(&field.as_str()) {
                config[field] = value.clone();
            } else if !DEPLOYMENT_FIELDS.contains(&field.as_str()) {
                retired.push(field.clone());
            }
        }
        for (operation, gas) in saved
            .get("actionGas")
            .and_then(Value::as_object)
            .into_iter()
            .flatten()
        {
            if config::OPERATIONS.contains(&operation.as_str()) {
                config["actionGas"][operation] = gas.clone();
            } else {
                retired.push(format!("actionGas.{operation}"));
            }
        }
        if !retired.is_empty() {
            direct::log("retired settings removed", json!({"fields": retired}));
        }
        self.bind(&mut config)?;
        let mut config = Config::parse(config)?;
        config.apply_quote_policy();
        config.apply_sepolia_policy();
        Ok(config)
    }

    /// Binds a configuration to this run: its pool, positions, runtime pins and first block.
    /// Rebind enabled market services to the contracts of this deployment.
    fn bind(&self, config: &mut Value) -> Result<()> {
        let seal = seal_pool(&self.deployment)?;
        let saved = config.as_object_mut().context("Invalid configuration")?;
        let rfq = saved.remove("rfq");
        let solver = self
            .pins
            .get("solver")
            .or_else(|| saved.get("solver"))
            .filter(|solver| solver.is_object())
            .cloned();
        for field in MARKET_FIELDS {
            saved.remove(field);
        }
        let adapter = serde_json::from_value::<Address>(seal["rfqAdapter"].clone())
            .ok()
            .filter(|adapter| !adapter.is_zero());
        if let Some(adapter) = adapter {
            let mut rfq = rfq.filter(Value::is_object).unwrap_or_else(|| json!({}));
            rfq["adapter"] = json!(adapter);
            if let Some(calldata) = self.pins.get("rfqCalldata") {
                rfq["calldata"] = calldata.clone();
            } else if let Some(rfq) = rfq.as_object_mut() {
                rfq.remove("calldata");
            }
            saved.insert("rfq".into(), rfq);
        }
        if let Some(adapter) = seal.get("intentAdapter").filter(|a| a.is_string()) {
            saved.insert("intentAdapter".into(), adapter.clone());
            if let (Some(mut solver), Some(contract)) =
                (solver, seal.get("routeSolver").filter(|c| c.is_string()))
            {
                solver["contract"] = contract.clone();
                saved.insert("solver".into(), solver);
            }
        }
        if let Some(gas) = saved.get_mut("actionGas").and_then(Value::as_object_mut) {
            gas.retain(|operation, _| config::OPERATIONS.contains(&operation.as_str()));
        }
        config["pool"] = seal["pool"].clone();
        let mut hashes = serde_json::from_value(self.pins["codeHashes"].clone())?;
        if let Some(sponsor) = bind_margin(seal, &mut hashes)? {
            config["marginSponsor"] = json!(sponsor);
            config["codeHashes"] = json!(hashes);
        } else {
            config["codeHashes"] = self.pins["codeHashes"].clone();
        }
        config["positions"] = deployment_positions(seal)?;
        config["assets"] = deployment_assets(seal)?;
        bind_deployment_block(config, seal);
        bind_deposit_contracts(config, seal);
        if let Some(adapter) = seal
            .get("convertAdapter")
            .filter(|address| address.is_string())
        {
            config["convertAdapter"] = adapter.clone();
        } else {
            config
                .as_object_mut()
                .expect("config object")
                .remove("convertAdapter");
            if let Some(gas) = config["actionGas"].as_object_mut() {
                gas.remove("convert");
            }
        }
        // Live Sepolia state creation costs exceed the pinned fork's gas schedule. These are
        // bounded admission and quote envelopes; the worker still estimates each transaction and
        // enforces its transaction and daily spending limits.
        if config["chainId"] == 11155111 {
            for (operation, gas) in config::SEPOLIA_ACTION_GAS {
                if let Some(saved) = config["actionGas"].get(operation).and_then(Value::as_u64) {
                    config["actionGas"][operation] = json!(saved.max(gas));
                }
            }
        }
        Ok(())
    }
}

/// The run’s hash-based pool in its mainnet or testnet catalog, as
/// `deploySealPool` writes it.
fn seal_pool(deployment: &Value) -> Result<&Value> {
    deployment
        .get("sealPool")
        .filter(|seal| seal.is_object())
        .context("The selected run records no hash-based pool")
}

/// Margin is deployed after the pool. Its runtime pins live in the active wallet
/// generation, separate from relayer-pins.json. Match prepare-relayer.ts and add
/// those contracts to the same on-chain code check as the pool before signing.
fn bind_margin(seal: &Value, hashes: &mut BTreeMap<Address, String>) -> Result<Option<Address>> {
    let Some(entries) = seal.get("marginAdapters") else {
        return Ok(None);
    };
    let mut active = None;
    for entry in entries.as_array().context("Invalid margin inventory")? {
        if entry["open"].as_bool().context("Missing margin status")? {
            ensure!(
                active.replace(entry).is_none(),
                "Multiple active margin deployments"
            );
        }
    }
    let Some(entry) = active else { return Ok(None) };
    let pins = entry["codeHashes"]
        .as_object()
        .context("Missing margin pins")?;
    // Both adapters also pin their implementations. Ethereum has two staking helpers.
    ensure!(
        matches!(
            (seal["chainId"].as_u64(), pins.len()),
            (Some(1), 8) | (Some(8453), 6)
        ),
        "Incomplete margin deployment pins"
    );
    let mut contracts = BTreeMap::new();
    for (key, value) in pins {
        let address: Address = key.parse()?;
        let hash: alloy::primitives::B256 = serde_json::from_value(value.clone())?;
        ensure!(
            !address.is_zero()
                && !hash.is_zero()
                && !hashes.contains_key(&address)
                && contracts.insert(address, format!("{hash:#x}")).is_none(),
            "Invalid or duplicate margin runtime pin"
        );
    }
    let mut roles = std::collections::BTreeSet::new();
    for name in ["sponsor", "walletAdapter", "poolAdapter", "fees"] {
        let address = serde_json::from_value::<Address>(entry[name].clone())?;
        ensure!(
            contracts.contains_key(&address) && roles.insert(address),
            "Missing or duplicate margin contract: {name}"
        );
    }
    hashes.append(&mut contracts);
    Ok(Some(serde_json::from_value(entry["sponsor"].clone())?))
}

/// Resolve the candidate feed policy by token address. The fresh executor starts in simulation.
fn production_feed_defaults(config: &mut Value) -> Result<()> {
    let policy: Value = serde_json::from_str(match config["chainId"].as_u64() {
        Some(1) => include_str!("../../../config/relay-oracles.ethereum.json"),
        Some(8453) => include_str!("../../../config/relay-oracles.base.json"),
        _ => anyhow::bail!("No production feed policy for this chain"),
    })?;
    ensure!(
        policy["chainId"].as_str() == Some(config["chainId"].to_string().as_str()),
        "Wrong fee policy network"
    );
    if config["chainId"] == 8453 {
        for field in ["gasPriceOracle", "sequencerUptimeFeed"] {
            config[field] = policy["networkFees"][field].clone();
        }
    }
    let feed = |value: &Value| {
        json!({
            "address": value["address"], "decimals": value["decimals"], "maxAgeSeconds": value["maxAgeSeconds"]
        })
    };
    config["nativeUsd"] = json!([feed(&policy["nativeUsd"])]);
    let prices: BTreeMap<Address, Value> = serde_json::from_value(policy["assets"].clone())?;
    for (token, asset) in config["assets"]
        .as_object_mut()
        .context("Missing deployment assets")?
    {
        if asset["nativeWrapped"] == true {
            continue;
        }
        let listing = prices
            .get(&token.parse::<Address>()?)
            .context("Missing production asset feed policy")?;
        ensure!(
            asset["decimals"] == listing["decimals"],
            "Production asset decimals differ from feed policy"
        );
        let price = &listing["usd"];
        asset["usd"] = if let Some(path) = price.as_array() {
            Value::Array(path.iter().map(feed).collect())
        } else {
            ensure!(price.is_object(), "Missing production asset price");
            json!([feed(price)])
        };
    }
    Ok(())
}

/// Settings outside the SealPool deployment schema.
const MARKET_FIELDS: [&str; 6] = [
    "intentAdapter",
    "ethAdapter",
    "solver",
    "rfq",
    "treasury",
    "marginSponsor",
];

/// The registered positions of a run's pool.
fn deployment_positions(seal: &Value) -> Result<Value> {
    let positions: Vec<config::PoolPosition> =
        serde_json::from_value(seal["positions"].clone()).context("Missing position inventory")?;
    ensure!(!positions.is_empty(), "Missing position inventory");
    Ok(serde_json::to_value(positions)?)
}

/// The configured assets of a run: one per token its positions hold, keyed by the token. ETH, the
/// zero token, is paid out of the pool as WETH.
fn deployment_assets(seal: &Value) -> Result<Value> {
    let positions: Vec<config::PoolPosition> =
        serde_json::from_value(seal["positions"].clone()).context("Missing position inventory")?;
    let weth: Address =
        serde_json::from_value(seal["weth"].clone()).context("Missing WETH address")?;
    let mut assets = serde_json::Map::new();
    for position in positions {
        let native = position.token.is_zero();
        ensure!(!(native && weth.is_zero()), "Invalid deployment asset");
        // ETH is priced as the WETH it leaves the pool as: its reference symbol is WETH.
        let symbol = if native {
            "WETH".to_owned()
        } else {
            position.symbol
        };
        let asset = json!({
            "underlying": if native { weth } else { position.token },
            "symbol": symbol, "decimals": position.decimals,
            // ETH and WETH are valued as the native coin.
            "nativeWrapped": native || position.token == weth, "usd": [], "testFee": null,
        });
        let key = format!("{:#x}", position.token);
        if let Some(listed) = assets.get(&key) {
            ensure!(
                listed["decimals"] == asset["decimals"],
                "Duplicate deployment asset"
            );
        } else {
            assets.insert(key, asset);
        }
    }
    Ok(Value::Object(assets))
}

// Operator policy and keys stay private. On Sepolia the saved pool, position inventory and
// runtime pins must match the selected, checked-in run when the foreground service starts.
fn load_selected_config(root: &Path) -> Result<Config> {
    Ok(load_selection(root)?.1)
}

/// The saved configuration and the one to run. On Sepolia a configuration saved for another pool
/// is moved to the selected run with the same executor, keys, policy and limits; `run` then
/// archives the old pool's journal. The first is only the saved identity in that case, since a
/// configuration from an older release may no longer parse.
fn load_selection(root: &Path) -> Result<(Config, Config)> {
    select_saved(root, Config::read_value()?)
}

/// `load_selection` of the saved configuration `raw`.
pub(super) fn select_saved(root: &Path, raw: Value) -> Result<(Config, Config)> {
    if raw["chainId"] == 11155111 {
        let run = Run::selected(root)?;
        ensure!(
            run.deployment["chainId"] == raw["chainId"],
            StartupFailure("Sepolia needs its own deployment directory.")
        );
        let old: Option<Address> = serde_json::from_value(raw["pool"].clone()).ok();
        if old != Some(run.pool()?) {
            let selected = run.moved(&raw).context(StartupFailure(
                "Cannot move the saved configuration to the selected run's pool.",
            ))?;
            let mut saved = selected.clone();
            saved.pool = old.context(StartupFailure("The saved configuration names no pool."))?;
            let selected = checked(selected_config(selected, &run.deployment, &run.pins))?;
            return Ok((saved, selected));
        }
    }
    let saved = Config::parse(raw)?;
    let selected = select_config(root, saved.clone())?;
    Ok((saved, selected))
}

fn select_config(root: &Path, mut config: Config) -> Result<Config> {
    config.apply_quote_policy();
    config.apply_sepolia_policy();
    config.validate()?;
    if matches!(config.chain_id, 1 | 8453)
        && (env::var_os("SEAL_DEPLOYMENT_RUN").is_some() || LAUNCHER_RUN.get().is_some())
    {
        let run = Run::selected(root)?;
        return checked(selected_config(config, &run.deployment, &run.pins));
    }
    if config.chain_id != 11155111 {
        return Ok(config);
    }
    let run = Run::selected(root)?;
    // A run can replace a contract other than the pool, such as its solver, and pin the new one.
    // Startup checks every pin against the chain.
    let mut current = serde_json::to_value(&config)?;
    current["codeHashes"] = run.pins["codeHashes"].clone();
    if let Some(solver) = run.pins.get("solver") {
        current["solver"] = solver.clone();
    }
    if let Some(rfq) = current["rfq"].as_object_mut()
        && let Some(calldata) = run.pins.get("rfqCalldata")
    {
        rfq.insert("calldata".into(), calldata.clone());
    }
    let seal = seal_pool(&run.deployment)?;
    // A replacement factory on the same pool keeps the executor, its journal and sweep policy.
    bind_factories(&mut current, seal);
    bind_deployment_block(&mut current, seal);
    let config = Config::parse(current)?;
    checked(selected_config(config, &run.deployment, &run.pins))
}

/// The run's deposit adapter and deposit-address factory, which the pool's deposits go through,
/// and its batch settlement. A run without one leaves its route off.
fn bind_deposit_contracts(config: &mut Value, seal: &Value) {
    bind_factories(config, seal);
    for field in ["depositAdapter", "batchSettlement"] {
        bind_address(config, seal, field);
    }
}

fn bind_factories(config: &mut Value, seal: &Value) {
    for field in ["depositAddressFactory", "previousDepositAddressFactory"] {
        bind_address(config, seal, field);
    }
}

fn bind_address(config: &mut Value, seal: &Value, field: &str) {
    if let Some(address) = seal.get(field).filter(|address| address.is_string()) {
        config[field] = address.clone();
    } else if let Some(saved) = config.as_object_mut() {
        saved.remove(field);
    }
}

/// The pool's first block follows the run too, so `/history/logs` needs no setting of its own.
fn bind_deployment_block(config: &mut Value, seal: &Value) {
    match seal["deploymentBlock"].as_u64() {
        Some(block) => config["deploymentBlock"] = json!(block),
        None => {
            if let Some(saved) = config.as_object_mut() {
                saved.remove("deploymentBlock");
            }
        }
    }
}

fn checked(selected: Result<Config>) -> Result<Config> {
    selected.map_err(|error| {
        if error.is::<StartupFailure>() || error.is::<config::ConfigurationFailure>() {
            error
        } else {
            error.context(StartupFailure(
                "Selected deployment has invalid addresses, scope or runtime pins.",
            ))
        }
    })
}

/// The settings `init` starts an executor with, apart from its identity and deployment. Pricing
/// and limits are not among them: each takes this release's default (`config::policy`, 10% over
/// the network cost and three-minute quotes) until the operator sets it (`set`).
fn default_policy() -> Value {
    json!({"mode":"simulate","trustedProxies":["127.0.0.1","::1"],"pauseSigning":false,"nativeUsd":[],"gasPriceOracle":null,"sequencerUptimeFeed":null,"actionGas":{"transfer":TRANSACT_GAS,"withdraw":TRANSACT_GAS,"consolidate":CONSOLIDATE_GAS}})
}

/// Gas budget of one relayed transact: about 4.5M measured on a mainnet fork, with room for a
/// fuller tree and the quote allowance.
const TRANSACT_GAS: u64 = 6_000_000;
/// A relayed consolidation: its payment and the consolidation, about 4.6M more.
const CONSOLIDATE_GAS: u64 = 12_000_000;

/// The operator's own settings: they carry over when an executor moves to another pool.
const OPERATOR_FIELDS: [&str; 35] = [
    "depositScreening",
    "batch",
    "overrides",
    "chainId",
    "executor",
    "submissionKey",
    "submitter",
    "mode",
    "trustedProxies",
    "pauseSigning",
    "subsidizeTestnetGas",
    "nativeUsd",
    "gasPriceOracle",
    "sequencerUptimeFeed",
    "maxBlockAgeSeconds",
    "quoteSeconds",
    "gasHeadroomBps",
    "serviceMarkupBps",
    "serviceMarkupBpsByOperation",
    "minimumProfitWei",
    "maxFeePerGasWei",
    "maxTransactionWei",
    "dailyBudgetWei",
    "rootCommitBudgetWei",
    "feeClaimGas",
    "archivePeers",
    "intentPeers",
    "intentPublicUrl",
    "unsignedBytes",
    "confirmations",
    "workDifficulty",
    "limits",
    "laneReservations",
    "treasury",
    "depositSweeps",
];
/// Settings a run supplies. `actionGas` keeps the operator's budgets for pool operations only.
const DEPLOYMENT_FIELDS: [&str; 15] = [
    "marginSponsor",
    "pool",
    "batchSettlement",
    "positions",
    "codeHashes",
    "assets",
    "depositAdapter",
    "convertAdapter",
    "intentAdapter",
    "ethAdapter",
    "depositAddressFactory",
    "previousDepositAddressFactory",
    "deploymentBlock",
    "solver",
    "actionGas",
];

/// Read-only local preflight: no RPC, database, key generation or signing.
pub fn check_config(root: &Path) -> Result<()> {
    let (saved, mut config) = load_selection(root)?;
    config.load_measured_gas()?;
    let moving = if saved.pool == config.pool {
        String::new()
    } else {
        format!(
            " Run will move this executor from pool {} and archive that pool's journal.",
            saved.pool
        )
    };
    println!(
        "Selected configuration: chain={}, pool={}, executor={}, mode={}, subsidizeTestnetGas={}, feeClaimGas={}, serviceMarkupBps={}, quoteSeconds={}, gas={}.{moving} Run will verify RPC and recovery state before applying it. No files changed or transactions sent.",
        config.chain_id,
        config.pool,
        config.executor,
        config.mode,
        config.subsidize_testnet_gas,
        config.fee_claim_gas,
        config.service_markup_bps,
        config.quote_seconds,
        if config.measured_gas.is_some() {
            "measured"
        } else {
            "config"
        }
    );
    let report = config.policy_report()?;
    println!(
        "Pricing and limits: {}.",
        report
            .as_object()
            .into_iter()
            .flatten()
            .map(|(field, entry)| format!(
                "{field}={} ({})",
                entry["value"],
                entry["source"].as_str().unwrap_or_default()
            ))
            .collect::<Vec<_>>()
            .join(", ")
    );
    let sweeps = &config.deposit_sweeps;
    match config.deposit_address_factory {
        Some(factory) if sweeps.enabled && config.mode != "simulate" => println!(
            "Deposit-address sweeps: on for factory {factory:#x} (pollSeconds={}, expireDays={}, perClientPerDay={}, maxWatched={}).",
            sweeps.poll_seconds, sweeps.expire_days, sweeps.per_client_per_day, sweeps.max_watched
        ),
        Some(_) if config.mode == "simulate" => {
            println!("Deposit-address sweeps: off in simulation mode.")
        }
        Some(_) => println!("Deposit-address sweeps: off (depositSweeps.enabled is false)."),
        None => println!("Deposit-address sweeps: off (no deposit-address factory)."),
    }
    Ok(())
}

/// This host's lock on `config`'s executor, which a running service holds (`try_lock`). Its path
/// depends only on the chain and the executor, so every start and `set` finds the same file.
pub(super) fn executor_lock(config: &Config) -> Result<fs::File> {
    let path = executor_lock_path(config)?;
    private_dir(path.parent().context("Invalid lock path")?)?;
    Ok(OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .open(path)?)
}

pub(super) fn executor_lock_path(config: &Config) -> Result<PathBuf> {
    let lock_id = format!(
        "{}:{}",
        config.chain_id,
        config.executor.to_string().to_lowercase()
    );
    Ok(Path::new(&env::var("HOME")?)
        .join(".config/seal/locks")
        .join(format!("{}.lock", hex::encode(Sha256::digest(lock_id)))))
}

/// An override `set` changed: the field, its override before and after (`None`: the default).
type Change = (String, Option<Value>, Option<Value>);

/// The saved configuration `saved`, in its persisted form, with
/// `assignments` applied to its overrides: `FIELD=VALUE` sets one, `FIELD=default` clears it so the
/// field takes this release's default. Only `config::policy::FIELDS`, each at most once; ranges
/// are left to `Config::validate`.
fn apply_settings(saved: &Value, assignments: &[String]) -> Result<(Value, Vec<Change>)> {
    use config::policy::{FIELDS, OVERRIDES};
    ensure!(
        !assignments.is_empty(),
        StartupFailure(
            "Use set FIELD=VALUE or FIELD=default, such as set serviceMarkupBps=1000 (1000 is 10%)."
        )
    );
    let mut edited = saved.clone();
    let fields = edited
        .as_object_mut()
        .context(StartupFailure("Invalid configuration"))?;
    let mut overrides = match fields.remove(OVERRIDES) {
        Some(Value::Object(overrides)) => overrides,
        _ => serde_json::Map::new(),
    };
    let mut seen = std::collections::BTreeSet::new();
    let mut changes = Vec::new();
    for assignment in assignments {
        let (field, text) = assignment.split_once('=').context(StartupFailure(
            "Use set FIELD=VALUE or FIELD=default, such as set serviceMarkupBps=1000.",
        ))?;
        ensure!(
            FIELDS.contains(&field),
            StartupFailure(
                "Supported settings are depositScreening, serviceMarkupBps, serviceMarkupBpsByOperation, minimumProfitWei, quoteSeconds, maxBlockAgeSeconds, gasHeadroomBps, maxFeePerGasWei, maxTransactionWei, dailyBudgetWei, rootCommitBudgetWei, feeClaimGas, unsignedBytes, confirmations and workDifficulty."
            )
        );
        ensure!(
            seen.insert(field),
            StartupFailure("set names each field once.")
        );
        let value = match (field, text) {
            (_, "default") => None,
            ("depositScreening", _) => Some(json!(text.parse::<bool>().context(StartupFailure("depositScreening must be true, false or default."))?)),
            ("serviceMarkupBpsByOperation", _) => Some(json!(
                serde_json::from_str::<BTreeMap<String, u64>>(text).context(StartupFailure(
                    "serviceMarkupBpsByOperation is a JSON object of basis points by operation, such as {\"transfer\":500}."
                ))?
            )),
            (
                "minimumProfitWei" | "maxFeePerGasWei" | "maxTransactionWei" | "dailyBudgetWei"
                | "rootCommitBudgetWei",
                _,
            ) => {
                Some(json!(
                    config::uint(text)
                        .context(StartupFailure("The value must be a whole number of wei."))?
                        .to_string()
                ))
            }
            _ => Some(json!(
                u64::try_from(
                    config::uint(text)
                        .context(StartupFailure("The value must be a whole number."))?
                )
                .context(StartupFailure("The value is too large."))?
            )),
        };
        let old = overrides.get(field).cloned();
        if old != value {
            changes.push((field.to_owned(), old, value.clone()));
        }
        match value {
            Some(value) => overrides.insert(field.to_owned(), value),
            None => overrides.remove(field),
        };
    }
    if !overrides.is_empty() {
        fields.insert(OVERRIDES.to_owned(), Value::Object(overrides));
    }
    Ok((edited, changes))
}

/// `set FIELD=VALUE...`: changes the operator's overrides of pricing and limits in the saved
/// configuration `SEAL_RELAYER_CONFIG` names, and says what changed. A running service reads them
/// at its next start.
pub fn set_policy(root: &Path, assignments: &[String]) -> Result<()> {
    ensure_no_pending_reset()?;
    let path = PathBuf::from(env::var("SEAL_RELAYER_CONFIG").context(StartupFailure(
        "SEAL_RELAYER_CONFIG is missing. Select the initialized private environment with INTENT_ENV_FILE.",
    ))?);
    let (after, changes) = set_policy_at(root, &path, assignments)?;
    if changes.is_empty() {
        println!("No change: the saved configuration already has these settings.");
        return Ok(());
    }
    let shown = |value: &Option<Value>| match value {
        Some(value) => value.to_string(),
        None => "default".to_owned(),
    };
    for (field, old, new) in &changes {
        println!("{field}: {} -> {}", shown(old), shown(new));
    }
    println!(
        "Saved in {}. Quotes charge serviceMarkupBps={} over the network cost, minimumProfitWei={}, quoteSeconds={}.",
        path.display(),
        after.service_markup_bps,
        after.minimum_profit_wei,
        after.quote_seconds,
    );
    let running = executor_lock(&after).is_ok_and(|lock| lock.try_lock().is_err());
    println!(
        "{}",
        if running {
            "The running service keeps its current settings until it restarts: stop it and run make run again."
        } else {
            "The service uses them from its next start (make run)."
        }
    );
    Ok(())
}

/// `set_policy` on the saved configuration at `path`: the configuration as `make run` will select
/// it, and what changed. The changed configuration must select and validate as `make run` loads
/// it, with the same executor, pool and journal identity, before it replaces the file atomically,
/// private and with its owner. Nothing else in the file changes.
fn set_policy_at(
    root: &Path,
    path: &Path,
    assignments: &[String],
) -> Result<(Config, Vec<Change>)> {
    let file: Value = serde_json::from_slice(&fs::read(path).context(StartupFailure(
        "Cannot read SEAL_RELAYER_CONFIG. Check that its JSON file exists and is readable.",
    ))?)
    .context(StartupFailure("SEAL_RELAYER_CONFIG is not valid JSON."))?;
    let saved = file;
    let (edited, changes) = apply_settings(&saved, assignments)?;
    let (_, before) = select_saved(root, config::policy::effective(&saved)?)?;
    let (_, after) = select_saved(root, config::policy::effective(&edited)?)?;
    ensure!(
        restart::identity(&before) == restart::identity(&after),
        "Executor identity changed"
    );
    if !changes.is_empty() {
        replace_private(path, &serde_json::to_vec_pretty(&edited)?).context(StartupFailure(
            "Cannot save the configuration. Check that its directory is writable; the old file is unchanged.",
        ))?;
    }
    Ok((after, changes))
}

fn selected_config(mut config: Config, deployment: &Value, pins: &Value) -> Result<Config> {
    ensure!(
        deployment["chainId"] == config.chain_id,
        StartupFailure(
            "Selected deployment must use the configured chain. Keep the existing environment and select matching deployment files."
        )
    );
    let seal = seal_pool(deployment)?;
    let pool: Address = serde_json::from_value(seal["pool"].clone())?;
    let positions: Vec<config::PoolPosition> = serde_json::from_value(seal["positions"].clone())
        .context("Selected deployment has no position inventory")?;
    let mut hashes: BTreeMap<Address, String> = serde_json::from_value(pins["codeHashes"].clone())?;
    // Only upgrade a saved pool-only configuration that matches these pins exactly.
    // Never replace a saved sponsor or a differing set of contract hashes.
    let pool_only = config.margin_sponsor.is_none() && config.code_hashes == hashes;
    let sponsor = bind_margin(seal, &mut hashes)?;
    if pool_only && sponsor.is_some() {
        config.margin_sponsor = sponsor;
        config.code_hashes = hashes.clone();
    }
    ensure!(
        pool == config.pool
            && deployment["version"] == 1
            && pins["version"] == 1
            && pins["chainId"] == config.chain_id
            && serde_json::from_value::<Address>(pins["pool"].clone())? == pool
            && hashes.contains_key(&pool)
            && hashes == config.code_hashes
            && config.margin_sponsor == sponsor,
        StartupFailure("Selected pool must match the configured pool, positions and runtime pins.")
    );
    // Positions are matched by ID: a token's idle and Aave positions are distinct.
    ensure!(
        positions == config.positions
            && serde_json::to_value(&config.assets)?
                == deployment_assets(seal)?
                    .as_object()
                    .map(|assets| {
                        // The operator's prices and test fees are theirs; the run decides the rest.
                        let mut assets = assets.clone();
                        for (token, asset) in assets.iter_mut() {
                            if let Some(own) = config
                                .assets
                                .iter()
                                .find(|(key, _)| format!("{key:#x}") == *token)
                                .map(|(_, own)| own)
                            {
                                asset["usd"] = json!(own.usd);
                                asset["testFee"] = json!(own.test_fee);
                            }
                        }
                        Value::Object(assets)
                    })
                    .unwrap_or_default(),
        StartupFailure("Selected position metadata differs from the configured inventory.")
    );
    // The adapters belong to this selected deployment.
    let named = |key: &str| -> Result<Option<Address>> {
        Ok(seal
            .get(key)
            .filter(|value| !value.is_null())
            .map(|value| serde_json::from_value(value.clone()))
            .transpose()?)
    };
    let (adapter, route_solver) = (named("intentAdapter")?, named("routeSolver")?);
    let convert_adapter = named("convertAdapter")?;
    ensure!(
        config
            .convert_adapter
            .is_none_or(|configured| Some(configured) == convert_adapter),
        StartupFailure("The conversion adapter must be the selected run's ConvertAdapter.")
    );
    ensure!(
        config
            .intent_adapter
            .is_none_or(|configured| Some(configured) == adapter)
            && config
                .solver
                .as_ref()
                .is_none_or(|solver| Some(solver.contract) == route_solver),
        StartupFailure(
            "The intent adapter and solver must be the selected run's intentAdapter and routeSolver."
        )
    );
    config.validate()?;
    Ok(config)
}
pub async fn migrate_delivery() -> Result<()> {
    // Run by itself, this command has to bring an owned database up and put it back down.
    let owned = postgres::Cluster::owned()?;
    let started = match &owned {
        Some(cluster) if !cluster.running() => {
            cluster.start()?;
            true
        }
        _ => false,
    };
    let applied = apply_schemas().await;
    if let (true, Some(cluster)) = (started, owned) {
        cluster.stop();
    }
    applied?;
    println!(
        "Encrypted transfer and intent book schemas ready. Existing accounts and queues were preserved."
    );
    Ok(())
}
/// Whether the configured databases let this service create and alter its tables. Reads only: `run`
/// applies the schemas once its own checks have passed.
async fn may_apply_schemas() -> Result<bool> {
    let main = env::var("SEAL_DATABASE_URL")?;
    let transfers = env::var("SEAL_TRANSFER_DATABASE_URL").unwrap_or_else(|_| main.clone());
    for (url, schemas) in [
        (&transfers, &["seal_delivery"][..]),
        (
            &main,
            &["seal_book", "seal_backup", "seal_deposit_addresses"],
        ),
    ] {
        if !may_alter(&*db::lazy_pool(url)?.get().await?, schemas).await? {
            return Ok(false);
        }
    }
    Ok(true)
}
async fn may_alter(client: &tokio_postgres::Client, schemas: &[&str]) -> Result<bool> {
    Ok(client
        .query_one(
            "SELECT has_database_privilege(current_database(),'CREATE')
               AND NOT EXISTS(SELECT 1 FROM pg_namespace
                 WHERE nspname=ANY($1) AND NOT pg_has_role(nspowner,'USAGE'))
               AND NOT EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
                 WHERE n.nspname=ANY($1) AND c.relkind='r' AND NOT pg_has_role(c.relowner,'USAGE'))",
            &[&schemas],
        )
        .await?
        .get(0))
}
fn delivery_store(main: &str) -> Result<Store> {
    Ok(Store {
        pool: db::lazy_pool(
            &env::var("SEAL_TRANSFER_DATABASE_URL").unwrap_or_else(|_| main.to_owned()),
        )?,
    })
}
/// Transfer ciphertexts may live in a database of their own. The intent book always lives in the
/// main one, because that is the database the hub reads.
async fn apply_schemas() -> Result<()> {
    let main = env::var("SEAL_DATABASE_URL")?;
    let transfers = env::var("SEAL_TRANSFER_DATABASE_URL").unwrap_or_else(|_| main.clone());
    db::lazy_pool(&transfers)?
        .get()
        .await?
        .batch_execute(super::super::storage::delivery::SCHEMA)
        .await?;
    let client = db::lazy_pool(&main)?.get().await?;
    client.batch_execute(crate::storage::book::SCHEMA).await?;
    client.batch_execute(crate::storage::backup::SCHEMA).await?;
    client
        .batch_execute(crate::storage::deposit_addresses::SCHEMA)
        .await?;
    Ok(())
}
pub fn initialize(root: &Path, env_file: &Path, executor: Option<Address>) -> Result<()> {
    initialize_at(root, env_file, false, executor)
}

fn initialize_at(
    root: &Path,
    env_file: &Path,
    resume: bool,
    external: Option<Address>,
) -> Result<()> {
    let existing = if resume && env_file.exists() {
        Some(private_env(env_file)?)
    } else {
        None
    };
    ensure!(
        resume || !env_file.exists(),
        ".env already exists; existing keys preserved. Use make run."
    );
    let run = Run::selected(root)?;
    let deployment = &run.deployment;
    if let Some(address) = external {
        ensure!(
            !address.is_zero()
                && !resume
                && matches!(
                    (
                        deployment["chainId"].as_u64(),
                        env_file.file_name().and_then(OsStr::to_str)
                    ),
                    (Some(1), Some("ethereum.env")) | (Some(8453), Some("base.env"))
                ),
            StartupFailure(
                "Use --executor-address only with a new ethereum.env or base.env and its matching deployment."
            )
        );
    }
    let selected_rpc = env::var("SEAL_RPC_URL").ok();
    let rpc_url = selected_rpc
        .as_deref()
        .or_else(|| deployment["rpcUrl"].as_str())
        .context("Missing deployment RPC")?;
    run.require_rehearsal_rpc(rpc_url)?;
    Rpc::at(rpc_url.into())?;
    ensure!(
        seal_pool(deployment)?["positions"]
            .as_array()
            .is_some_and(|positions| !positions.is_empty()),
        "Missing deployment positions"
    );
    if let Some(values) = &existing {
        require_keys(&SEEDS, |name| values.contains_key(name))?;
    }
    if let Some(values) = &existing
        && let Some(path) = values.get("SEAL_RELAYER_CONFIG")
        && Path::new(path).exists()
    {
        let config = Config::parse(Config::resolve(serde_json::from_slice(&fs::read(path)?)?)?)?;
        config.validate()?;
        ensure!(
            config.chain_id == deployment["chainId"].as_u64().unwrap()
                && config.pool == run.pool()?,
            "Existing executor belongs to another pool. make run moves it to the selected run."
        );
        println!("Existing executor, policy and recovery state preserved.");
        return Ok(());
    }
    environment::require_unsplit(env_file)?;
    let instance = root.join(".local/testnet-v1/relayer").join(format!(
        "wallet-{}-{}",
        rpc::now(),
        hex::encode(&crypto::random_key()[..4])
    ));
    private_dir(&instance)?;
    let keys_file = instance.join("keys.env");
    let mut keys = if let Some(values) = &existing {
        values.clone()
    } else {
        // A mainnet executor also gets the reserve key that tops it up. Sepolia funds by hand.
        create_keys(
            keys_file.to_string_lossy().into_owned(),
            deployment["chainId"] != 11155111,
            external,
        )?;
        private_env(&keys_file)?
    };
    require_keys(&KEYS, |name| {
        keys.contains_key(name) || (name == "SEAL_EXECUTOR_PRIVATE_KEY" && external.is_some())
    })?;
    let executor = match external {
        Some(address) => address,
        None => keys["SEAL_EXECUTOR_PRIVATE_KEY"]
            .parse::<Secp256k1Signer>()?
            .address(),
    };
    let [submission] = seed_publics(&keys)?;
    crate::domain::stark::FeeKey::parse(&keys["SEAL_FEE_SPEND_KEY"])?;
    ensure!(
        !keys
            .get("SEAL_JOURNAL_PATH")
            .is_some_and(|path| Path::new(path).exists()),
        "Recovery journal exists without its configuration; restore the configuration instead of reinitializing"
    );
    let config_file = keys
        .get("SEAL_RELAYER_CONFIG")
        .map(PathBuf::from)
        .unwrap_or_else(|| instance.join("config.json"));
    let mut config = config::policy::effective(&default_policy())?;
    for (field, value) in [
        ("chainId", deployment["chainId"].clone()),
        ("executor", json!(executor)),
        ("submissionKey", json!(submission)),
    ] {
        config[field] = value;
    }
    run.bind(&mut config)?;
    if matches!(deployment["chainId"].as_u64(), Some(1 | 8453)) {
        production_feed_defaults(&mut config)?;
    }
    selected_config(
        serde_json::from_value(config.clone())?,
        deployment,
        &run.pins,
    )?;
    private_write(
        &config_file,
        &serde_json::to_vec_pretty(&config::policy::saved(config)?)?,
    )?;
    let database = env::var("SEAL_DATABASE_URL").unwrap_or_default();
    if !database.is_empty() {
        db::lazy_pool(&database)?;
    }
    let journal_path = keys
        .get("SEAL_JOURNAL_PATH")
        .cloned()
        .unwrap_or_else(|| instance.join("journal.bin").to_string_lossy().into_owned());
    let journal_key = keys
        .get("SEAL_JOURNAL_KEY")
        .cloned()
        .unwrap_or_else(|| hex::encode(crypto::random_key()));
    keys.extend(BTreeMap::from([
        ("SEAL_DATABASE_URL".into(), database),
        ("SEAL_EXECUTOR_ADDRESS".into(), executor.to_string()),
        ("SEAL_RPC_URL".into(), rpc_url.into()),
        (
            "SEAL_RELAYER_CONFIG".into(),
            config_file.to_string_lossy().into_owned(),
        ),
        (
            "SEAL_BIND".into(),
            env::var("SEAL_BIND").unwrap_or_else(|_| "127.0.0.1:8789".into()),
        ),
        ("SEAL_JOURNAL_PATH".into(), journal_path),
        ("SEAL_JOURNAL_KEY".into(), journal_key),
        (
            "SEAL_RELAYER_ORIGIN".into(),
            env::var("SEAL_RELAYER_ORIGIN")
                .unwrap_or_else(|_| deployment["relayerUrl"].as_str().unwrap_or("").into()),
        ),
    ]));
    if matches!(deployment["chainId"].as_u64(), Some(1 | 8453))
        || env::var_os("SEAL_TESTNET_RUN").is_some()
        || env::var_os("SEAL_DEPLOYMENT_RUN").is_some()
    {
        keys.insert(
            "SEAL_DEPLOYMENT_RUN".into(),
            Run::directory(root)
                .canonicalize()?
                .to_string_lossy()
                .into_owned(),
        );
    }
    if let Ok(url) = env::var("SEAL_TRANSFER_DATABASE_URL") {
        keys.insert("SEAL_TRANSFER_DATABASE_URL".into(), url);
    }
    let text = env_text(keys)?;
    if existing.is_some() {
        replace_private(env_file, text.as_bytes())?;
    } else {
        private_write(env_file, text.as_bytes())?;
        fs::remove_file(keys_file)?;
    }
    if external.is_some() {
        println!(
            "Configured executor {executor}. Supply its key in the repository .env and run make check-all before make run-all."
        );
        return Ok(());
    }
    println!(
        "Created executor: {executor}\nSaved keys and settings in {}\nUse this same private environment for setup and run. Review its chain, signing policy and funding before accepting transactions. Existing nginx/TLS configuration is preserved.",
        env_file.display()
    );
    Ok(())
}

/// The seeds of the keys the configuration publishes.
const SEEDS: [&str; 1] = ["SEAL_SUBMISSION_SEED"];
/// What every private environment holds.
const KEYS: [&str; 5] = [
    "SEAL_EXECUTOR_PRIVATE_KEY",
    "SEAL_SUBMISSION_SEED",
    "SEAL_FEE_SPEND_KEY",
    "SEAL_QUOTE_KEY",
    "SEAL_ADMISSION_KEY",
];

fn require_keys(names: &[&str], has: impl Fn(&str) -> bool) -> Result<()> {
    // Releases before X-Wing had no seeds. Which case this is cannot be told from here.
    ensure!(
        SEEDS.iter().all(|name| !names.contains(name) || has(name)),
        StartupFailure(
            "Existing environment is missing a required key; restore it instead of rotating keys. If this environment is from a version before X-Wing encryption, make reset replaces its keys and drops the data sealed under them (intent-service-rs/SETUP.md, Reset a relayer)."
        )
    );
    ensure!(
        names.iter().all(|name| has(name)),
        StartupFailure(
            "Existing environment is missing a required key; restore it instead of rotating keys"
        )
    );
    Ok(())
}

/// The submission public key of a private environment's seed.
fn seed_publics(keys: &BTreeMap<String, String>) -> Result<[String; 1]> {
    let seed = |name: &str| -> Result<Zeroizing<[u8; 32]>> {
        Ok(Zeroizing::new(crypto::fixed(
            keys.get(name).context("Required private key missing")?,
        )?))
    };
    Ok([crypto::SubmissionKeys::new(&*seed(SEEDS[0])?)
        .public()
        .prefixed()])
}

// Replace private metadata atomically; recovery journal bytes are never rewritten here.
pub(super) fn replace_private(path: &Path, bytes: &[u8]) -> Result<()> {
    let temporary = staged(path, bytes)?;
    if let Err(error) = fs::rename(&temporary, path) {
        fs::remove_file(&temporary)?;
        return Err(error.into());
    }
    fs::File::open(path.parent().context("Missing private directory")?)?.sync_all()?;
    Ok(())
}

/// `bytes` in a private file beside `path` with its owner, ready to replace it. None is left on
/// failure.
pub(super) fn staged(path: &Path, bytes: &[u8]) -> Result<PathBuf> {
    let owner = match fs::symlink_metadata(path) {
        Ok(metadata) => {
            ensure!(
                metadata.is_file(),
                "Private metadata must be a regular file"
            );
            Some((metadata.uid(), metadata.gid()))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => return Err(error.into()),
    };
    let temporary =
        path.with_extension(format!("setup-{}", hex::encode(&crypto::random_key()[..8])));
    let written = private_write(&temporary, bytes).and_then(|()| {
        if let Some((uid, gid)) = owner {
            unix_fs::chown(&temporary, Some(uid), Some(gid))?;
        }
        Ok(())
    });
    if written.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    written.map(|()| temporary)
}

pub(super) fn check_identity(keys: &BTreeMap<String, String>, config: &Config) -> Result<()> {
    let key = |name: &str| keys.get(name).context("Required private key missing");
    for name in ["SEAL_QUOTE_KEY", "SEAL_ADMISSION_KEY", "SEAL_JOURNAL_KEY"] {
        crypto::fixed::<32>(key(name)?)?;
    }
    let executor = key("SEAL_EXECUTOR_PRIVATE_KEY")?.parse::<Secp256k1Signer>()?;
    ensure!(
        executor.address() == config.executor,
        "Executor key mismatch"
    );
    ensure!(
        seed_publics(keys)? == [config.submission_key.clone()],
        "Encryption key mismatch"
    );
    crate::domain::stark::FeeKey::parse(key("SEAL_FEE_SPEND_KEY")?)
        .context("Invalid fee spending key")?;
    Ok(())
}

fn setup_step<T>(result: Result<T>, message: &str) -> Result<T> {
    result.map_err(|error| {
        // Never print a provider/database error chain: it can contain credentials.
        if let Some(failure) = error.downcast_ref::<config::ConfigurationFailure>() {
            eprintln!("Setup failed: {failure}");
        } else if let Some(failure) = error.downcast_ref::<StartupFailure>() {
            eprintln!("Setup failed: {failure}");
        } else {
            eprintln!("Setup failed: {message}");
        }
        anyhow::anyhow!("Setup step failed")
    })
}

/// Reuse infrastructure credentials for a fresh deployment, never its signing
/// identity, selected run, private configuration or recovery journal.
pub async fn setup_from_env(
    root: &Path,
    destination: &Path,
    source: &Path,
    execute: bool,
) -> Result<()> {
    let destination = if destination.is_absolute() {
        destination.to_path_buf()
    } else {
        root.join(destination)
    };
    ensure!(
        !destination.exists(),
        StartupFailure(
            "--from-env requires a new INTENT_ENV_FILE. Existing environments are never overwritten; resume setup without --from-env."
        )
    );
    let source = if source.is_absolute() {
        source.to_path_buf()
    } else {
        root.join(source)
    };
    let values = private_env(&source)?;
    let mut child = Command::new(env::current_exe()?);
    super::child::Helper::Setup.prepare(child.as_std_mut());
    child
        .current_dir(root)
        .arg("--env")
        .arg(&destination)
        .arg("setup");
    if execute {
        child.arg("--execute");
    }
    for name in [
        "SEAL_DATABASE_URL",
        "SEAL_TRANSFER_DATABASE_URL",
        "SEAL_RPC_URL",
        "SEAL_RELAYER_ORIGIN",
        "SEAL_BIND",
    ] {
        if let Some(value) = values.get(name).filter(|value| !value.is_empty()) {
            child.env(name, value);
        }
    }
    let status = child.status().await.context(StartupFailure(
        "Cannot start setup for the new private environment.",
    ))?;
    ensure!(
        status.success(),
        StartupFailure(
            "New deployment setup did not complete. The source environment and journal are unchanged. If the new environment was created, resume setup with that INTENT_ENV_FILE without --from-env."
        )
    );
    Ok(())
}

pub async fn setup(root: &Path, env_file: &Path, execute: bool) -> Result<()> {
    let env_file = if env_file.is_absolute() {
        env_file.to_path_buf()
    } else {
        root.join(env_file)
    };
    if env_file.exists() {
        load_env(&env_file)?;
    }
    ensure!(
        !env::var("SEAL_DATABASE_URL").unwrap_or_default().is_empty(),
        "Set SEAL_DATABASE_URL privately before setup"
    );
    ensure_no_pending_reset()?;
    setup_step(
        initialize_at(root, &env_file, true, None),
        "check the selected deployment files and private environment; existing keys are preserved",
    )?;
    load_env(&env_file)?;
    let mut config = setup_step(
        load_selected_config(root),
        "check SEAL_RELAYER_CONFIG and its deployment settings",
    )?;
    let keys = private_env(&env_file)?;
    let identity_check = check_identity(&keys, &config);
    setup_step(
        identity_check,
        "private keys do not match the existing deployment identity; restore the matching environment",
    )?;
    let rpc = Rpc::new()?;
    let head = setup_step(
        rpc.head(&config).await,
        "RPC must serve the selected chain with a fresh head",
    )?;
    setup_step(
        rpc.verify_deployment(&config, &head).await,
        "deployed bytecode, contract pins or pool scope do not match the selected run",
    )?;
    if execute {
        ensure!(
            config.chain_id == 11155111,
            "--execute setup is only for Sepolia"
        );
    }
    let url = env::var("SEAL_DATABASE_URL")?;
    let pool = setup_step(
        db::lazy_pool(&url),
        "database URL must require verified TLS",
    )?;
    let client = setup_step(
        pool.get().await.map_err(Into::into),
        "cannot connect to PostgreSQL with verified TLS; check credentials and connectivity",
    )?;
    setup_step(
        client
            .batch_execute(super::super::storage::delivery::SCHEMA)
            .await
            .map_err(Into::into),
        "delivery schema migration failed; use a dedicated database owner with CREATE permission",
    )?;
    setup_step(
        client
            .batch_execute(include_str!("../../migrations/005_deferred.sql"))
            .await
            .map_err(Into::into),
        "deferred schema migration failed; the runtime role must own its dedicated schemas",
    )?;
    if execute && config.mode != "test-subsidy" {
        config.mode = "test-subsidy".into();
        config.validate()?;
        replace_private(
            Path::new(&env::var("SEAL_RELAYER_CONFIG")?),
            &serde_json::to_vec_pretty(&config.saved_value()?)?,
        )?;
    }
    println!(
        "Setup ready: executor={}, chain={}, mode={}. Start with --env {} run.",
        config.executor,
        config.chain_id,
        config.mode,
        env_file.display()
    );
    Ok(())
}

/// The checked-in Sepolia deployment `init` and `run` use unless `SEAL_TESTNET_RUN` selects another.
const DEFAULT_RUN: &str = "config/sepolia";
/// Each stage of stopping, the HTTP drain and the relayer's last command, gets at most this long.
const DRAIN_SECONDS: u64 = 3;

#[cfg(test)]
mod tests {
    use super::super::super::tests::support;
    use super::{requested_subsidy, *};
    use alloy::primitives::{Address, B256};
    use std::{env, ffi::OsStr, os::unix::fs::PermissionsExt};

    #[test]
    fn main_workers_disable_rfq_and_use_pinned_profitable_intent_routes() -> Result<()> {
        use crate::domain::treasury;
        for chain in [1, 8453] {
            let adapter = Address::repeat_byte(1);
            let contract = Address::repeat_byte(2);
            let seal = json!({"intentAdapter":adapter,"routeSolver":contract});
            let endpoint = (chain == 1).then(|| "https://private.example".to_owned());
            let mut cfg = support::config();
            cfg.chain_id = chain;
            cfg.mode = "profitable".into();
            cfg.pause_signing = false;
            cfg.solver = None;
            cfg.treasury = None;
            cfg.rfq = Some(serde_json::from_value(
                json!({"adapter":Address::repeat_byte(3)}),
            )?);
            cfg.intent_adapter = Some(adapter);
            cfg.code_hashes.insert(adapter, "a".into());
            cfg.service_markup_bps = 1_000;
            // Missing or inconsistent inputs fail at the barrier before a database is opened.
            assert!(
                production_worker(&mut cfg.clone(), &seal, endpoint.clone(), false, None).is_err()
            );
            assert!(
                production_worker(&mut cfg.clone(), &seal, endpoint.clone(), true, None).is_err()
            );
            cfg.code_hashes.insert(contract, "b".into());
            if chain == 1 {
                assert!(production_worker(&mut cfg.clone(), &seal, None, true, None).is_err());
                assert!(
                    production_worker(
                        &mut cfg.clone(),
                        &seal,
                        endpoint.clone(),
                        true,
                        Some("http://127.0.0.1:8545")
                    )
                    .is_err()
                );
            }
            let mut sim = cfg.clone();
            sim.mode = "simulate".into();
            production_worker(&mut sim, &seal, None, false, None)?;
            assert!(sim.rfq.is_none() && sim.solver.is_none());
            production_worker(&mut cfg, &seal, endpoint.clone(), true, None)?;
            assert!(cfg.rfq.is_none());
            let solver = cfg.solver.as_ref().unwrap();
            let venue = treasury::Policy::for_chain(chain);
            assert_eq!(solver.contract, contract);
            assert_eq!(solver.private_rpc_url, endpoint);
            assert_eq!(solver.wrapped_native, Some(venue.weth));
            assert_eq!(solver.quoter, Some(venue.quoter));
            assert_eq!(solver.swap_router, venue.router);
            assert_eq!(solver.fee_tiers, [100, 500, 3_000, 10_000]);
            assert_eq!(solver.min_notional_usd, 0);
            assert_eq!(solver.min_gas_margin_bps, 1_000);
            assert!(cfg.treasury.as_ref().unwrap().gas_wallet.is_some());
            if chain == 8453 {
                assert!(solver.via.contains(&treasury::BASE_USDC));
                assert!(!solver.via.contains(&treasury::ETHEREUM_USDC));
            }
            let local = "http://127.0.0.1:8545";
            let mut rehearsal = cfg.clone();
            rehearsal.solver.as_mut().unwrap().private_rpc_url =
                Some("https://private.example".into());
            assert!(production_worker(&mut rehearsal, &seal, None, true, Some(local)).is_err());
            rehearsal.solver.as_mut().unwrap().private_rpc_url = Some(local.into());
            production_worker(&mut rehearsal, &seal, None, true, Some(local))?;
            for (saved, expected) in [(0, 1_000), (2_000, 2_000)] {
                cfg.solver.as_mut().unwrap().min_gas_margin_bps = saved;
                production_worker(&mut cfg, &seal, None, true, None)?;
                assert_eq!(cfg.solver.as_ref().unwrap().min_gas_margin_bps, expected);
            }
        }
        Ok(())
    }

    #[test]
    fn default_ethereum_solver_requires_both_pins_and_preserves_explicit_settings() {
        let mut config = support::config();
        let adapter = Address::repeat_byte(1);
        let contract = Address::repeat_byte(2);
        let seal = json!({"intentAdapter":adapter, "routeSolver":contract});
        let bind =
            |c: &mut Config| bind_ethereum_solver(c, &seal, "https://private.example".into());
        config.chain_id = 1;
        config.intent_adapter = Some(adapter);
        config.code_hashes.insert(adapter, "a".into());
        assert!(bind(&mut config).is_err());
        config.code_hashes.insert(contract, "b".into());
        bind(&mut config).unwrap();
        let solver = config.solver.as_ref().unwrap();
        assert_eq!(solver.contract, contract);
        assert_eq!(solver.fee_tiers, [100, 500, 3000, 10000]);
        assert_eq!(solver.via.len(), 3);
        assert_eq!(solver.max_fee_per_gas_wei, config.max_fee_per_gas_wei);
        assert_eq!(solver.min_notional_usd, 0);
        assert!(solver.min_gas_margin_bps > 0);
        assert!(bind(&mut config).is_err());
        config.chain_id = 11155111;
        config.solver = None;
        assert!(bind(&mut config).is_err());
    }

    /// A missing seed also points at `make reset`, which an environment from before X-Wing needs.
    /// Another missing key does not.
    #[test]
    fn only_a_missing_seed_points_at_reset() {
        let refusal = |missing: &str| {
            require_keys(&KEYS, |name| name != missing)
                .unwrap_err()
                .to_string()
        };
        for seed in SEEDS {
            let refusal = refusal(seed);
            assert!(refusal.contains("restore it instead of rotating keys"));
            assert!(refusal.contains("make reset"), "{seed}");
        }
        let refusal = refusal("SEAL_QUOTE_KEY");
        assert!(refusal.contains("restore it instead of rotating keys"));
        assert!(!refusal.contains("make reset"));
        require_keys(&KEYS, |_| true).unwrap();
    }

    /// A checkout whose default run is a Sepolia deployment of the hash-based pool: ETH idle and
    /// in Aave, and a six-decimal token idle.
    fn seal_run_checkout() -> PathBuf {
        let root = env::temp_dir().join(format!("seal-run-{}", hex::encode(crypto::random_key())));
        let run = root.join(DEFAULT_RUN);
        fs::create_dir_all(&run).unwrap();
        let pool = "0x0000000000000000000000000000000000000100";
        let token = "0x0000000000000000000000000000000000000aaa";
        let position = |token: &str, mode: u8| {
            format!(
                "0x{:0>24}{}",
                if mode == 1 { "1" } else { "0" },
                &token[2..]
            )
        };
        fs::write(
            run.join("testnet-config.json"),
            json!({"version": 1, "chainId": 11155111, "local": false, "sealPool": {
            "chainId": 11155111, "pool": pool, "deploymentBlock": 7,
            "weth": "0x0000000000000000000000000000000000000eee",
            "positions": [
                {"id": position(&format!("0x{}", "0".repeat(40)), 0), "token": Address::ZERO,
                    "symbol": "ETH", "decimals": 18, "mode": "idle"},
                {"id": position(&format!("0x{}", "0".repeat(40)), 1), "token": Address::ZERO,
                    "symbol": "ETH", "decimals": 18, "mode": "aave"},
                {"id": position(token, 0), "token": token, "symbol": "USDC", "decimals": 6,
                    "mode": "idle"},
            ]}})
            .to_string(),
        )
        .unwrap();
        fs::write(
            run.join("relayer-pins.json"),
            json!({"version": 1, "chainId": 11155111, "pool": pool,
                "codeHashes": {pool: format!("0x{}", "ab".repeat(32))}})
            .to_string(),
        )
        .unwrap();
        root
    }

    #[test]
    fn ethereum_catalog_requires_matching_wallet_and_relayer_pins() {
        let root = seal_run_checkout();
        let dir = root.join(DEFAULT_RUN);
        let mut run = Run::read(&dir).unwrap();
        let pool = run.deployment["sealPool"]["pool"].clone();
        run.deployment["chainId"] = json!(1);
        run.deployment["sealPool"]["chainId"] = json!(1);
        run.deployment["pool"] = pool.clone();
        run.pins["chainId"] = json!(1);
        run.deployment["codeHashes"] = run.pins["codeHashes"].clone();
        run.deployment["sealPool"]["codeHashes"] = run.pins["codeHashes"].clone();
        fs::write(dir.join("mainnet-config.json"), run.deployment.to_string()).unwrap();
        fs::write(dir.join("relayer-pins.json"), run.pins.to_string()).unwrap();
        assert!(Run::read(&dir).is_err());
        fs::remove_file(dir.join("testnet-config.json")).unwrap();
        Run::read(&dir).unwrap();
        run.deployment["codeHashes"][pool.as_str().unwrap()] =
            json!(format!("0x{}", "cd".repeat(32)));
        fs::write(dir.join("mainnet-config.json"), run.deployment.to_string()).unwrap();
        assert!(Run::read(&dir).is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn mainnet_margin_sponsors_are_pinned_on_init_and_on_upgrade() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
        for network in ["base", "ethereum"] {
            let run = Run::read(&root.join("config").join(network)).unwrap();
            let seal = &run.deployment["sealPool"];
            let entry = seal["marginAdapters"]
                .as_array()
                .unwrap()
                .iter()
                .find(|e| e["open"] == true)
                .unwrap();
            let operator = support::config();
            let mut raw = config::policy::effective(&default_policy()).unwrap();
            raw["chainId"] = seal["chainId"].clone();
            raw["executor"] = json!(operator.executor);
            raw["submissionKey"] = json!(operator.submission_key);
            run.bind(&mut raw).unwrap();
            production_feed_defaults(&mut raw).unwrap();
            let select = |config| selected_config(config, &run.deployment, &run.pins);
            let fresh = Config::parse(raw).unwrap();
            assert_eq!(
                fresh.margin_sponsor,
                Some(serde_json::from_value(entry["sponsor"].clone()).unwrap())
            );
            for (address, hash) in entry["codeHashes"].as_object().unwrap() {
                assert_eq!(
                    fresh.code_hashes[&address.parse::<Address>().unwrap()],
                    hash.as_str().unwrap()
                );
            }
            select(fresh.clone()).unwrap();
            let mut old = fresh.clone();
            old.margin_sponsor = None;
            old.code_hashes = serde_json::from_value(run.pins["codeHashes"].clone()).unwrap();
            let upgraded = select(old.clone()).unwrap();
            assert_eq!(restart::identity(&old), restart::identity(&upgraded));
            assert_eq!(upgraded.code_hashes, fresh.code_hashes);
            assert_eq!(upgraded.margin_sponsor, fresh.margin_sponsor);
            assert_eq!(upgraded.mode, old.mode);
            old.code_hashes.remove(&old.pool);
            assert!(select(old).is_err());
            let mut wrong = fresh.clone();
            wrong.margin_sponsor = Some(Address::with_last_byte(77));
            assert!(select(wrong).is_err());
            let mut changed = fresh;
            changed.code_hashes.insert(
                changed.margin_sponsor.unwrap(),
                format!("{:#x}", B256::repeat_byte(73)),
            );
            assert!(select(changed).is_err());
        }
    }

    #[test]
    fn margin_requires_a_single_active_generation_with_its_own_pins() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
        let run = Run::read(&root.join("config/base")).unwrap();
        let seal = &run.deployment["sealPool"];
        let entry = seal["marginAdapters"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["open"] == true)
            .unwrap();
        let mut closed = entry.clone();
        closed["open"] = json!(false);
        let bind = |entries: Value| {
            bind_margin(
                &json!({"chainId":8453,"marginAdapters":entries}),
                &mut serde_json::from_value(run.pins["codeHashes"].clone()).unwrap(),
            )
        };
        assert_eq!(bind(json!([closed])).unwrap(), None);
        assert!(bind(json!([closed, entry])).unwrap().is_some());
        assert!(bind(json!([entry, entry])).is_err());
        let mut bad = entry.clone();
        bad["walletAdapter"] = entry["sponsor"].clone();
        assert!(bind(json!([bad])).is_err());
        let mut bad = entry.clone();
        bad["codeHashes"]
            .as_object_mut()
            .unwrap()
            .remove(entry["sponsor"].as_str().unwrap());
        assert!(bind(json!([bad])).is_err());
        let mut bad = entry.clone();
        bad["codeHashes"][seal["pool"].as_str().unwrap()] = json!(B256::repeat_byte(2));
        assert!(bind(json!([bad])).is_err());
    }

    /// Exercise the files a VPS picks up from Git, including a second restart after the move.
    #[test]
    fn a_new_sepolia_pool_replaces_old_addresses_and_keeps_the_executor() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
        let run = Run::selected(root).unwrap();
        let seal = &run.deployment["sealPool"];
        let old_pool = Address::with_last_byte(0x91);
        let old_factory = Address::with_last_byte(0x92);
        let operator = support::config();
        let mut raw = config::policy::effective(&default_policy()).unwrap();
        raw["chainId"] = json!(11155111);
        raw["executor"] = json!(operator.executor);
        raw["submissionKey"] = json!(operator.submission_key);
        raw["pool"] = json!(old_pool);
        raw["deploymentBlock"] = json!(7);
        raw["depositAddressFactory"] = json!(old_factory);
        raw["previousDepositAddressFactory"] = json!(Address::with_last_byte(0x93));
        raw["codeHashes"] = json!({
            old_pool.to_string(): B256::repeat_byte(1),
            old_factory.to_string(): B256::repeat_byte(2),
        });
        let (old, moved) = select_saved(root, raw).unwrap();
        assert_eq!(old.pool, old_pool);
        assert_eq!(moved.executor, operator.executor);
        assert_eq!(moved.submission_key, operator.submission_key);
        assert_eq!(moved.pool, run.pool().unwrap());
        assert_eq!(moved.deployment_block, seal["deploymentBlock"].as_u64());
        assert!(!moved.code_hashes.contains_key(&old_pool));
        assert!(!moved.code_hashes.contains_key(&old_factory));
        for (field, value) in [
            ("depositAddressFactory", moved.deposit_address_factory),
            (
                "previousDepositAddressFactory",
                moved.previous_deposit_address_factory,
            ),
            ("depositAdapter", moved.deposit_adapter),
            ("batchSettlement", moved.batch_settlement),
            ("convertAdapter", moved.convert_adapter),
            ("intentAdapter", moved.intent_adapter),
        ] {
            let expected: Option<Address> = serde_json::from_value(seal[field].clone()).unwrap();
            assert_eq!(value, expected, "{field}");
            if let Some(address) = value {
                assert!(moved.code_hashes.contains_key(&address), "{field}");
            }
        }
        let saved = Config::resolve(moved.saved_value().unwrap()).unwrap();
        let (current, again) = select_saved(root, saved).unwrap();
        assert_eq!(current.pool, moved.pool);
        assert_eq!(again.saved_value().unwrap(), moved.saved_value().unwrap());
    }

    #[test]
    fn a_same_pool_restart_follows_the_replacement_factory_and_preserves_the_executor() {
        let root = seal_run_checkout();
        let directory = root.join(DEFAULT_RUN);
        let mut run = Run::read(&directory).unwrap();
        let previous = Address::with_last_byte(0xd1);
        let active = Address::with_last_byte(0xd2);
        let mut raw = serde_json::to_value(support::config()).unwrap();
        raw["chainId"] = json!(11155111);
        run.deployment["sealPool"]["depositAddressFactory"] = json!(previous);
        run.pins["codeHashes"][format!("{previous:#x}")] = json!(B256::repeat_byte(1));
        run.bind(&mut raw).unwrap();
        raw["depositSweeps"] = json!({"pollSeconds": 37});
        run.deployment["sealPool"]["previousDepositAddressFactory"] = json!(previous);
        run.deployment["sealPool"]["depositAddressFactory"] = json!(active);
        run.pins["codeHashes"][format!("{active:#x}")] = json!(B256::repeat_byte(2));
        fs::write(
            directory.join("testnet-config.json"),
            run.deployment.to_string(),
        )
        .unwrap();
        fs::write(directory.join("relayer-pins.json"), run.pins.to_string()).unwrap();
        let (saved, mut selected) = select_saved(&root, raw).unwrap();
        assert_eq!(saved.deposit_address_factory, Some(previous));
        assert_eq!(selected.deposit_address_factory, Some(active));
        assert_eq!(selected.previous_deposit_address_factory, Some(previous));
        assert_eq!(selected.pool, saved.pool);
        assert_eq!(selected.executor, saved.executor);
        assert_eq!(selected.deposit_sweeps.poll_seconds, 37);
        selected.previous_deposit_address_factory = Some(active);
        assert!(selected.validate().is_err());
        selected.previous_deposit_address_factory = Some(previous);
        selected.code_hashes.remove(&previous);
        assert!(selected.validate().is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn the_selected_sepolia_run_replaces_the_old_solver_venue() {
        let root = seal_run_checkout();
        let mut run = Run::read(&root.join(DEFAULT_RUN)).unwrap();
        let (adapter, contract, wrapped) = (
            Address::with_last_byte(0xad),
            Address::with_last_byte(0x5e),
            Address::with_last_byte(0x77),
        );
        run.deployment["sealPool"]["intentAdapter"] = json!(adapter);
        run.deployment["sealPool"]["routeSolver"] = json!(contract);
        run.pins["solver"] = json!({
            "contract": contract,
            "swapRouter": Address::with_last_byte(0x03),
            "wrappedNative": wrapped,
            "pollSeconds": 4,
            "maxFeePerGasWei": "2000000000"
        });
        let mut config = serde_json::to_value(support::config()).unwrap();
        config["solver"] = json!({ "swapRouter": Address::with_last_byte(0x02) });
        run.bind(&mut config).unwrap();
        assert_eq!(config["solver"], run.pins["solver"]);
    }

    /// A run with an intent book binds its adapter, and a saved solver fills through the run's
    /// `routeSolver` with its own settings. Without a saved solver none is made up.
    #[test]
    fn a_run_binds_its_intent_adapter_and_route_solver() {
        let root = seal_run_checkout();
        let mut run = Run::read(&root.join(DEFAULT_RUN)).unwrap();
        let (adapter, solver) = (Address::with_last_byte(0xad), Address::with_last_byte(0x5e));
        run.deployment["sealPool"]["intentAdapter"] = json!(adapter);
        run.deployment["sealPool"]["routeSolver"] = json!(solver);
        let mut config = serde_json::to_value(support::config()).unwrap();
        config["intentAdapter"] = json!(Address::with_last_byte(0x01));
        config["solver"] = json!({"contract": Address::with_last_byte(0x02),
            "swapRouter": Address::with_last_byte(0x03), "pollSeconds": 5,
            "maxFeePerGasWei": "100"});
        let mut bare = config.clone();
        run.bind(&mut config).unwrap();
        assert_eq!(config["intentAdapter"], json!(adapter));
        assert_eq!(config["solver"]["contract"], json!(solver));
        assert_eq!(config["solver"]["pollSeconds"], 5);
        bare.as_object_mut().unwrap().remove("solver");
        run.bind(&mut bare).unwrap();
        assert_eq!(bare["intentAdapter"], json!(adapter));
        assert!(bare.get("solver").is_none());
        fs::remove_dir_all(root).unwrap();
    }

    /// A run binds the pool, its positions and its first block, Sepolia's budgets, and none of
    /// the market's contracts, whatever the configuration had.
    #[test]
    fn a_run_binds_its_pool_and_positions_and_no_market() {
        let root = seal_run_checkout();
        let run = Run::read(&root.join(DEFAULT_RUN)).unwrap();
        let mut config = serde_json::to_value(support::config()).unwrap();
        config["chainId"] = json!(11155111);
        config["intentAdapter"] = json!(Address::with_last_byte(0xad));
        config["rfq"] = json!({"adapter": Address::with_last_byte(0xa0)});
        config["actionGas"]["settle"] = json!(1_500_000);
        config["depositAdapter"] = json!(Address::with_last_byte(0xde));
        run.bind(&mut config).unwrap();
        // The run's deposit contracts: this one has none.
        assert!(config.get("depositAdapter").is_none());
        assert!(config.get("depositAddressFactory").is_none());
        let mut with_deposits = serde_json::to_value(support::config()).unwrap();
        let mut seal = run.deployment["sealPool"].clone();
        seal["depositAdapter"] = json!(Address::with_last_byte(0xda));
        seal["depositAddressFactory"] = json!(Address::with_last_byte(0xdf));
        bind_deposit_contracts(&mut with_deposits, &seal);
        assert_eq!(with_deposits["depositAdapter"], seal["depositAdapter"]);
        assert_eq!(
            with_deposits["depositAddressFactory"],
            seal["depositAddressFactory"]
        );
        assert_eq!(config["pool"], "0x0000000000000000000000000000000000000100");
        assert_eq!(config["deploymentBlock"], 7);
        assert!(config.get("intentAdapter").is_none() && config.get("rfq").is_none());
        assert!(config["actionGas"].get("settle").is_none());
        // A run with an RFQ adapter binds it, keeping the configuration's limits.
        let mut with_rfq = Run::read(&root.join(DEFAULT_RUN)).unwrap();
        with_rfq.deployment["sealPool"]["rfqAdapter"] = json!(Address::with_last_byte(0xa1));
        let mut bound = serde_json::to_value(support::config()).unwrap();
        bound["rfq"] = json!({"adapter": Address::with_last_byte(0xa0), "openTradesPerClient": 2});
        with_rfq.bind(&mut bound).unwrap();
        assert_eq!(
            bound["rfq"],
            json!({"adapter": Address::with_last_byte(0xa1), "openTradesPerClient": 2})
        );
        assert_eq!(config["actionGas"]["withdraw"], 9_000_000);
        assert_eq!(config["positions"].as_array().unwrap().len(), 3);
        // ETH's two positions share one asset, paid out as WETH.
        let assets = config["assets"].as_object().unwrap();
        assert_eq!(assets.len(), 2);
        let eth = &assets[&format!("{:#x}", Address::ZERO)];
        assert_eq!(
            eth["underlying"],
            "0x0000000000000000000000000000000000000eee"
        );
        assert_eq!(eth["nativeWrapped"], true);
        let config = Config::parse(config).unwrap();
        config.validate().unwrap();
        let config = selected_config(config, &run.deployment, &run.pins).unwrap();
        // Another run's positions are refused.
        let mut other = run.deployment.clone();
        other["sealPool"]["positions"].as_array_mut().unwrap().pop();
        assert!(selected_config(config, &other, &run.pins).is_err());
        // A deployment must explicitly identify its SealPool.
        let mut missing_pool = run.deployment.clone();
        missing_pool.as_object_mut().unwrap().remove("sealPool");
        missing_pool["unknownPool"] = json!({"positions": []});
        assert!(seal_pool(&missing_pool).is_err());
        fs::remove_dir_all(root).unwrap();
    }

    /// Startup refuses measurements above an `actionGas` budget, so a measurement must fit the
    /// budgets `init` writes and the adapters' defaults.
    #[test]
    fn the_checked_in_measurements_fit_the_initialized_gas_budgets() {
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../config/measured-gas.json");
        if !path.exists() {
            return;
        }
        let measured = config::MeasuredGas::parse(&fs::read(path).unwrap()).unwrap();
        let budgets = default_policy()["actionGas"]
            .as_object()
            .unwrap()
            .iter()
            .map(|(operation, gas)| (operation.clone(), gas.as_u64().unwrap()))
            .collect::<BTreeMap<_, _>>();
        // With the allowance quotes add: no default budget caps a quote below it.
        for (operation, gas) in &measured.actions {
            if let Some(budget) = budgets.get(operation) {
                let quoted = config::with_allowance(*gas);
                assert!(quoted <= *budget, "{operation}: {quoted} > {budget}");
            }
        }
        let mut config = support::config();
        config.action_gas = budgets;
        config.measured_gas = Some(measured);
        config.validate().unwrap();
        // The quote policy a relayer runs with until its operator sets one: 10%, no floor, three
        // minutes.
        let policy = config::policy::defaults();
        assert_eq!(
            (
                &policy["serviceMarkupBps"],
                &policy["minimumProfitWei"],
                &policy["quoteSeconds"]
            ),
            (&json!(1000), &json!("0"), &json!(180))
        );
    }

    #[test]
    fn dispenser_is_independent_of_subsidy_and_checks_the_selected_deployment() {
        let parse = |args: &[&str]| RunOptions::parse(args.iter().map(|s| s.to_string()), None);
        let default = parse(&[]).unwrap();
        assert!(default.dispenser == DispenserMode::Off && !default.subsidize);
        let mut config = support::config();
        config.chain_id = 11_155_111;
        config.deployment_block = Some(10);
        config.positions[0].symbol = "USDC".into();
        config.positions[0].decimals = 6;
        let auto = parse(&["--testnet-if-supported"]).unwrap();
        assert!(!auto.subsidize);
        assert!(auto.dispenser.enabled(&config).unwrap());
        assert!(!default.dispenser.enabled(&config).unwrap());
        assert!(parse(&["--testnet", "--testnet-if-supported"]).is_err());
        assert!(parse(&["--testnet-if-supported", "--testnet"]).is_err());
        let test = parse(&["--testnet"]).unwrap();
        assert!(test.dispenser.enabled(&config).unwrap() && !test.subsidize);
        for chain_id in [1, 8453, 31337] {
            config.chain_id = chain_id;
            assert!(!auto.dispenser.enabled(&config).unwrap());
            assert!(test.dispenser.enabled(&config).is_err());
        }
        config.chain_id = 11_155_111;
        config.deployment_block = None;
        assert!(!auto.dispenser.enabled(&config).unwrap());
        assert!(test.dispenser.enabled(&config).is_err());
        let subsidy = parse(&["--subsidize"]).unwrap();
        assert!(subsidy.subsidize && subsidy.dispenser == DispenserMode::Off);
        for flags in [["--testnet", "--subsidize"], ["--subsidize", "--testnet"]] {
            let both = parse(&flags).unwrap();
            assert!(both.subsidize && both.dispenser == DispenserMode::Required);
        }
        assert!(parse(&["--testnet", "--testnet"]).is_err());
        assert!(parse(&["--tesnet"]).is_err());
    }

    #[test]
    fn launcher_sponsorship_is_explicit_and_rejects_invalid_values() {
        assert!(!requested_subsidy(false, None).unwrap());
        assert!(!requested_subsidy(false, Some(OsStr::new("0"))).unwrap());
        assert!(requested_subsidy(false, Some(OsStr::new("1"))).unwrap());
        assert!(requested_subsidy(true, None).unwrap());
        assert!(requested_subsidy(true, Some(OsStr::new("0"))).unwrap());
        for invalid in ["", "true", "false", "2"] {
            assert!(requested_subsidy(false, Some(OsStr::new(invalid))).is_err());
        }
    }

    #[test]
    fn environment_failures_identify_recovery_without_exposing_contents() {
        let root = env::temp_dir().join(format!(
            "seal-startup-{}",
            hex::encode(crypto::random_key())
        ));
        private_dir(&root).unwrap();
        let path = root.join(".env");
        let missing = private_env(&path).unwrap_err();
        assert!(
            missing
                .downcast_ref::<StartupFailure>()
                .unwrap()
                .to_string()
                .contains("INTENT_ENV_FILE")
        );
        private_write(&path, b"SECRET=private-value\n").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
        let public = private_env(&path).unwrap_err();
        assert!(
            public
                .downcast_ref::<StartupFailure>()
                .unwrap()
                .to_string()
                .contains("chmod 600")
        );
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        fs::write(&path, b"SECRET=\"private-value\n").unwrap();
        let invalid = private_env(&path).unwrap_err();
        let message = invalid
            .downcast_ref::<StartupFailure>()
            .unwrap()
            .to_string();
        assert!(message.contains("syntax"));
        assert!(!message.contains("private-value"));
        let nested = anyhow::anyhow!("provider credentials must remain hidden")
            .context(StartupFailure("Cannot read the blockchain head."));
        assert_eq!(
            nested.downcast_ref::<StartupFailure>().unwrap().to_string(),
            "Cannot read the blockchain head."
        );
        fs::remove_dir_all(root).unwrap();
    }

    fn assignments(items: &[&str]) -> Vec<String> {
        items.iter().map(|item| item.to_string()).collect()
    }

    /// `set` writes overrides of pricing and limits only, each once, and `FIELD=default` clears one.
    #[test]
    fn deposit_screening_is_an_independent_operator_override() {
        for (text, expected) in [("false", false), ("true", true), ("default", false)] {
            let (saved, _) =
                apply_settings(&json!({}), &[format!("depositScreening={text}")]).unwrap();
            assert_eq!(
                config::policy::effective(&saved).unwrap()["depositScreening"],
                expected
            );
        }
        assert!(apply_settings(&json!({}), &["depositScreening=typo".into()]).is_err());
    }

    #[test]
    fn set_writes_overrides_and_default_clears_one() {
        let saved = support::config().saved_value().unwrap();
        let (edited, changes) = apply_settings(
            &saved,
            &assignments(&[
                "serviceMarkupBps=2500",
                r#"serviceMarkupBpsByOperation={"transfer":500}"#,
                "minimumProfitWei=7",
            ]),
        )
        .unwrap();
        let overrides = &edited[config::policy::OVERRIDES];
        assert_eq!(
            (
                &overrides["serviceMarkupBps"],
                &overrides["serviceMarkupBpsByOperation"],
                &overrides["minimumProfitWei"]
            ),
            (&json!(2500), &json!({"transfer": 500}), &json!("7"))
        );
        assert_eq!(
            changes[0],
            ("serviceMarkupBps".into(), None, Some(json!(2500)))
        );
        // Nothing outside the overrides changes.
        let mut rest = edited.clone();
        let mut original = saved.clone();
        rest.as_object_mut()
            .unwrap()
            .remove(config::policy::OVERRIDES);
        original
            .as_object_mut()
            .unwrap()
            .remove(config::policy::OVERRIDES);
        assert_eq!(rest, original);
        let (cleared, changes) =
            apply_settings(&edited, &assignments(&["serviceMarkupBps=default"])).unwrap();
        assert!(
            cleared[config::policy::OVERRIDES]
                .get("serviceMarkupBps")
                .is_none()
        );
        assert_eq!(
            changes,
            [("serviceMarkupBps".into(), Some(json!(2500)), None)]
        );
        let (_, none) =
            apply_settings(&cleared, &assignments(&["serviceMarkupBps=default"])).unwrap();
        assert!(none.is_empty());
        for refused in [
            vec![],
            vec!["serviceMarkupBps"],
            vec!["executor=0x0000000000000000000000000000000000000001"],
            vec!["pool=0x0000000000000000000000000000000000000001"],
            vec!["mode=profitable"],
            vec!["actionGas={}"],
            vec!["serviceMarkupBps=1000", "serviceMarkupBps=500"],
            vec!["serviceMarkupBps=-1"],
            vec!["serviceMarkupBps=010"],
            vec!["serviceMarkupBps=99999999999999999999999"],
            vec!["minimumProfitWei=1.5"],
            vec!["serviceMarkupBpsByOperation=500"],
        ] {
            assert!(
                apply_settings(&saved, &assignments(&refused)).is_err(),
                "{refused:?}"
            );
        }
    }

    /// Explicit policy choices round-trip and follow the operator when changing pools.
    #[test]
    fn saved_defaults_give_way_to_today_s_and_overrides_stay() {
        let checkout = seal_run_checkout();
        let root = checkout.as_path();
        let run = Run::read(&root.join(DEFAULT_RUN)).unwrap();
        let mut bound = serde_json::to_value(support::config()).unwrap();
        bound["chainId"] = json!(11155111);
        run.bind(&mut bound).unwrap();
        let current = config::policy::saved(bound).unwrap();
        let (_, selected) = select_saved(root, Config::resolve(current.clone()).unwrap()).unwrap();
        assert_eq!(
            (
                selected.service_markup_bps,
                selected.minimum_profit_wei.as_str(),
                selected.quote_seconds
            ),
            (1000, "0", 180)
        );
        let saved = selected.saved_value().unwrap();
        for field in ["serviceMarkupBps", "minimumProfitWei", "quoteSeconds"] {
            assert!(saved.get(field).is_none(), "{field}");
            assert!(
                saved[config::policy::OVERRIDES].get(field).is_none(),
                "{field}"
            );
        }
        // Loading what was saved gives the same configuration.
        let (_, again) = select_saved(root, Config::resolve(saved.clone()).unwrap()).unwrap();
        assert_eq!(
            serde_json::to_value(&again).unwrap(),
            serde_json::to_value(&selected).unwrap()
        );

        // The operator's own 5% stays, as an override, on this pool and moved to the run's.
        let mut chosen = current;
        chosen["overrides"]["serviceMarkupBps"] = json!(500);
        let (_, kept) = select_saved(root, Config::resolve(chosen.clone()).unwrap()).unwrap();
        assert_eq!(kept.service_markup_bps, 500);
        assert_eq!(
            kept.saved_value().unwrap()[config::policy::OVERRIDES]["serviceMarkupBps"],
            json!(500)
        );
        let mut elsewhere = chosen.clone();
        elsewhere["pool"] = json!(Address::with_last_byte(0x99));
        let (old, moved) = select_saved(root, Config::resolve(elsewhere).unwrap()).unwrap();
        assert_eq!(old.pool, Address::with_last_byte(0x99));
        assert_eq!(moved.service_markup_bps, 500);

        // `set` on the file: an override, then back to the default.
        let directory =
            env::temp_dir().join(format!("seal-set-{}", hex::encode(crypto::random_key())));
        private_dir(&directory).unwrap();
        let path = directory.join("config.json");
        private_write(&path, &serde_json::to_vec_pretty(&chosen).unwrap()).unwrap();
        let (after, changes) =
            set_policy_at(root, &path, &assignments(&["serviceMarkupBps=2500"])).unwrap();
        assert_eq!(after.service_markup_bps, 2500);
        assert_eq!(
            changes,
            [(
                "serviceMarkupBps".into(),
                Some(json!(500)),
                Some(json!(2500))
            )]
        );
        let written: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(
            written[config::policy::OVERRIDES]["serviceMarkupBps"],
            json!(2500)
        );
        assert!(written.get("quoteSeconds").is_none());
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        let (after, _) =
            set_policy_at(root, &path, &assignments(&["serviceMarkupBps=default"])).unwrap();
        assert_eq!(after.service_markup_bps, 1000);
        let bytes = fs::read(&path).unwrap();
        for invalid in [
            "serviceMarkupBps=10001",
            "quoteSeconds=59",
            r#"serviceMarkupBpsByOperation={"unknown":5}"#,
        ] {
            assert!(
                set_policy_at(root, &path, &assignments(&[invalid])).is_err(),
                "{invalid}"
            );
            assert_eq!(fs::read(&path).unwrap(), bytes, "{invalid}");
        }
        fs::remove_dir_all(&directory).unwrap();
    }

    /// `init` saves no pricing or limit, so a new relayer charges this release's 10%.
    #[tokio::test]
    #[ignore = "Starts a disposable loopback PostgreSQL; set SEAL_TEST_PG_BIN"]
    async fn a_database_that_refuses_this_services_tables_is_found_without_changing_it() {
        let database = crate::tests::postgres::Database::start();
        let pool = database.pool();
        let client = pool.get().await.unwrap();
        let schemas = ["seal_delivery"];
        assert!(may_alter(&client, &schemas).await.unwrap());
        client
            .batch_execute("CREATE ROLE plain; SET ROLE plain")
            .await
            .unwrap();
        assert!(!may_alter(&client, &schemas).await.unwrap());
        // CREATE on the database is not enough over tables another role owns.
        client
            .batch_execute("RESET ROLE; GRANT CREATE ON DATABASE postgres TO plain; SET ROLE plain")
            .await
            .unwrap();
        assert!(may_alter(&client, &schemas).await.unwrap());
        client.batch_execute("RESET ROLE").await.unwrap();
        client
            .batch_execute(crate::storage::delivery::SCHEMA)
            .await
            .unwrap();
        client.batch_execute("SET ROLE plain").await.unwrap();
        assert!(!may_alter(&client, &schemas).await.unwrap());
    }

    #[test]
    fn a_new_executor_saves_no_pricing_and_charges_ten_percent() {
        let fresh =
            config::policy::saved(config::policy::effective(&default_policy()).unwrap()).unwrap();
        for field in config::policy::FIELDS {
            assert!(fresh.get(field).is_none(), "{field}");
        }
        assert!(fresh.get(config::policy::OVERRIDES).is_none());
        assert_eq!(
            config::policy::effective(&fresh).unwrap()["serviceMarkupBps"],
            json!(1000)
        );
    }
}
