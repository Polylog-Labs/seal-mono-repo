//! Disposable loopback TLS database for Rust integration tests. Never reads operator credentials.

use super::super::{
    crypto,
    storage::{db, journal},
};
use std::{
    env, fs, net::TcpListener, os::unix::fs::PermissionsExt, path::PathBuf, process::Command,
};

pub struct Database {
    pub root: PathBuf,
    pub url: String,
    bin: PathBuf,
}
impl Database {
    pub fn start() -> Self {
        let bin = PathBuf::from(
            env::var("SEAL_TEST_PG_BIN").unwrap_or("/opt/homebrew/opt/postgresql@17/bin".into()),
        );
        assert!(
            bin.join("initdb").exists(),
            "Set SEAL_TEST_PG_BIN to PostgreSQL binaries for this isolated test"
        );
        let root = env::temp_dir().join(format!(
            "seal-rust-pg-{}",
            hex::encode(&crypto::random_key()[..6])
        ));
        journal::private_dir(&root).unwrap();
        let password = hex::encode(crypto::random_key());
        journal::private_write(&root.join("password"), password.as_bytes()).unwrap();
        let data = root.join("data");
        let result = Command::new(bin.join("initdb"))
            .args(["-D"])
            .arg(&data)
            .args([
                "-U",
                "seal_test_admin",
                "--auth-host=scram-sha-256",
                "--auth-local=trust",
                "--no-locale",
                "-E",
                "UTF8",
            ])
            .arg(format!("--pwfile={}", root.join("password").display()))
            .env("LC_ALL", "C")
            .output()
            .unwrap();
        assert!(result.status.success(), "Disposable initdb failed");
        // The outer DB harness can supply another self-signed CA through
        // SSL_CERT_FILE. Distinct issuer names prevent OpenSSL from selecting
        // that unrelated localhost certificate; SANs still bind the hostname.
        let subject = format!("/CN={}", root.file_name().unwrap().to_string_lossy());
        let result = Command::new("openssl")
            .args([
                "req",
                "-x509",
                "-newkey",
                "rsa:2048",
                "-nodes",
                "-days",
                "1",
                "-subj",
                &subject,
                "-addext",
                "subjectAltName=IP:127.0.0.1,DNS:localhost",
                "-keyout",
            ])
            .arg(root.join("server.key"))
            .arg("-out")
            .arg(root.join("server.crt"))
            .output()
            .unwrap();
        assert!(result.status.success());
        fs::set_permissions(root.join("server.key"), fs::Permissions::from_mode(0o600)).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        fs::write(data.join("postgresql.conf"),format!("listen_addresses='127.0.0.1'\nport={port}\nunix_socket_directories='{}'\nssl=on\nssl_cert_file='{}'\nssl_key_file='{}'\n",root.display(),root.join("server.crt").display(),root.join("server.key").display())).unwrap();
        let db = Self {
            root,
            bin,
            url: format!(
                "postgresql://seal_test_admin:{password}@127.0.0.1:{port}/postgres?sslmode=require&channel_binding=require"
            ),
        };
        let result = Command::new(db.bin.join("pg_ctl"))
            .arg("-D")
            .arg(&data)
            .arg("-l")
            .arg(db.root.join("postgres.log"))
            .args(["-w", "start"])
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "Disposable PostgreSQL start failed"
        );
        db
    }
    pub fn pool(&self) -> deadpool_postgres::Pool {
        db::pool_with_ca(&self.url, Some(&self.root.join("server.crt"))).unwrap()
    }
}
impl Drop for Database {
    fn drop(&mut self) {
        let result = Command::new(self.bin.join("pg_ctl"))
            .arg("-D")
            .arg(self.root.join("data"))
            .args(["-m", "fast", "-w", "stop"])
            .output();
        if result.is_ok_and(|r| r.status.success()) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }
}
