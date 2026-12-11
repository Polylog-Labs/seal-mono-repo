use axum::{Json, Router, extract::State, routing::post};
use serde_json::{Value, json};
use std::{
    process::{Output, Stdio},
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};
use tokio::{io::AsyncWriteExt, net::TcpListener, process::Command};

const HASH: &str = "0x1111111111111111111111111111111111111111111111111111111111111111";
struct Oracle {
    updated: u64,
    reorg: bool,
    block_reads: AtomicUsize,
}
async fn rpc(State(state): State<Arc<Oracle>>, Json(body): Json<Value>) -> Json<Value> {
    let result = match body["method"].as_str().unwrap() {
        "eth_chainId" => json!("0x1"),
        "eth_getBlockByNumber" => {
            assert_eq!(body["params"], json!(["0xa", false]));
            let changed = state.block_reads.fetch_add(1, Ordering::SeqCst) > 0 && state.reorg;
            json!({"hash": if changed { "changed" } else { HASH }, "timestamp":"0x3e8"})
        }
        "eth_call" => {
            // Bound to the pinned block by its hash, so a lagging backend cannot answer for it.
            assert_eq!(body["params"][1], json!({ "blockHash": HASH }));
            match body["params"][0]["data"].as_str().unwrap() {
                "0x313ce567" => json!(format!("0x{:064x}", 8)),
                "0xfeaf968c" => json!(format!(
                    "0x{:064x}{:064x}{:064x}{:064x}{:064x}",
                    1, 230_000_000_000u64, 900, state.updated, 1
                )),
                _ => panic!("Unexpected oracle call"),
            }
        }
        _ => panic!("Oracle qualification must only read RPC state"),
    };
    Json(json!({"jsonrpc":"2.0", "id":body["id"], "result":result}))
}
async fn invoke(updated: u64, reorg: bool, input: Value) -> Output {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let app = Router::new()
        .route("/", post(rpc))
        .with_state(Arc::new(Oracle {
            updated,
            reorg,
            block_reads: AtomicUsize::new(0),
        }));
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let mut child = Command::new(env!("CARGO_BIN_EXE_seal-intent-service"))
        .arg("price-feeds")
        .env_clear()
        .env("SEAL_RPC_URL", url)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(input.to_string().as_bytes())
        .await
        .unwrap();
    let output = child.wait_with_output().await.unwrap();
    server.abort();
    output
}
fn input() -> Value {
    let feed = json!({"address":"0x0000000000000000000000000000000000000001", "decimals":8, "maxAgeSeconds":10});
    json!({"chainId":1,"blockNumber":10,"blockHash":HASH,"feeds":{"native":[feed.clone()], "compound":[feed.clone(),feed]}})
}
#[tokio::test]
async fn prices_use_the_pinned_block_and_runtime_compound_valuation() {
    let output = invoke(995, false, input()).await;
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        serde_json::from_slice::<Value>(&output.stdout).unwrap(),
        json!({"native":"2300000000000000000000","compound":"5290000000000000000000000"})
    );
}
#[tokio::test]
async fn rejects_stale_future_wrong_chain_decimals_checkpoint_and_reorg() {
    let base = input();
    let mut chain = base.clone();
    chain["chainId"] = json!(8453);
    let mut decimals = base.clone();
    decimals["feeds"]["native"][0]["decimals"] = json!(9);
    let mut checkpoint = base.clone();
    checkpoint["blockHash"] = json!("wrong");
    for (updated, reorg, request) in [
        (900, false, base.clone()),
        (1001, false, base.clone()),
        (995, false, chain),
        (995, false, decimals),
        (995, false, checkpoint),
        (995, true, base),
    ] {
        let output = invoke(updated, reorg, request).await;
        assert!(!output.status.success());
        assert!(
            output.stdout.is_empty(),
            "Rejected inputs must not produce price evidence"
        );
    }
}
