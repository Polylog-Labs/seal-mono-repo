//! A PostgreSQL cluster owned by this service, for a host that runs the hub and relayer by itself.
//!
//! The cluster lives in one private directory, listens only on loopback over TLS with a password,
//! and is started and stopped by the service. Nothing else on the host needs to be configured: the
//! PostgreSQL programs only have to be installed. An operator who prefers a managed database sets
//! `SEAL_DATABASE_URL` instead and none of this runs.

use std::{
    env, fs,
    net::{TcpListener, TcpStream},
    os::unix::{
        fs::{MetadataExt, PermissionsExt, chown},
        process::CommandExt,
    },
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

use anyhow::{Context, Result, ensure};
use openssl::{
    asn1::Asn1Time,
    bn::{BigNum, MsbOption},
    hash::MessageDigest,
    pkey::PKey,
    rsa::Rsa,
    x509::{
        X509, X509NameBuilder,
        extension::{BasicConstraints, SubjectAlternativeName},
    },
};

use crate::{
    crypto,
    storage::{db, journal},
};

/// Marks a cluster as owned in the private environment file. Its value is the cluster directory.
pub const OWNED_VARIABLE: &str = "SEAL_OWNED_POSTGRES";
/// The certificate the service trusts for its database connection.
pub const CA_VARIABLE: &str = "SEAL_DATABASE_CA";
const ADMIN: &str = "seal";
const CERTIFICATE_DAYS: u32 = 3650;
const RENEW_WITHIN_DAYS: u32 = 30;
const TOOLS: [&str; 3] = ["initdb", "pg_ctl", "postgres"];
/// Connections the cluster accepts: the running service's two pools, two more for a command run
/// beside it (such as `export-fees`), and a few to spare.
fn max_connections(pool_size: usize) -> usize {
    4 * pool_size + 4
}
/// PostgreSQL errors can contain a statement or its bind values. Keep the owned server's
/// operational messages, but no statements, durations, connection events or error payloads.
const PRIVATE_LOGS: &str = "-c log_statement=none -c log_duration=off -c log_min_duration_statement=-1 \
    -c log_min_duration_sample=-1 -c log_statement_sample_rate=0 -c log_transaction_sample_rate=0 \
    -c log_parameter_max_length=0 -c log_parameter_max_length_on_error=0 \
    -c log_min_error_statement=panic -c log_error_verbosity=terse -c log_min_messages=fatal \
    -c log_connections=off -c log_disconnections=off";

/// Whether an existing postmaster uses this release's limit and logging policy.
fn started_with(opts: &str, wanted: usize) -> bool {
    let args: Vec<_> = opts
        .split(|c: char| c.is_whitespace() || c == '"')
        .collect();
    args.contains(&format!("max_connections={wanted}").as_str())
        && PRIVATE_LOGS
            .split_whitespace()
            .filter(|&s| s != "-c")
            .all(|s| args.contains(&s))
}
/// Sized for the service's database, a few megabytes, so a 1 GB host has room for the rest.
/// PostgreSQL's own defaults suit a database server: 128 MB of shared buffers, parallel workers
/// and JIT compilation, which only cost memory here, and up to 1 GB of WAL on disk.
const SMALL_INSTANCE: &str = "-c shared_buffers=32MB -c work_mem=2MB -c maintenance_work_mem=16MB \
     -c max_parallel_workers_per_gather=0 -c jit=off -c max_wal_size=256MB";

pub struct Cluster {
    directory: PathBuf,
    bin: PathBuf,
    /// PostgreSQL refuses to run as root. A root service runs it as the `postgres` system user.
    runner: Option<(u32, u32)>,
}

/// The PostgreSQL major version a set of programs belongs to.
fn major(bin: &Path) -> Option<u32> {
    let mut command = Command::new(bin.join("postgres"));
    super::child::Helper::Postgres.prepare(&mut command);
    let output = command.arg("--version").output().ok()?;
    String::from_utf8_lossy(&output.stdout)
        .split_whitespace()
        .find_map(|word| word.split('.').next()?.parse().ok())
}

/// Installed PostgreSQL programs, newest first. Distributions keep them off `PATH`.
fn installations() -> Vec<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(bin) = env::var_os("SEAL_PG_BIN") {
        candidates.push(bin.into());
    }
    let mut command = Command::new("pg_config");
    super::child::Helper::Postgres.prepare(&mut command);
    if let Ok(output) = command.arg("--bindir").output()
        && output.status.success()
    {
        candidates.push(String::from_utf8_lossy(&output.stdout).trim().into());
    }
    for (parent, prefix, suffix) in [
        ("/usr/lib/postgresql", "", "bin"),
        ("/usr", "pgsql-", "bin"),
        ("/opt/homebrew/opt", "postgresql@", "bin"),
        ("/usr/local/opt", "postgresql@", "bin"),
    ] {
        let mut versions: Vec<(u32, PathBuf)> = fs::read_dir(parent)
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|entry| {
                let name = entry.file_name().into_string().ok()?;
                let version = name.strip_prefix(prefix)?.split('.').next()?.parse().ok()?;
                Some((version, entry.path().join(suffix)))
            })
            .collect();
        versions.sort();
        candidates.extend(versions.into_iter().rev().map(|(_, path)| path));
    }
    candidates.extend(env::split_paths(&env::var_os("PATH").unwrap_or_default()));
    candidates.retain(|bin| TOOLS.iter().all(|tool| bin.join(tool).is_file()));
    candidates
}

/// Whether this process is root. Read from the process's own entry, which needs no unsafe call.
pub fn running_as_root() -> bool {
    fs::metadata("/proc/self").is_ok_and(|process| process.uid() == 0)
}

/// Where a root service keeps its cluster. The `postgres` account cannot enter root's home, so
/// the directory must be outside it.
pub const ROOT_DIRECTORY: &str = "/var/lib/seal-intent-service/postgres";

/// The numeric identity of a local account, read from the account database.
fn account(name: &str) -> Option<(u32, u32)> {
    fs::read_to_string("/etc/passwd")
        .ok()?
        .lines()
        .find_map(|line| {
            let mut fields = line.split(':');
            (fields.next() == Some(name)).then_some(())?;
            Some((fields.nth(1)?.parse().ok()?, fields.next()?.parse().ok()?))
        })
}

impl Cluster {
    /// Prepares the directory and finds the programs. Starts nothing.
    ///
    /// The directory itself always belongs to the service. When the service is root, PostgreSQL
    /// runs as the `postgres` account and owns only `data/` inside it, plus the individual files it
    /// must read. That account can therefore never replace a file the service is about to write.
    pub fn at(directory: &Path) -> Result<Self> {
        let runner = if running_as_root() {
            Some(account("postgres").context(
                "PostgreSQL cannot run as root and this host has no postgres account. Install PostgreSQL from the distribution packages.",
            )?)
        } else {
            None
        };
        fs::create_dir_all(directory)?;
        let directory = directory.canonicalize()?;
        if runner.is_some() {
            // The runner must be able to reach `data/` whatever umask the service started with.
            for ancestor in [directory.parent(), Some(directory.as_path())]
                .into_iter()
                .flatten()
            {
                fs::set_permissions(ancestor, fs::Permissions::from_mode(0o755))?;
            }
        } else {
            fs::set_permissions(&directory, fs::Permissions::from_mode(0o700))?;
        }
        let data = directory.join("data");
        let owner = runner.map_or(fs::metadata(&directory)?.uid(), |(user, _)| user);
        if let Ok(existing) = fs::metadata(&data) {
            // A cluster created under another account cannot be adopted by changing ownership of
            // part of it. Refuse instead of leaving it unusable for both accounts.
            ensure!(
                existing.uid() == owner,
                "This PostgreSQL directory belongs to another account. Run the service as the account that created it."
            );
        }
        let installed = installations();
        let wanted = fs::read_to_string(data.join("PG_VERSION"))
            .ok()
            .and_then(|version| version.trim().split('.').next()?.parse::<u32>().ok());
        let bin = match wanted {
            // An existing cluster needs the programs of the version that created it.
            Some(version) => installed
                .into_iter()
                .find(|bin| major(bin) == Some(version))
                .context("The installed PostgreSQL is a different major version from this data directory. Install the matching version or set SEAL_PG_BIN.")?,
            None => installed.into_iter().next().context(
                "PostgreSQL is not installed. Install it or set SEAL_PG_BIN to its bin directory.",
            )?,
        };
        Ok(Self {
            directory,
            bin,
            runner,
        })
    }

    /// The cluster named by the private environment, if this deployment owns one.
    pub fn owned() -> Result<Option<Self>> {
        match env::var_os(OWNED_VARIABLE) {
            Some(directory) if !directory.is_empty() => Ok(Some(Self::at(Path::new(&directory))?)),
            _ => Ok(None),
        }
    }

    pub fn directory(&self) -> &Path {
        &self.directory
    }
    pub fn certificate(&self) -> PathBuf {
        self.directory.join("server.crt")
    }
    fn data(&self) -> PathBuf {
        self.directory.join("data")
    }
    /// True once every initialization step has finished, not merely once `initdb` has run.
    pub fn initialized(&self) -> bool {
        self.directory.join("ready").is_file()
    }

    /// Hands a path to the account that runs PostgreSQL. A no-op unless the service is root.
    fn give(&self, path: &Path) -> Result<()> {
        if let Some((user, group)) = self.runner {
            chown(path, Some(user), Some(group))?;
        }
        Ok(())
    }

    fn tool(&self, name: &str) -> Command {
        let mut command = Command::new(self.bin.join(name));
        super::child::Helper::Postgres.prepare(&mut command);
        command
            .env("LC_ALL", "C")
            .current_dir(&self.directory)
            .stdin(Stdio::null());
        if let Some((user, group)) = self.runner {
            command.uid(user).gid(group);
        }
        command
    }

    /// Writes a file only this service and the PostgreSQL account can read. The containing
    /// directory is writable by the service alone, so the path cannot be redirected meanwhile.
    fn private_file(&self, name: &str, bytes: &[u8]) -> Result<PathBuf> {
        let path = self.directory.join(name);
        let _ = fs::remove_file(&path);
        journal::private_write(&path, bytes)?;
        self.give(&path)?;
        Ok(path)
    }

    /// A self-signed certificate for loopback. The service trusts exactly this certificate.
    fn issue_certificate(&self) -> Result<()> {
        let key = PKey::from_rsa(Rsa::generate(2048)?)?;
        let mut name = X509NameBuilder::new()?;
        name.append_entry_by_text("CN", "seal-intent-service-postgres")?;
        let name = name.build();
        let mut serial = BigNum::new()?;
        serial.rand(127, MsbOption::MAYBE_ZERO, false)?;
        let serial = serial.to_asn1_integer()?;
        let (starts, ends) = (
            Asn1Time::days_from_now(0)?,
            Asn1Time::days_from_now(CERTIFICATE_DAYS)?,
        );
        let mut builder = X509::builder()?;
        builder.set_version(2)?;
        builder.set_serial_number(&serial)?;
        builder.set_subject_name(&name)?;
        builder.set_issuer_name(&name)?;
        builder.set_pubkey(&key)?;
        builder.set_not_before(&starts)?;
        builder.set_not_after(&ends)?;
        builder.append_extension(BasicConstraints::new().critical().ca().build()?)?;
        let names = SubjectAlternativeName::new()
            .ip("127.0.0.1")
            .dns("localhost")
            .build(&builder.x509v3_context(None, None))?;
        builder.append_extension(names)?;
        builder.sign(&key, MessageDigest::sha256())?;
        self.private_file("server.key", &key.private_key_to_pem_pkcs8()?)?;
        let certificate = self.private_file("server.crt", &builder.build().to_pem()?)?;
        // The certificate is public; the service must be able to read it as any user.
        fs::set_permissions(certificate, fs::Permissions::from_mode(0o644))?;
        Ok(())
    }

    fn certificate_needs_renewal(&self) -> bool {
        let Ok(pem) = fs::read(self.certificate()) else {
            return true;
        };
        let (Ok(certificate), Ok(threshold)) = (
            X509::from_pem(&pem),
            Asn1Time::days_from_now(RENEW_WITHIN_DAYS),
        ) else {
            return true;
        };
        certificate.not_after() < threshold
    }

    /// Settings that override whatever `initdb` wrote. Passed on the command line at every start,
    /// so the service never writes into the directory the PostgreSQL account owns.
    fn settings(&self) -> Result<String> {
        let quoted = |path: PathBuf| path.to_string_lossy().replace('\'', "''");
        Ok(format!(
            "-c listen_addresses=127.0.0.1 -c port={} -c unix_socket_directories='' -c ssl=on \
             -c ssl_cert_file='{}' -c ssl_key_file='{}' \
             -c password_encryption=scram-sha-256 -c max_connections={} {SMALL_INSTANCE} {PRIVATE_LOGS}",
            self.port()?,
            quoted(self.certificate()),
            quoted(self.directory.join("server.key")),
            max_connections(db::pool_size()?),
        ))
    }

    fn port(&self) -> Result<u16> {
        Ok(fs::read_to_string(self.directory.join("port"))
            .context("Owned PostgreSQL is not initialized")?
            .trim()
            .parse()?)
    }

    /// Creates the cluster once. Returns its connection URL, which never changes afterwards.
    ///
    /// Each step can be repeated, and `ready` is written last, so an interrupted first run is
    /// simply completed by the next one.
    pub fn initialize(&self) -> Result<String> {
        if !self.initialized() {
            let saved = |name: &str| self.directory.join(name).is_file();
            if !saved("password") {
                self.private_file("password", hex::encode(crypto::random_key()).as_bytes())?;
            }
            if !saved("port") {
                let listener = TcpListener::bind("127.0.0.1:0")?;
                let port = listener.local_addr()?.port();
                drop(listener);
                self.private_file("port", port.to_string().as_bytes())?;
            }
            if !self.data().join("PG_VERSION").is_file() {
                // A directory left by an interrupted `initdb` is not a cluster. Start it afresh.
                let _ = fs::remove_dir_all(self.data());
                fs::create_dir(self.data())?;
                fs::set_permissions(self.data(), fs::Permissions::from_mode(0o700))?;
                self.give(&self.data())?;
                let output = self
                    .tool("initdb")
                    .arg("-D")
                    .arg(self.data())
                    .args(["-U", ADMIN, "--auth-host=scram-sha-256"])
                    .args(["--auth-local=scram-sha-256", "--no-locale", "-E", "UTF8"])
                    .arg(format!(
                        "--pwfile={}",
                        self.directory.join("password").display()
                    ))
                    .output()
                    .context("Cannot run initdb")?;
                ensure!(
                    output.status.success(),
                    "PostgreSQL could not create its data directory"
                );
            }
            self.issue_certificate()?;
            self.private_file("ready", b"1")?;
        }
        self.url()
    }

    pub fn url(&self) -> Result<String> {
        let password = fs::read_to_string(self.directory.join("password"))
            .context("Owned PostgreSQL is not initialized")?;
        Ok(format!(
            "postgresql://{ADMIN}:{}@127.0.0.1:{}/postgres?sslmode=require&channel_binding=require",
            password.trim(),
            self.port()?
        ))
    }

    /// Whether the cluster is up and accepting connections. A stale process file after a reboot
    /// can make `pg_ctl status` claim a server that is not there, so the port is probed as well.
    pub fn running(&self) -> bool {
        let claimed = self
            .tool("pg_ctl")
            .arg("-D")
            .arg(self.data())
            .arg("status")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|status| status.success());
        claimed
            && self
                .port()
                .is_ok_and(|port| TcpStream::connect(("127.0.0.1", port)).is_ok())
    }

    /// Whether the running server was started with this release's connection limit, as its
    /// `postmaster.opts` records. Unknown counts as yes: nothing is restarted on a guess.
    fn started_as_configured(&self) -> Result<bool> {
        let wanted = max_connections(db::pool_size()?);
        Ok(fs::read_to_string(self.data().join("postmaster.opts"))
            .map_or(true, |opts| started_with(&opts, wanted)))
    }

    /// Starts the cluster unless it is already serving with this release's settings, for example
    /// after an unclean stop.
    pub fn start(&self) -> Result<()> {
        ensure!(self.initialized(), "Owned PostgreSQL is not initialized");
        if self.running() {
            if self.started_as_configured()? {
                return Ok(());
            }
            // Left running by a service that didn't stop cleanly, with an earlier release's
            // settings (such as fewer connections than this release's pools need): restart it.
            self.stop();
        }
        if self.certificate_needs_renewal() {
            self.issue_certificate()?;
        }
        let status = self
            .tool("pg_ctl")
            .arg("-D")
            .arg(self.data())
            .arg("-l")
            .arg(self.data().join("server.log"))
            .arg("-o")
            .arg(self.settings()?)
            .args(["-w", "-t", "60", "start"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .context("Cannot run pg_ctl")?;
        ensure!(
            status.success(),
            "Owned PostgreSQL did not start; inspect server.log in its data directory. Another process may be using its port."
        );
        Ok(())
    }

    /// Stops the cluster and waits for it. Safe to call when it is not running.
    pub fn stop(&self) {
        let _ = self
            .tool("pg_ctl")
            .arg("-D")
            .arg(self.data())
            .args(["-m", "fast", "-w", "-t", "60", "stop"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

/// A started cluster that is stopped again when the service leaves, whichever way it leaves.
pub struct Running(Cluster);

impl Running {
    pub fn start(cluster: Cluster) -> Result<Self> {
        cluster.start()?;
        Ok(Self(cluster))
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        self.0.stop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    #[ignore = "Creates a PostgreSQL cluster in a temporary directory; needs PostgreSQL installed"]
    async fn owned_postgres_initializes_once_restarts_and_serves_verified_tls() {
        let root = env::temp_dir().join(format!(
            "seal-owned-pg-{}",
            hex::encode(&crypto::random_key()[..6])
        ));
        let cluster = Cluster::at(&root).unwrap();
        assert!(!cluster.initialized() && !cluster.running());
        let url = cluster.initialize().unwrap();
        assert!(cluster.initialized());
        // Initializing again keeps the same credentials and port.
        assert_eq!(cluster.initialize().unwrap(), url);
        for name in ["password", "port", "server.key", "ready"] {
            let mode = fs::metadata(cluster.directory().join(name)).unwrap().mode();
            assert_eq!(mode & 0o077, 0, "{name} must be private");
        }

        cluster.start().unwrap();
        cluster.start().unwrap();
        assert!(cluster.running());
        let pool = db::pool_with_ca(&url, Some(&cluster.certificate())).unwrap();
        let client = pool.get().await.unwrap();
        let tls: bool = client
            .query_one(
                "SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()",
                &[],
            )
            .await
            .unwrap()
            .get(0);
        assert!(tls);
        let value: String = client
            .query_one("SHOW log_parameter_max_length_on_error", &[])
            .await
            .unwrap()
            .get(0);
        assert_eq!(value, "0");
        assert!(
            client
                .batch_execute("SELECT 'private-diagnostic-sentinel'::integer")
                .await
                .is_err()
        );
        assert!(
            !fs::read_to_string(cluster.data().join("server.log"))
                .unwrap()
                .contains("private-diagnostic-sentinel")
        );
        client
            .batch_execute(&format!(
                "{}{}",
                crate::storage::delivery::SCHEMA,
                crate::storage::book::SCHEMA
            ))
            .await
            .unwrap();
        client
            .batch_execute("CREATE TABLE survives(value integer); INSERT INTO survives VALUES(7)")
            .await
            .unwrap();
        drop(client);
        drop(pool);
        // Without the certificate the connection is refused: TLS is verified, not just used.
        assert!(db::pool_with_ca(&url, None).unwrap().get().await.is_err());

        cluster.stop();
        assert!(!cluster.running());
        cluster.stop();
        // A second handle on the same directory finds the same cluster and its data.
        let reopened = Cluster::at(&root).unwrap();
        assert_eq!(reopened.url().unwrap(), url);
        reopened.start().unwrap();
        let pool = db::pool_with_ca(&url, Some(&reopened.certificate())).unwrap();
        let value: i32 = pool
            .get()
            .await
            .unwrap()
            .query_one("SELECT value FROM survives", &[])
            .await
            .unwrap()
            .get(0);
        assert_eq!(value, 7);
        drop(pool);
        reopened.stop();
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn the_cluster_is_sized_for_the_service_on_a_small_host() {
        // The service's two pools, as many again for a command run beside it, and four spare.
        assert_eq!(db::DEFAULT_POOL_SIZE, 16);
        assert_eq!(max_connections(db::DEFAULT_POOL_SIZE), 68);
        assert_eq!(max_connections(db::MAX_POOL_SIZE), 132);
        // A server an earlier release started, with fewer connections, is restarted.
        let opts = |n: usize| {
            format!(
                "/usr/lib/postgresql/16/bin/postgres \"-D\" \"/var/lib/seal/pg\" \"-c\" \"listen_addresses=127.0.0.1\" \"-c\" \"max_connections={n}\"\n"
            )
        };
        assert!(!started_with(&opts(68), 68));
        let opts = |n| format!("{} {PRIVATE_LOGS}", opts(n));
        assert!(started_with(&opts(68), 68));
        assert!(!started_with(&opts(20), 68));
        assert!(!started_with(&opts(680), 68));
        for setting in [
            "shared_buffers=32MB",
            "work_mem=2MB",
            "maintenance_work_mem=16MB",
            "max_parallel_workers_per_gather=0",
            "jit=off",
        ] {
            assert!(SMALL_INSTANCE.contains(setting), "{setting}");
        }
    }

    #[test]
    fn account_lookup_reads_the_local_account_database() {
        assert_eq!(account("root"), Some((0, 0)));
        assert_eq!(account("seal-no-such-account"), None);
    }
}
