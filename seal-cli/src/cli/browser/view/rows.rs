//! The displayed subset of wallet records. All dynamic text goes through
//! Maud's HTML escaping, including labels supplied by a deployment.
use super::{EMPTY, HISTORY, Screen, date, grouped, mode, text, ticker};
use maud::{Markup, html};
use serde_json::Value;

fn glyph(name: &str) -> Markup {
    let path = match name {
        "send" => "M5 19 19 5M6 5h13v13",
        "receive" => "M19 5 5 19M5 6v13h13",
        "orders" => "M3 8h17l-5-5m6 13H4l5 5",
        "balance" => "M3 7h18v13H3zM3 7V5l13-2v4M21 12h-6v4h6",
        _ => "M2 4v6h6M3 10a9 9 0 1 1 1 7M12 7v5l3 2",
    };
    html! {span.glyph.positive[name=="receive"]{svg viewBox="0 0 24 24" aria-hidden="true" {path d=(path){}}}}
}

fn badge(symbol: &str) -> Markup {
    let name = if symbol == "ETH" {
        "weth".into()
    } else {
        symbol.to_ascii_lowercase()
    };
    let path = format!("/tokens/{name}.png");
    if super::super::assets::get(&path).is_none() {
        return html! {span.coin{(symbol.chars().next().unwrap_or('?'))}};
    }
    html! {img.coin alt="" src=(path);}
}

fn empty(icon: &str, title: &str, description: &str) -> Markup {
    html! {div.empty-wallet{(glyph(icon)) strong{(title)} span{(description)}}}
}

fn lookup<'a>(positions: &'a [Value], id: &Value) -> &'a Value {
    positions
        .iter()
        .find(|row| row["position"]["id"] == *id)
        .map(|row| &row["position"])
        .unwrap_or(&Value::Null)
}

fn shares(s: Screen, n: &Value, p: &Value) -> String {
    if n.as_str().is_none_or(str::is_empty) {
        return String::new();
    }
    if p["mode"] == "idle" {
        format!("{} {}", s.amount(text(n), p), ticker(p))
    } else {
        format!("{} {} shares", s.shares(n), ticker(p))
    }
}

fn status(state: &str) -> (&'static str, &'static str) {
    match state {
        "open" => ("Open", "good"),
        "closed" => ("Closed", ""),
        "review" => ("In review", "attention"),
        "expired" => ("Expired", ""),
        "cancelling" => ("Cancelling", "attention"),
        "cancelled" => ("Cancelled", ""),
        "confirmed" => ("Confirmed", "good"),
        "filled" => ("Filled", "good"),
        "credited" => ("Credited", "good"),
        "claimable" => ("Ready to claim", "attention"),
        "awaiting_claim" => ("Awaiting claim", ""),
        "reclaimable" => ("Reclaimable", "attention"),
        _ => ("Unknown", ""),
    }
}

fn field(label: &str, value: impl std::fmt::Display) -> Markup {
    let val = value.to_string();
    html! {
        @if !val.is_empty()&&val!="—" {
            div{dt{(label)}dd.hash[val.len()>30]{(val)}}
        }
    }
}

struct Row<'a> {
    key: u32,
    icon: Markup,
    title: &'a str,
    subtitle: &'a str,
    amount: String,
    state: &'a str,
    tone: &'a str,
}

impl Row<'_> {
    fn render(self, s: Screen, details: impl FnOnce() -> Markup) -> Markup {
        let open = s.expanded == self.key;
        let anchor = format!("row-{}", self.key);
        html! {
            article.details.open[open] id=(&anchor) {
                a.summary href=(format!("{}#{anchor}",s.detail(self.key))) aria-expanded=(open.to_string()){
                    (self.icon)
                    span.data{ strong{(self.title)} small{(self.subtitle)}}
                    span.data.value{strong{(&self.amount)} small class=(self.tone){(self.state)}}
                }
                @if open {dl.item-details{(details())}}
            }
        }
    }
}

pub(super) fn positions(s: Screen, positions: &[Value]) -> Markup {
    let visible = |row: &Value| {
        s.has(EMPTY)
            || ["shares", "claimableShares", "pendingOutgoingShares"]
                .iter()
                .any(|key| row[key].as_str().is_some_and(|n| n != "0"))
    };
    html! {
        section.sheet.position-panel{
            div.line{
                h2{"Positions"}
                a.toggle #empty href=(format!("{}#positions",s.toggle(EMPTY))) aria-pressed=(s.has(EMPTY).to_string()){
                    span aria-hidden="true" { @if s.has(EMPTY) {"✓"} } "Show zero balances"
                }
            }
            div #positions{
                @if !positions.iter().any(visible){(empty("balance","No funded positions","Balances appear after a deposit reaches this account."))}
                @for (i,row) in positions.iter().enumerate().filter(|(_,r)|visible(r)) {
                    @let p=&row["position"];
                    @let held=row["heldShares"].as_str().is_some_and(|n|n!="0");
                    @let state=if held {format!("{} shares held",s.shares(&row["heldShares"]))}else if row["shares"]=="0"{"Empty".into()}else{"Available".into()};
                    @let amount=s.amount(text(&row["assets"]),p);
                    (Row{key:i as u32+1,icon:badge(ticker(p)),title:ticker(p),subtitle:mode(p),amount:amount.clone(),state:&state,tone:if held{"attention"}else{""}}.render(s,||html!{
                        (field("Redeemable",format!("{amount} {}",ticker(p))))
                        (field("Total shares",s.shares(&row["shares"])))
                        (field("Available shares",s.shares(&row["availableShares"])))
                        (field("Held shares",s.shares(&row["heldShares"])))
                        (field("In one spend",format!("{} shares",s.shares(&row["maxSingleSpendShares"]))))
                        @for (key,name) in [("inFlightShares","In flight"),("claimableShares","Claimable"),("pendingOutgoingShares","Pending sent")]{
                            @if row[key].as_str().is_some_and(|n|n!="0"){ (field(name,s.shares(&row[key]))) }
                        }
                        (field("Token",text(&p["token"])))
                        (field("Position ID",text(&p["id"])))
                    }))
                }
            }
        }
    }
}

pub(super) fn orders(s: Screen, positions: &[Value], orders: &[Value]) -> Markup {
    use super::super::active_order as active;
    let count = orders.iter().filter(|o| active(o)).count();
    let past = s.has(HISTORY);
    html! {
        section.sheet.order-panel aria-label="Trades"{
            div.line{
                h2{"Orders " span #order-count {(count)}}
                nav.switch aria-label="Orders"{
                    a.button #open href=(if past{s.toggle(HISTORY)}else{s.link()}) aria-pressed=((!past).to_string()){"Open"}
                    a.button #history href=(if !past{s.toggle(HISTORY)}else{s.link()}) aria-pressed=(past.to_string()){"History"}
                }
            }
            div #orders {
                @if past && count==orders.len(){(empty("orders","No past orders","Filled, cancelled and expired orders appear here."))}
                @if !past && count==0{(empty("orders","No open orders","Trades saved by the CLI will appear here automatically."))}
                @for (i,order) in orders.iter().enumerate().filter(|(_,o)|active(o)!=past) {
                    @let sell=lookup(positions,&order["sell"]);
                    @let buy=lookup(positions,&order["buy"]);
                    @let rfq=order["kind"]=="rfq";
                    @let has_pair=!sell.is_null() && !buy.is_null();
                    @let title=if has_pair{format!("{} → {}",ticker(sell),ticker(buy))}else{"Private quote".into()};
                    @let kind=if rfq{"Private quote · local leg"}else if order["startAmount"]==order["endAmount"]{"Limit order"}else{"Auction"};
                    @let (state,tone)=status(text(&order["status"]));
                    @let value=if has_pair{shares(s,&order["shares"],sell)}else{"RFQ".into()};
                    (Row{key:1_000_000+i as u32,icon:glyph("orders"),title:&title,subtitle:kind,amount:value,state,tone}.render(s,||html!{
                        @if has_pair {
                            (field("Selling",format!("{} · {}",shares(s,&order["shares"],sell),mode(sell))))
                            @if rfq{
                                (field("Expected",shares(s,&order["receiveShares"],buy)))
                            }@else {
                                (field("Initial ask",format!("{} {}",s.amount(text(&order["startAmount"]),buy),ticker(buy))))
                                (field("Minimum ask",format!("{} {}",s.amount(text(&order["endAmount"]),buy),ticker(buy))))
                                (field("Starts",date(order["startsAt"].as_u64())))
                            }
                        }
                        (field("Expires",date(order["expiresAt"].as_u64())))
                        (field(if rfq{"Trade hash"}else{"Order ID"},text(&order["id"])))
                    }))
                }
            }
        }
    }
}

pub(super) fn activity(s: Screen, positions: &[Value], rows: &[Value]) -> Markup {
    html! {
        section.sheet.activity-panel{
            div.line{h2{"Recent activity"} span.auto{@if s.live(){"Auto refresh"}@else{"Paused"}}}
            div #activity{
                @if rows.is_empty(){(empty("history","No activity yet","Deposits and transfers will appear here."))}
                @for (i,item) in rows.iter().enumerate(){
                    @let p=lookup(positions,&item["position"]);
                    @let (state,tone)=status(text(&item["status"]));
                    @let (title,icon)=match item["action"].as_str(){
                        Some("send") if matches!(item["status"].as_str(),Some("review"|"cancelled"))=>("Payment","send"),
                        Some("send")=>("Sent","send"),
                        Some("receive")=>("Received","receive"),
                        Some("deposit")=>("Deposit","receive"),
                        Some("spend")=>("Private spend","send"),
                        Some("combine")=>("Combined notes","balance"),
                        _=>("Activity","history"),
                    };
                    @let subtitle=if let Some(handle)=item["contact"].as_str(){format!("@{handle}")}
                        else if p.is_null(){String::new()}else{format!("{} · {}",ticker(p),mode(p))};
                    @let amount=if let Some(n)=item["amount"].as_str(){format!("{} {}",s.hide(n.into()),text(&item["symbol"]))}else{shares(s,&item["shares"],p)};
                    (Row{key:2_000_000+i as u32,icon:glyph(icon),title,subtitle:&subtitle,amount,state,tone}.render(s,||html!{
                        (field("Status",state))
                        @if let Some(n)=item["debit"].as_str(){(field("Total debit",format!("{} {}",s.hide(n.into()),text(&item["symbol"]))))}
                        (field("Confirmed",date(item["time"].as_u64())))
                        @if let Some(n)=item["block"].as_u64(){(field("Block",grouped(&n.to_string())))}
                        (field(if item["block"].is_number(){"Transaction"}else{"Reference"},text(&item["id"])))
                    }))
                }
            }
        }
    }
}
