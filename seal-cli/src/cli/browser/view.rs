//! Render the entire wallet in Rust. Navigation carries only display
//! preferences. No browser scripts, executable actions or account inputs.
use alloy::primitives::U256;
use chrono::{DateTime, Utc};
use maud::{DOCTYPE, Markup, html};
use serde_json::Value;

use super::super::relay;

mod rows;

const MASK: u8 = 1;
const DARK: u8 = 2;
const HISTORY: u8 = 4;
const EMPTY: u8 = 8;
const PAUSED: u8 = 16;
const PICKER: u8 = 32;

#[derive(Copy, Clone, Default)]
pub(super) struct Screen {
    flags: u8,
    asset: u16,
    expanded: u32,
}

impl Screen {
    pub fn parse(path: &str) -> Option<Self> {
        let mut parts = path.split('-');
        let flags = parts.next()?.parse::<u8>().ok()?;
        let asset = parts.next()?.parse().ok()?;
        let expanded = parts.next()?.parse().ok()?;
        (flags < 64 && parts.next().is_none()).then_some(Self {
            flags,
            asset,
            expanded,
        })
    }
    fn link(self) -> String {
        format!("{}-{}-{}", self.flags, self.asset, self.expanded)
    }
    fn has(self, flag: u8) -> bool {
        self.flags & flag != 0
    }
    fn toggle(self, flag: u8) -> String {
        Self {
            flags: self.flags ^ flag,
            expanded: 0,
            ..self
        }
        .link()
    }
    fn detail(self, index: u32) -> String {
        Self {
            expanded: if self.expanded == index { 0 } else { index },
            flags: self.flags & !PICKER,
            ..self
        }
        .link()
    }
    fn live(self) -> bool {
        !self.has(PAUSED | PICKER) && self.expanded == 0
    }
    fn resume(self) -> String {
        Self {
            flags: self.flags & !(PICKER | PAUSED),
            expanded: 0,
            ..self
        }
        .link()
    }
    fn hide(self, value: String) -> String {
        if self.has(MASK) {
            "••••".into()
        } else {
            value
        }
    }
    fn shares(self, amount: &Value) -> String {
        self.hide(grouped(text(amount)))
    }
    fn amount(self, raw: &str, position: &Value) -> String {
        self.hide(quantity(raw, position["decimals"].as_u64()))
    }
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or("—")
}
fn items(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}
fn ticker(p: &Value) -> &str {
    p["symbol"]
        .as_str()
        .or_else(|| p["token"].as_str())
        .unwrap_or("Asset")
}
fn mode(p: &Value) -> &str {
    if p["mode"] == "aave" { "Aave" } else { "Idle" }
}
fn grouped(input: &str) -> String {
    if !input.bytes().all(|b| b.is_ascii_digit()) {
        return input.into();
    }
    let mut out = String::new();
    for (i, c) in input.chars().enumerate() {
        if i > 0 && (input.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(c);
    }
    out
}

// Preserve every digit, even for balances larger than a JavaScript integer.
fn quantity(raw: &str, decimals: Option<u64>) -> String {
    if raw.is_empty() || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return "—".into();
    }
    let Some(d @ 0..=77) = decimals else {
        return format!("{} base units", grouped(raw));
    };
    if d == 0 {
        return grouped(raw);
    }
    let padded = format!("{raw:0>width$}", width = d as usize + 1);
    let (whole, fraction) = padded.split_at(padded.len() - d as usize);
    format!("{}.{:0<2}", grouped(whole), fraction.trim_end_matches('0'))
}

fn date(seconds: Option<u64>) -> String {
    seconds
        .and_then(|n| i64::try_from(n).ok())
        .and_then(|n| DateTime::<Utc>::from_timestamp(n, 0))
        .map(|dt| dt.format("%d %b %Y · %H:%M UTC").to_string())
        .unwrap_or_else(|| "—".into())
}

fn environment(data: &Value) -> String {
    if data["mode"] == "sandbox" {
        return format!("Sandbox · {}", text(&data["profile"]));
    }
    let id = data["chainId"].as_u64().unwrap_or_default();
    let name = match id {
        1 => "Ethereum",
        8453 => "Base",
        11155111 => "Sepolia",
        31337 | 31339 => "Local fork",
        _ => "Network",
    };
    format!("{name} · {id}")
}

fn page(title: &str, dark: bool, refresh: bool, body: Markup) -> String {
    html! {
        (DOCTYPE)
        html lang="en" data-theme=(if dark{"blue"}else{"light"}) {
            head {
                meta charset="utf-8";
                meta name="viewport" content="width=device-width, initial-scale=1";
                meta name="referrer" content="no-referrer";
                @if refresh { meta http-equiv="refresh" content="4"; }
                title { (title) " · SEAL" }
                link rel="icon" href="/seal.webp";
                link rel="stylesheet" href="/seal.css";
                link rel="stylesheet" href="/wallet.css";
            }
            body.local { (body) }
        }
    }
    .into_string()
}

fn logo() -> Markup {
    html! {div.wordmark{ img src="/seal.webp" width="44" height="44" alt=""; "SEAL" }}
}

pub(super) fn notice(title: &str, message: &str, refresh: bool) -> String {
    page(
        title,
        false,
        refresh,
        html! {
            header.bar {div.wrap{ (logo()) }}
            main.wrap { div #notice role="status" {strong{(title)} p{(message)} } }
        },
    )
}

fn header(s: Screen, data: &Value) -> Markup {
    let mask = if s.has(MASK) {
        "Show amounts"
    } else {
        "Hide amounts"
    };
    html! {
        header.bar {
            div.wrap {
                (logo())
                div.environment #environment {(environment(data))}
                nav.actions aria-label="View settings" {
                    a.button #privacy href=(s.toggle(MASK)) title=(mask) aria-label=(mask) aria-pressed=(s.has(MASK).to_string()) {
                        svg viewBox="0 0 24 24" aria-hidden="true" {
                            path d="M2 12Q12 -4 22 12Q12 28 2 12Z" {}
                            circle cx="12" cy="12" r="3" {}
                            path.mask d="M3 3L21 21" {}
                        }
                    }
                    a.button #appearance href=(s.toggle(DARK)) title="Switch theme" aria-label="Switch theme" {
                        svg viewBox="0 0 24 24" aria-hidden="true" {
                            path d="M20.5 14.5A9 9 0 0 1 9.5 3.5A9 9 0 1 0 20.5 14.5Z" {}
                        }
                    }
                    a.button #close href="close" aria-label="Close view" {
                        svg viewBox="0 0 24 24" aria-hidden="true" {
                            rect x="4.5" y="10" width="15" height="11" rx="3" {}
                            path d="M8 10V7a4 4 0 0 1 8 0v3M12 14v3" {}
                        }
                        "Close view"
                    }
                }
            }
        }
    }
}

fn heading(s: Screen, data: &Value) -> Markup {
    let now = DateTime::from_timestamp(relay::now() as i64, 0).unwrap_or_default();
    html! {
        div.line.page-heading {
            div.heading { h1 {"Wallet overview"} span.readonly {"View only"} }
            div.sync {
                span #sync role="status" data-stale[!s.live()] {
                    @if let Some(n)=data["block"].as_str() {"Block " (grouped(n)) " · "}
                    @if s.live() {"Updated "} @else {"Paused at "}
                    (now.format("%H:%M:%S UTC").to_string())
                }
                @if s.live(){
                    a.button #pause href=(s.toggle(PAUSED)) aria-label="Pause automatic updates" { "Pause" }
                } @else {
                    a.button #resume href=(s.resume()) aria-label="Resume automatic updates" { "Resume" }
                }
                a.button #refresh href=(s.link()) title="Refresh wallet" aria-label="Refresh wallet" {
                    svg viewBox="0 0 24 24" aria-hidden="true" {
                        path d="M3.5 10a9 9 0 0 1 16-4l1 2M21 3v5h-5M20.5 14a9 9 0 0 1-16 4l-1-2M3 21v-5h5" {}
                    }
                }
            }
        }
    }
}

struct Token<'a> {
    position: &'a Value,
    idle: U256,
    aave: U256,
}

fn token_id(p: &Value) -> &Value {
    if p["token"].is_string() {
        &p["token"]
    } else {
        &p["symbol"]
    }
}

fn balances(s: Screen, data: &Value) -> Markup {
    let mut tokens: Vec<Token> = Vec::new();
    for row in items(&data["balances"]) {
        let p = &row["position"];
        let n = text(&row["assets"]).parse::<U256>().unwrap_or_default();
        let idx = match tokens
            .iter()
            .position(|t| token_id(t.position) == token_id(p))
        {
            Some(i) => i,
            None => {
                tokens.push(Token {
                    position: p,
                    idle: U256::ZERO,
                    aave: U256::ZERO,
                });
                tokens.len() - 1
            }
        };
        if p["mode"] == "aave" {
            tokens[idx].aave = n
        } else {
            tokens[idx].idle = n
        }
    }
    let selected = usize::from(s.asset)
        .checked_sub(1)
        .and_then(|i| tokens.get(i))
        .or_else(|| {
            tokens
                .iter()
                .find(|t| !t.idle.is_zero() || !t.aave.is_zero())
        })
        .or_else(|| tokens.first());
    html! {
        section.balance-card aria-label="Asset balance"{
            div.balance-label{
                span #balance-title {"Private balance"}
                @if let Some(asset)=selected {
                    a #asset href=(s.toggle(PICKER)) aria-expanded=(s.has(PICKER).to_string()) title="Choose an asset"{
                        (ticker(asset.position)) @if s.has(PICKER) {" ×"} @else {" ▾"}
                    }
                }
            }
            @if s.has(PICKER){
                nav.asset-list aria-label="Select an asset"{
                    @for (i,token) in tokens.iter().enumerate(){
                        @let p=token.position;
                        @let opt=Screen{flags:s.flags&!PICKER,asset:(i+1)as u16,..s};
                        a href=(opt.link()){
                            (ticker(p))
                            @if tokens.iter().filter(|t|ticker(t.position)==ticker(p)).count()>1 {
                                @let token=text(token_id(p));
                                " · " (token.get(token.len().saturating_sub(6)..).unwrap_or(token))
                            }
                        }
                    }
                }
            } @else if let Some(asset)=selected {
                @let p=asset.position;
                @let total=s.amount(&asset.idle.saturating_add(asset.aave).to_string(),p);
                div.live-balance #total {
                    @if let Some((whole,decimal))=total.split_once('.') {(whole) small {"." (decimal)}}
                    @else {(total)}
                }
                span #balance-note {
                    @if data["mode"]=="sandbox"{"Simulated funds"}
                    @else {"Redeemable before fees, including held shares"}
                }
                img.savings src="/savings.webp" alt="";
                div.balance-card-spacer {}
                div.balance-card-bottom {
                    div{span{"Idle"} strong #idle{(s.amount(&asset.idle.to_string(),p))}}
                    div{span{"In Aave"} strong #earning{(s.amount(&asset.aave.to_string(),p))}}
                }
            } @else {div.live-balance #total{"—"}}
        }
    }
}

pub(super) fn render(s: Screen, data: &Value) -> String {
    let positions = items(&data["balances"]);
    let orders = items(&data["orders"]);
    page(
        "Local wallet",
        s.has(DARK),
        s.live(),
        html! {
            (header(s,data))
            main.wrap {
                div #wallet {
                    (heading(s,data))
                    div.layout {
                        (balances(s,data))
                        (rows::orders(s,positions,orders))
                        (rows::positions(s,positions))
                        (rows::activity(s,positions,items(&data["activity"])))
                    }
                    @if let Some(pool)=data["pool"].as_str(){div #pool{"Pool " (pool)}}
                }
            }
            footer.wrap.foot {span{"SEAL CLI · Local wallet"} a href="/licenses" target="_blank" rel="noreferrer"{"Licenses"}}
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn exact_amounts_and_no_browser_code() {
        assert_eq!(
            quantity("900719925474099301", Some(2)),
            "9,007,199,254,740,993.01"
        );
        assert_eq!(quantity("1", Some(18)), "0.000000000000000001");
        assert_eq!(quantity("110000", Some(5)), "1.10");
        let data = json!({"mode":"sandbox","profile":"<b>not markup</b>",
            "balances":[{"position":{"mode":"idle","symbol":"USDC","decimals":6},"assets":"1230456000","shares":"1230456000"}]});
        let live = render(Screen::default(), &data);
        assert!(live.contains("1,230.456"));
        assert!(live.contains("&lt;b&gt;not markup&lt;/b&gt;"));
        assert!(!live.contains("<script"));
        assert!(live.contains("http-equiv=\"refresh\""));
        let masked = render(
            Screen {
                flags: MASK | PAUSED,
                ..Screen::default()
            },
            &data,
        );
        assert!(!masked.contains("1,230"));
        assert!(!masked.contains("http-equiv=\"refresh\""));
    }
}
