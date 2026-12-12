//! Command-line arguments: `--flag value` pairs and positional values, shared by every command.

use std::error::Error;
use std::str::FromStr;

use anyhow::{Context, Result, anyhow, bail};
use seal_client::codec::opt_addr;
use seal_client::notes::Position;
use seal_core::config::{Profile, profile};

/// The arguments after the command name.
pub struct Args(Vec<String>);

impl Args {
    pub fn new(args: Vec<String>) -> Self {
        Self(args)
    }

    /// Whether a flag was supplied, including when its value is missing.
    pub fn has(&self, flag: &str) -> bool {
        self.0.iter().any(|a| a == flag)
    }

    /// The value after the first `flag`.
    pub fn get(&self, flag: &str) -> Option<&str> {
        self.0
            .iter()
            .position(|a| a == flag)
            .and_then(|i| self.0.get(i + 1))
            .map(String::as_str)
    }

    /// The values after every `flag` (a repeated flag).
    pub fn all(&self, flag: &str) -> Vec<&str> {
        self.0
            .iter()
            .enumerate()
            .filter(|(_, a)| *a == flag)
            .filter_map(|(i, _)| self.0.get(i + 1))
            .map(String::as_str)
            .collect()
    }

    /// The value of a required `flag`.
    pub fn req(&self, flag: &str) -> Result<&str> {
        self.get(flag).ok_or_else(|| anyhow!("missing {flag}"))
    }

    /// `flag` parsed as a number, or `default` when absent (`None`: required).
    pub fn num<T: FromStr>(&self, flag: &str, default: Option<&str>) -> Result<T>
    where
        T::Err: Error + Send + Sync + 'static,
    {
        let s = match (self.get(flag), default) {
            (Some(s), _) | (None, Some(s)) => s,
            (None, None) => bail!("missing {flag}"),
        };
        s.parse::<T>().with_context(|| format!("{flag} {s}"))
    }

    /// The proof profile (`--profile`, default P100T; docs/SPEC.md §0.6).
    pub fn profile(&self) -> Result<Profile> {
        let name = self.get("--profile").unwrap_or("P100T");
        profile(name).ok_or_else(|| anyhow!("unknown profile {name}"))
    }

    /// The position from `--position HEX` or `--token A [--mode 0|1]` (SPEC §4.1).
    pub fn position(&self) -> Result<Position> {
        if let Some(p) = self.get("--position") {
            return Position::parse(p);
        }
        let mode: u8 = self.num("--mode", Some("0"))?;
        if mode > 1 {
            bail!("--mode is 0 (idle) or 1 (Aave)");
        }
        Ok(Position {
            token: opt_addr(self.get("--token"))?,
            mode,
        })
    }

    /// The values that are not flags; every flag takes one value.
    pub fn positional(&self) -> Vec<&str> {
        let mut out = Vec::new();
        let mut i = 0;
        while i < self.0.len() {
            if self.0[i].starts_with("--") {
                i += 2;
            } else {
                out.push(self.0[i].as_str());
                i += 1;
            }
        }
        out
    }
}
