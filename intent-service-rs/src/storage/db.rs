use anyhow::{Context, Result, ensure};
use deadpool_postgres::{Manager, ManagerConfig, Pool, RecyclingMethod, Runtime};
use openssl::ssl::{SslConnector, SslMethod, SslVerifyMode};
use postgres_openssl::MakeTlsConnector;
use reqwest::Url;
use std::{env, path::Path, time::Duration};
use tokio_postgres::config::SslMode;

/// Check for an earlier installation without applying a migration.
pub(crate) async fn table_exists(
    client: &tokio_postgres::Client,
    schema: &str,
    table: &str,
) -> Result<bool> {
    Ok(client
        .query_one(
            "SELECT EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
             WHERE n.nspname=$1 AND c.relname=$2)",
            &[&schema, &table],
        )
        .await?
        .get(0))
}

pub async fn connect(variable: &str) -> Result<Pool> {
    let url = env::var(variable).context("Database configuration missing")?;
    let pool = lazy_pool(&url)?;
    drop(
        pool.get()
            .await
            .map_err(|_| anyhow::anyhow!("Cannot establish a verified database connection"))?,
    );
    Ok(pool)
}

/// Construct without a database round-trip: offline delivery must not stop execution.
///
/// `SEAL_DATABASE_CA` names an additional certificate to trust, which is how the service verifies
/// the loopback PostgreSQL it owns. Public certificate authorities remain trusted either way.
pub fn lazy_pool(url: &str) -> Result<Pool> {
    // The owned cluster's certificate is trusted for loopback only. It must never vouch for a
    // remote database that this process also connects to.
    let loopback = Url::parse(url)
        .ok()
        .and_then(|parsed| parsed.host_str().map(str::to_owned))
        .is_some_and(|host| host == "127.0.0.1" || host == "localhost" || host == "[::1]");
    let ca = env::var_os(crate::runtime::postgres::CA_VARIABLE)
        .filter(|path| loopback && !path.is_empty());
    pool_with_ca(url, ca.as_deref().map(Path::new))
}
pub(crate) fn connection_config(url: &str) -> Result<tokio_postgres::Config> {
    let mut parsed =
        Url::parse(url).map_err(|_| anyhow::anyhow!("Invalid database configuration"))?;
    ensure!(
        ["postgres", "postgresql"].contains(&parsed.scheme())
            && !parsed.username().is_empty()
            && parsed.password().is_some()
            && parsed.fragment().is_none(),
        "Invalid database configuration"
    );
    let query: Vec<_> = parsed
        .query_pairs()
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    ensure!(
        query
            .iter()
            .any(|(k, v)| k == "sslmode" && ["require", "verify-full"].contains(&v.as_str()))
            && query
                .iter()
                .all(|(k, v)| k == "sslmode" || k == "channel_binding" && v == "require"),
        "Verified TLS database URL required"
    );
    parsed.set_query(None);
    parsed.query_pairs_mut().append_pair("sslmode", "require");
    if query.iter().any(|(k, _)| k == "channel_binding") {
        parsed
            .query_pairs_mut()
            .append_pair("channel_binding", "require");
    }
    let url = parsed.as_str();
    let mut config: tokio_postgres::Config = url
        .parse()
        .map_err(|_| anyhow::anyhow!("Invalid database configuration"))?;
    ensure!(
        config.get_ssl_mode() == SslMode::Require,
        "TLS is required for the database"
    );
    // Transaction poolers reject startup options and cannot retain session SETs.
    // Deferred writes and schema migrations set their own transaction-local limits.
    if !pooled(parsed.as_str()) {
        config.options("-c statement_timeout=5000 -c lock_timeout=3000");
    }
    Ok(config)
}

/// Whether `url` names a transaction pooler.
pub(crate) fn pooled(url: &str) -> bool {
    Url::parse(url).is_ok_and(|url| url.host_str().is_some_and(|host| host.contains("-pooler.")))
}

/// Connections one pool holds at most unless `SEAL_DATABASE_POOL_SIZE` says otherwise. A running
/// service has two pools: the main database and the transfer store, which may be the same
/// database.
pub const DEFAULT_POOL_SIZE: usize = 16;
/// The most connections `SEAL_DATABASE_POOL_SIZE` may ask one pool for.
pub const MAX_POOL_SIZE: usize = 32;

/// Connections one pool holds at most: `SEAL_DATABASE_POOL_SIZE`, 1 to 32, else 16.
pub fn pool_size() -> Result<usize> {
    let Ok(size) = env::var("SEAL_DATABASE_POOL_SIZE") else {
        return Ok(DEFAULT_POOL_SIZE);
    };
    let size = size.trim().parse::<usize>().ok();
    size.filter(|size| (1..=MAX_POOL_SIZE).contains(size))
        .ok_or_else(|| anyhow::anyhow!("Invalid SEAL_DATABASE_POOL_SIZE: 1 to {MAX_POOL_SIZE}"))
}

pub(crate) fn pool_with_ca(url: &str, ca: Option<&Path>) -> Result<Pool> {
    let config = connection_config(url)?;
    let mut tls = SslConnector::builder(SslMethod::tls())?;
    tls.set_verify(SslVerifyMode::PEER);
    tls.set_default_verify_paths()?;
    if let Some(ca) = ca {
        tls.set_ca_file(ca)?;
    }
    let manager = Manager::from_config(
        config,
        MakeTlsConnector::new(tls.build()),
        ManagerConfig {
            recycling_method: RecyclingMethod::Fast,
        },
    );
    let pool = Pool::builder(manager)
        .max_size(pool_size()?)
        .wait_timeout(Some(Duration::from_secs(5)))
        .create_timeout(Some(Duration::from_secs(3)))
        .runtime(Runtime::Tokio1)
        .build()?;
    Ok(pool)
}

#[cfg(test)]
mod connection_tests {
    use super::*;
    use tokio_postgres::config::{ChannelBinding, SslMode};

    #[test]
    fn pooled_neon_accepts_tls_without_unsupported_startup_options() {
        let pooled = connection_config("postgresql://user:secret@ep-example-pooler.us-east-2.aws.neon.tech/db?sslmode=require&channel_binding=require").unwrap();
        assert!(pooled.get_options().is_none());
        assert_eq!(pooled.get_ssl_mode(), SslMode::Require);
        assert_eq!(pooled.get_channel_binding(), ChannelBinding::Require);
        let direct = connection_config(
            "postgresql://user:secret@ep-example.us-east-2.aws.neon.tech/db?sslmode=require",
        )
        .unwrap();
        assert_eq!(
            direct.get_options(),
            Some("-c statement_timeout=5000 -c lock_timeout=3000")
        );
    }

    #[test]
    fn pooling_does_not_weaken_url_validation() {
        for url in [
            "postgresql://user:secret@ep-example-pooler.neon.tech/db",
            "postgresql://user:secret@ep-example-pooler.neon.tech/db?sslmode=disable",
            "postgresql://user:secret@ep-example-pooler.neon.tech/db?sslmode=require&options=unsafe",
            "postgresql://user:secret@ep-example-pooler.neon.tech/db?sslmode=require&channel_binding=disable",
        ] {
            assert!(connection_config(url).is_err());
        }
    }
}
