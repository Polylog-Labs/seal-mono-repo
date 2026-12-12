//! Deposit screening (`depositScreening`): public labels of addresses whose funds this relayer
//! does not move into the pool, and who funded a deposit address.
//!
//! The list is built from one reviewed revision of a public label set, pinned with each file's
//! SHA-256 in `config/deposit-screening.json`, and changed only by a pull request that updates
//! the pin. It never follows a branch: whoever controls the upstream repository cannot add or
//! remove an entry here. Only that pinned URL leaves the service.
//!
//! With screening on, nothing passes while the list is not loaded: a sponsored deposit is refused
//! (`screening_unavailable`) and a funded deposit address waits, saying why. It fails closed.
//!
//! What is screened is who the funds come from, never the deposit address itself, which is new
//! and on no list:
//! - a sponsored deposit: its owner, whose tokens the adapter pulls;
//! - a deposit address of a token: the `from` of every ERC-20 `Transfer` log into the address
//!   (`eth_getLogs` on the token, filtered by the indexed recipient);
//! - a deposit address of ETH: the `from` of every call that sent it value, internal calls
//!   included, from `trace_filter` by `toAddress` (served by Anvil, Reth, Erigon and the tracing
//!   tier of hosted providers). A node without it cannot screen ETH: such an address waits.
//!
//! Both scan from the block the address was first registered at (less `LOOKBACK_BLOCKS`) to the
//! head. Funds the scan cannot account for, such as a deposit older than that, also hold the
//! sweep (`funders_unknown`): an address whose funders are not known is never swept while
//! screening is on.

use crate::{config::Config, transport::rpc::Rpc};
use alloy::primitives::{Address, B256, U256, keccak256};
use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeSet, HashSet},
    sync::{Arc, RwLock},
    time::Duration,
};

const RETRY: Duration = Duration::from_secs(60);
const RAW: &str = "https://raw.githubusercontent.com";
const RULES: &str = include_str!("../../../config/deposit-screening.json");
/// Blocks before an address's registration that its funders are looked for in: about a day on
/// Ethereum, an hour on Base.
pub const LOOKBACK_BLOCKS: u64 = 7_200;

/// Why screening refuses.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Screen {
    /// The address is on the list.
    Listed,
    /// Screening is on and the list is not loaded: nothing passes.
    Unavailable,
}
impl Screen {
    pub fn code(self) -> &'static str {
        match self {
            Self::Listed => "deposit_screened",
            Self::Unavailable => "screening_unavailable",
        }
    }
}

#[derive(Clone, Default)]
pub struct Index(Arc<RwLock<Option<Snapshot>>>);
struct Snapshot {
    addresses: HashSet<Address>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Rules {
    source: Source,
    labels: Vec<String>,
    label_contains: String,
    label_suffix: String,
    account_name_contains: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Source {
    repository: String,
    revision: String,
    sha256: Pinned,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Pinned {
    accounts: String,
    tokens: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Label {
    address: String,
    label: String,
    name_tag: Option<String>,
}
impl Rules {
    fn pinned() -> Result<Self> {
        let rules: Self = serde_json::from_str(RULES)?;
        let hex = |text: &str, len: usize| {
            text.len() == len
                && text
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        };
        ensure!(
            hex(&rules.source.revision, 40)
                && hex(&rules.source.sha256.accounts, 64)
                && hex(&rules.source.sha256.tokens, 64)
                && rules
                    .source
                    .repository
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_./".contains(&b)),
            "Invalid deposit screening pin"
        );
        Ok(rules)
    }
    fn collect(
        &self,
        rows: Vec<Label>,
        accounts: bool,
        addresses: &mut HashSet<Address>,
    ) -> Result<()> {
        ensure!(!rows.is_empty(), "Missing label rows");
        for row in rows {
            let label = row.label.to_ascii_lowercase();
            if self.labels.contains(&label)
                || label.contains(&self.label_contains)
                || label.ends_with(&self.label_suffix)
                || (accounts
                    && row.name_tag.is_some_and(|name| {
                        name.to_ascii_lowercase()
                            .contains(&self.account_name_contains)
                    }))
            {
                let address = row.address.to_ascii_lowercase();
                ensure!(
                    address.starts_with("0x") && address.len() == 42,
                    "Invalid listed address"
                );
                addresses.insert(address.parse()?);
            }
        }
        Ok(())
    }
}
impl Index {
    /// Whether `address` may pass: not listed, and the list is loaded.
    pub fn check(&self, address: Address) -> Result<(), Screen> {
        let saved = self.0.read().unwrap_or_else(|lock| lock.into_inner());
        match saved.as_ref() {
            None => Err(Screen::Unavailable),
            Some(snapshot) if snapshot.addresses.contains(&address) => Err(Screen::Listed),
            Some(_) => Ok(()),
        }
    }
    /// Loads the pinned revision from `base`: each file must hash to its pin.
    async fn load(&self, base: &str) -> Result<()> {
        let rules = Rules::pinned()?;
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(60))
            .user_agent("seal-deposit-screening")
            .build()?;
        let mut addresses = HashSet::new();
        for (table, pin) in [
            ("accounts", &rules.source.sha256.accounts),
            ("tokens", &rules.source.sha256.tokens),
        ] {
            let url = format!(
                "{base}/{}/{}/data/json/{table}.json",
                rules.source.repository, rules.source.revision
            );
            let bytes = client
                .get(url)
                .send()
                .await?
                .error_for_status()?
                .bytes()
                .await?;
            ensure!(
                hex::encode(Sha256::digest(&bytes)) == *pin,
                "Deposit screening file does not match its pin"
            );
            rules.collect(
                serde_json::from_slice(&bytes)?,
                table == "accounts",
                &mut addresses,
            )?;
        }
        ensure!(!addresses.is_empty(), "Empty deposit screening list");
        super::direct::log(
            "deposit screening loaded",
            json!({"revision":rules.source.revision,"count":addresses.len()}),
        );
        *self.0.write().unwrap_or_else(|lock| lock.into_inner()) = Some(Snapshot { addresses });
        Ok(())
    }
    fn loaded(&self) -> bool {
        self.0
            .read()
            .unwrap_or_else(|lock| lock.into_inner())
            .is_some()
    }
    /// Loads the list, retrying every minute until it loads. The pinned files never change, so
    /// once is enough.
    async fn load_until_loaded(&self, base: &str) {
        while !self.loaded() {
            if let Err(error) = self.load(base).await {
                super::direct::log(
                    "deposit screening unavailable",
                    json!({"error": error.to_string()}),
                );
                tokio::time::sleep(RETRY).await;
            }
        }
    }
    #[cfg(test)]
    pub fn with(addresses: impl IntoIterator<Item = Address>) -> Self {
        Self(Arc::new(RwLock::new(Some(Snapshot {
            addresses: addresses.into_iter().collect(),
        }))))
    }
}
impl Config {
    /// Screens `address` when screening is on.
    pub fn screen_deposit(&self, address: Address) -> Result<(), Screen> {
        if self.deposit_screening {
            self.deposit_index.check(address)?;
        }
        Ok(())
    }
    /// Starts loading the list when screening is on. Until it loads, nothing passes.
    pub fn start_deposit_screening(&self) {
        if !self.deposit_screening {
            return;
        }
        let index = self.deposit_index.clone();
        tokio::spawn(async move { index.load_until_loaded(RAW).await });
    }
    /// One attempt to load the list, for one-shot commands.
    pub async fn load_deposit_screening(&self) {
        if self.deposit_screening && !self.deposit_index.loaded() {
            let _ = self.deposit_index.load(RAW).await;
        }
    }
}

/// Who funded an address, as far as the scanned blocks show.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Funders {
    pub senders: BTreeSet<Address>,
    /// Everything they sent, sweeps already taken included.
    pub received: U256,
}

/// `Transfer(address,address,uint256)`.
fn transfer_topic() -> B256 {
    keccak256("Transfer(address,address,uint256)")
}

/// The funders of `address` in `token` (zero: ETH) over blocks `from` to `to`.
pub async fn funders(
    rpc: &Rpc,
    token: Address,
    address: Address,
    from: u64,
    to: u64,
) -> Result<Funders> {
    let mut found = Funders::default();
    if from > to {
        return Ok(found);
    }
    if token.is_zero() {
        let traces = rpc
            .request(
                "trace_filter",
                json!([{"fromBlock": format!("{from:#x}"), "toBlock": format!("{to:#x}"), "toAddress": [address]}]),
            )
            .await?;
        for trace in traces.as_array().context("Invalid traces")? {
            let action = &trace["action"];
            if trace.get("error").is_some_and(|error| !error.is_null()) {
                continue;
            }
            let value = action["value"]
                .as_str()
                .map(|value| crate::transport::rpc::quantity(&json!(value)))
                .transpose()?
                .unwrap_or_default();
            let to: Option<Address> = action["to"].as_str().and_then(|to| to.parse().ok());
            if value.is_zero() || to != Some(address) {
                continue;
            }
            let sender: Address = action["from"].as_str().context("Invalid trace")?.parse()?;
            found.senders.insert(sender);
            found.received = found.received.saturating_add(value);
        }
    } else {
        let filter = json!({"address": token, "topics": [transfer_topic(), Value::Null, address.into_word()]});
        for log in rpc.logs(&filter, from, to).await? {
            if log["removed"] == true {
                continue;
            }
            let topics = log["topics"].as_array().context("Invalid log")?;
            ensure!(topics.len() == 3, "Invalid transfer log");
            let sender: B256 = topics[1].as_str().context("Invalid log")?.parse()?;
            let value = crate::transport::rpc::quantity(&log["data"])?;
            found.senders.insert(Address::from_word(sender));
            found.received = found.received.saturating_add(value);
        }
    }
    Ok(found)
}

/// Whether `funders` may have their `amount` swept: none listed, and together they sent at least
/// the amount. The reason it waits otherwise.
pub fn screen_funders(
    config: &Config,
    funders: &Funders,
    amount: U256,
) -> Result<(), &'static str> {
    for sender in &funders.senders {
        match config.screen_deposit(*sender) {
            Ok(()) => {}
            Err(Screen::Listed) => return Err("funder_listed"),
            Err(Screen::Unavailable) => return Err("screening_unavailable"),
        }
    }
    if funders.received < amount {
        return Err("funders_unknown");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{Router, body::Bytes as Body, http::StatusCode, routing::get};

    async fn serve(app: Router) -> (String, tokio::task::JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        (
            url,
            tokio::spawn(async move { axum::serve(listener, app).await.unwrap() }),
        )
    }

    #[test]
    fn the_list_is_pinned_to_a_revision_and_its_hashes() {
        let rules = Rules::pinned().unwrap();
        assert_eq!(rules.source.revision.len(), 40);
        assert_eq!(rules.source.repository, "dawsbot/eth-labels");
    }

    #[tokio::test]
    async fn an_unloaded_list_lets_nothing_through_and_a_file_off_its_pin_is_refused() {
        let index = Index::default();
        assert_eq!(
            index.check(Address::with_last_byte(2)),
            Err(Screen::Unavailable)
        );
        // The source serves other content than the pin: refused, and still nothing passes.
        let app = Router::new().fallback(get(|| async {
            (StatusCode::OK, Body::from_static(b"[{\"address\":\"0x0000000000000000000000000000000000000001\",\"label\":\"scam\"}]"))
        }));
        let (url, server) = serve(app).await;
        assert!(
            index
                .load(&url)
                .await
                .unwrap_err()
                .to_string()
                .contains("pin")
        );
        assert_eq!(
            index.check(Address::with_last_byte(2)),
            Err(Screen::Unavailable)
        );
        server.abort();
        let (url, server) =
            serve(Router::new().fallback(get(|| async { StatusCode::SERVICE_UNAVAILABLE }))).await;
        assert!(index.load(&url).await.is_err());
        assert_eq!(
            index.check(Address::with_last_byte(2)),
            Err(Screen::Unavailable)
        );
        server.abort();
        // Loaded: listed addresses are refused, others pass.
        let listed = Address::with_last_byte(1);
        let index = Index::with([listed]);
        assert_eq!(index.check(listed), Err(Screen::Listed));
        assert_eq!(index.check(Address::with_last_byte(2)), Ok(()));
    }

    #[test]
    fn funders_are_screened_and_must_account_for_the_amount() {
        let mut config = crate::tests::support::config();
        let listed = Address::with_last_byte(1);
        let clear = Address::with_last_byte(2);
        let funders = |sender: Address, received: u64| Funders {
            senders: BTreeSet::from([sender]),
            received: U256::from(received),
        };
        // Screening off: only the amount is checked.
        assert_eq!(
            screen_funders(&config, &funders(listed, 10), U256::from(10)),
            Ok(())
        );
        config.deposit_screening = true;
        // On, without a list: fail closed.
        assert_eq!(
            screen_funders(&config, &funders(clear, 10), U256::from(10)),
            Err("screening_unavailable")
        );
        config.deposit_index = Index::with([listed]);
        assert_eq!(
            screen_funders(&config, &funders(listed, 10), U256::from(10)),
            Err("funder_listed")
        );
        assert_eq!(
            screen_funders(&config, &funders(clear, 10), U256::from(10)),
            Ok(())
        );
        // Funds the scan cannot account for wait.
        assert_eq!(
            screen_funders(&config, &funders(clear, 9), U256::from(10)),
            Err("funders_unknown")
        );
        assert_eq!(
            screen_funders(&config, &Funders::default(), U256::from(1)),
            Err("funders_unknown")
        );
    }
}
