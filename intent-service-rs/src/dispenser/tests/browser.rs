//! Exercise the production wallet build and worker against the actual HTTP
//! router and a fresh local Postgres. Only the Sepolia RPC is simulated.
use super::*;
use tokio::{net::TcpListener, process::Command};

#[tokio::test]
#[ignore = "requires just build-testnet, Chromium and PostgreSQL"]
async fn browser_round_trip() {
    round_trip("idle").await;
}

#[tokio::test]
#[ignore = "requires just build-testnet, Chromium and PostgreSQL"]
async fn browser_aave_donation_for_iphone() {
    round_trip("aave").await;
}

async fn round_trip(mode: &str) {
    let deployment: Value = serde_json::from_str(include_str!(
        "../../../../config/sepolia/testnet-config.json"
    ))
    .unwrap();
    let mut c = config();
    c.pool = serde_json::from_value(deployment["pool"].clone()).unwrap();
    let usdc = deployment["sealPool"]["positions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["mode"] == mode && p["symbol"] == "USDC")
        .unwrap();
    c.positions[0] = serde_json::from_value(usdc.clone()).unwrap();
    let db = Database::start();
    let (rpc, chain, server) = support::mock_for(&c).await;
    let (code, log, _) = fixture(&c, now());
    chain.payment_logs.lock().unwrap().push(log);
    let mut api = Api::new(c, rpc, db.pool(), [3; 32], [4; 32]);
    // The dispenser must work even before the first finalized scan after a restart.
    assert!(api.history.status().unwrap()["through"].is_null());
    api.dispenser = Some(Dispenser::open(&api).await.unwrap());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let app = api::router(Arc::new(api));
    let service = tokio::spawn(async move {
        axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        .unwrap();
    });
    let exit = Command::new("node")
        .current_dir("..")
        .args([
            "--experimental-strip-types",
            "apps/testnet-links/tests/dispenser.ts",
        ])
        .env("TEST_DISPENSER_PORT", addr.port().to_string())
        .env("TEST_SYNTHETIC_CODE", code)
        .env("TEST_PAYMENT_MODE", mode)
        .kill_on_drop(true)
        .status()
        .await
        .unwrap();
    service.abort();
    server.abort();
    assert!(exit.success());
}
