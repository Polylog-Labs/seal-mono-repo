//! On every start, the relayer reads its own public origin (`SEAL_RELAYER_ORIGIN`) through the
//! HTTPS proxy in front of it, once per route the app and other relayers call, and logs whether
//! each reaches this service. A proxy that misses a route answers with its own 404, which the app
//! can only report as a relayer fault, so the operator learns it here, with the fix.

use std::time::Duration;

use alloy::primitives::Address;
use serde_json::{Value, json};

use super::direct;

/// One read per route the app and peers use, each answered with JSON and changing nothing.
pub const ROUTES: [&str; 4] = [
    "/healthz",
    "/relay/info",
    "/archive/health",
    "/archive/backup/info",
];

const DISPENSER: &str = "/relay/testnet/status";

const FIX: &str = "Forward /healthz, /relay/, /memos/, /history/ and /archive/ from your HTTPS \
proxy to this service (127.0.0.1:8789 by default), with client_max_body_size 288k on /relay/, 4k \
on /memos/, 1k on /history/ and 2m on /archive/; see docs/operations/SIMPLE_RELAYER.md. Reload the \
proxy; no relayer restart is needed.";

/// What is wrong with one route's answer through the proxy, if anything.
pub fn problem(
    route: &str,
    status: u16,
    body: Option<&Value>,
    executor: Address,
) -> Option<String> {
    if !(200..300).contains(&status) {
        return Some(format!("{route} answered HTTP {status} through the proxy"));
    }
    let Some(body) = body else {
        return Some(format!(
            "{route} answered something other than this service's JSON"
        ));
    };
    if route == "/relay/info" {
        let Some(named) = body["relayer"]
            .as_str()
            .and_then(|text| text.parse::<Address>().ok())
        else {
            return Some("/relay/info is missing a valid relayer address".into());
        };
        if named != executor {
            return Some(
                "the public origin reaches another relayer: /relay/info names a different executor"
                    .into(),
            );
        }
    }
    None
}

/// Reads every route through `origin` and logs the outcome. A relayer without an HTTPS origin
/// (reached over Tor or through a hub, say) has no proxy to check.
pub async fn check(origin: &str, executor: Address, dispenser_pool: Option<Address>) {
    let origin = origin.trim_end_matches('/');
    if !origin.starts_with("https://") {
        direct::log(
            "public proxy check skipped",
            json!({"reason":"SEAL_RELAYER_ORIGIN is not an https:// origin"}),
        );
        return;
    }
    let Ok(client) = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(10))
        .build()
    else {
        return;
    };
    let mut problems = Vec::new();
    let mut routes = ROUTES.to_vec();
    if dispenser_pool.is_some() {
        routes.push(DISPENSER);
    }
    for &route in &routes {
        let answer = match client.get(format!("{origin}{route}")).send().await {
            Ok(response) => {
                let status = response.status().as_u16();
                let body = response.json::<Value>().await.ok();
                problem(route, status, body.as_ref(), executor).or_else(|| {
                    if route == DISPENSER {
                        dispenser_problem(body.as_ref()?, dispenser_pool?)
                    } else {
                        None
                    }
                })
            }
            Err(_) => Some(format!("{route} could not be reached through the proxy")),
        };
        problems.extend(answer);
    }
    if problems.is_empty() {
        direct::log(
            "public routes reach this relayer",
            json!({"origin":origin,"routes":routes}),
        );
    } else {
        direct::log(
            "public proxy check failed",
            json!({"origin":origin,"problems":problems,"fix":FIX}),
        );
    }
}

fn dispenser_problem(body: &Value, pool: Address) -> Option<String> {
    let named = body["pool"]
        .as_str()
        .and_then(|s| s.parse::<Address>().ok());
    if body["chainId"] != 11_155_111 || named != Some(pool) || body["remaining"].as_u64().is_none()
    {
        return Some(format!(
            "{DISPENSER} did not return inventory for this Sepolia pool"
        ));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    const EXECUTOR: Address = Address::repeat_byte(0x4e);

    #[test]
    fn a_route_must_answer_with_this_relayers_json() {
        let info = json!({"relayer": format!("{EXECUTOR:#x}")});
        assert_eq!(problem("/relay/info", 200, Some(&info), EXECUTOR), None);
        assert_eq!(
            problem(
                "/archive/backup/info",
                200,
                Some(&json!({"bucket":1})),
                EXECUTOR
            ),
            None
        );
        // The proxy's own 404 page: neither a success nor JSON.
        assert!(
            problem("/archive/backup/info", 404, None, EXECUTOR)
                .unwrap()
                .contains("HTTP 404")
        );
        assert!(
            problem("/healthz", 200, None, EXECUTOR)
                .unwrap()
                .contains("other than this service's JSON")
        );
        // A missing or malformed field says nothing about which executor answered.
        for invalid in [
            json!({}),
            json!({"relayer": "invalid"}),
            json!({"executor": EXECUTOR}),
        ] {
            assert!(
                problem("/relay/info", 200, Some(&invalid), EXECUTOR)
                    .unwrap()
                    .contains("missing a valid relayer address")
            );
        }
        // Another relayer behind the same origin.
        let other = json!({"relayer": format!("{:#x}", Address::repeat_byte(1))});
        assert!(
            problem("/relay/info", 200, Some(&other), EXECUTOR)
                .unwrap()
                .contains("another relayer")
        );
    }

    #[test]
    fn dispenser_check_accepts_empty_inventory_only_for_the_selected_pool() {
        let pool = Address::repeat_byte(0x12);
        let mut body = json!({"chainId":11_155_111,"pool":pool,"remaining":0});
        assert!(dispenser_problem(&body, pool).is_none());
        assert!(dispenser_problem(&body, Address::ZERO).is_some());
        body["remaining"] = json!(-1);
        assert!(dispenser_problem(&body, pool).is_some());
        body["remaining"] = json!(1);
        body["chainId"] = json!(8453);
        assert!(dispenser_problem(&body, pool).is_some());
        assert!(problem(DISPENSER, 404, None, EXECUTOR).is_some());
    }

    #[test]
    fn the_fix_names_the_limit_of_each_route() {
        let relay = crate::transport::wire::MAX_BODY / 1024;
        assert!(FIX.contains(&format!("client_max_body_size {relay}k on /relay/")));
        assert!(FIX.contains("2m on /archive/"));
    }

    #[test]
    fn the_check_names_every_route_the_app_uses() {
        for route in ["/relay/info", "/archive/health", "/archive/backup/info"] {
            assert!(ROUTES.contains(&route));
        }
        // Backups go under /archive/, which every guide-built proxy forwards.
        assert!(crate::transport::backup::BASES[0].starts_with("/archive/"));
    }
}
