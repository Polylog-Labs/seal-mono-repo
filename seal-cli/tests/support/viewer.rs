//! Exercise the browser interface using the actual binary and a private
//! loopback link. Never print the token or put it on the command line.
use std::{
    fs,
    io::{BufRead, BufReader},
    path::Path,
    process::{Child, Command, Stdio},
    time::Duration,
};

use anyhow::{Context, Result, ensure};
use serde_json::Value;

pub struct Viewer {
    pub child: Child,
    pub http: reqwest::Client,
    pub origin: String,
    pub api: String,
    pub token: String,
}

impl Viewer {
    pub fn start(cmd: &mut Command, path: &Path, timeout: &str) -> Result<Self> {
        let mut child = cmd
            .args([
                "--json",
                "wallet",
                "open",
                "--no-open",
                "--timeout",
                timeout,
                "--url-file",
            ])
            .arg(path)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .spawn()?;
        let mut stdout = BufReader::new(child.stdout.take().unwrap());
        let mut line = String::new();
        stdout.read_line(&mut line)?;
        let reply: Value = serde_json::from_str(&line)?;
        let data = &reply["data"];
        ensure!(
            reply["ok"] == true,
            "viewer startup failed: {}",
            reply["error"]
        );
        assert_eq!(data["stage"], "serving");
        assert_eq!(data["readOnly"], true);
        assert_eq!(data["browserRequested"], false);
        assert_eq!(data["urlFile"], path.to_string_lossy().as_ref());
        let origin = data["origin"]
            .as_str()
            .context("missing origin")?
            .to_string();
        ensure!(origin.starts_with("http://127.0.0.1:"));
        let link = fs::read_to_string(path)?;
        let token = link
            .strip_prefix(&format!("{origin}/open/"))
            .context("expected a single-use link")?
            .to_owned();
        ensure!(token.len() == 64 && token.bytes().all(|c| c.is_ascii_hexdigit()));
        ensure!(!line.contains(&token));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(path)?.permissions().mode() & 0o077, 0);
        }
        let http = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(8))
            .build()?;
        Ok(Self {
            child,
            http,
            api: format!("{origin}/api/wallet"),
            origin,
            token,
        })
    }

    pub async fn snapshot(&self) -> Result<Value> {
        let response = self
            .http
            .get(&self.api)
            .bearer_auth(&self.token)
            .send()
            .await?;
        assert_eq!(response.status(), 200);
        assert_eq!(response.headers()["cache-control"], "no-store");
        assert!(
            !response
                .headers()
                .contains_key("access-control-allow-origin")
        );
        let body = response.text().await?;
        for private in [
            "secret",
            "words",
            "viewingKey",
            "nullifiers",
            "notes",
            "requestId",
            "nonce",
            "rpcUrl",
            "intentFile",
            "proof",
            "precommitment",
        ] {
            ensure!(
                !body.contains(&format!("\"{private}\":")),
                "unexpected field {private}"
            );
        }
        Ok(serde_json::from_str(&body)?)
    }
}

impl Drop for Viewer {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
