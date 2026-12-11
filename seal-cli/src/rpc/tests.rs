use super::*;
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::TcpListener,
    sync::{Arc, Mutex},
    thread,
};

#[test]
fn ethereum_signer_preserves_existing_key_files_and_signatures() {
    use alloy::signers::{SignerSync, local::PrivateKeySigner};

    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("test.key");
    let key = B256::repeat_byte(0x42);
    std::fs::write(&path, format!("{key:#x}\n")).unwrap();
    let current = signer(&path).unwrap();
    let previous = PrivateKeySigner::from_bytes(&key).unwrap();
    let digest = alloy::primitives::keccak256(b"SEAL signing compatibility");
    assert_eq!(current.address(), previous.address());
    assert_eq!(current.to_bytes(), previous.to_bytes());
    assert_eq!(
        current.sign_hash_sync(&digest).unwrap(),
        previous.sign_hash_sync(&digest).unwrap()
    );
}

type Answer = dyn Fn(&Value) -> (u16, Value) + Send + Sync;

/// A JSON-RPC endpoint on a loopback port that answers each request with `answer`'s HTTP status
/// and body, and keeps every request it was sent.
pub(crate) struct Mock {
    pub url: String,
    pub requests: Arc<Mutex<Vec<Value>>>,
}

impl Mock {
    pub fn start(answer: impl Fn(&Value) -> (u16, Value) + Send + Sync + 'static) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let requests = Arc::new(Mutex::new(Vec::new()));
        let answer: Arc<Answer> = Arc::new(answer);
        let seen = requests.clone();
        thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(stream) = stream else { continue };
                let (answer, seen) = (answer.clone(), seen.clone());
                thread::spawn(move || serve(stream, &*answer, &seen));
            }
        });
        Self { url, requests }
    }

    pub fn methods(&self, method: &str) -> Vec<Value> {
        self.requests
            .lock()
            .unwrap()
            .iter()
            .filter(|request| request["method"] == method)
            .cloned()
            .collect()
    }
}

fn serve(stream: std::net::TcpStream, answer: &Answer, seen: &Mutex<Vec<Value>>) {
    let mut reader = BufReader::new(stream.try_clone().unwrap());
    let mut length = 0;
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).unwrap_or(0) == 0 {
            return;
        }
        let line = line.trim_end();
        if line.is_empty() {
            break;
        }
        if let Some((name, value)) = line.split_once(':')
            && name.eq_ignore_ascii_case("content-length")
        {
            length = value.trim().parse().unwrap();
        }
    }
    let mut body = vec![0; length];
    reader.read_exact(&mut body).unwrap();
    let request: Value = serde_json::from_slice(&body).unwrap();
    seen.lock().unwrap().push(request.clone());
    let (status, mut reply) = answer(&request);
    if reply.is_object() {
        reply["jsonrpc"] = json!("2.0");
        reply["id"] = request["id"].clone();
    }
    let text = reply.to_string();
    let mut stream = stream;
    let _ = write!(
        stream,
        "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{text}",
        text.len()
    );
}

#[tokio::test]
async fn rate_limits_and_server_errors_are_retried_until_an_answer() {
    let calls = Arc::new(Mutex::new(0));
    let counted = calls.clone();
    let mock = Mock::start(move |_| {
        let mut calls = counted.lock().unwrap();
        *calls += 1;
        match *calls {
            1 => (429, json!({})),
            2 => (503, json!({})),
            3 => (
                200,
                json!({"error":{"code":-32005,"message":"daily request count exceeded, request rate limited"}}),
            ),
            _ => (200, json!({"result":"0x7"})),
        }
    });
    let started = Instant::now();
    let answer: U256 = Rpc::new(&mock.url)
        .unwrap()
        .request("eth_blockNumber", json!([]))
        .await
        .unwrap();
    assert_eq!(answer, U256::from(7));
    assert_eq!(*calls.lock().unwrap(), 4);
    // Paused 0.25, 0.75 and 2 seconds between the attempts.
    assert!(started.elapsed() >= Duration::from_secs(3));
}

#[tokio::test]
async fn a_revert_is_never_retried() {
    let mock = Mock::start(|_| {
        (
            200,
            json!({"error":{"code":3,"message":"execution reverted","data":"0x09bde339"}}),
        )
    });
    let error = Rpc::new(&mock.url)
        .unwrap()
        .request::<Bytes>("eth_call", json!([{}, "latest"]))
        .await
        .unwrap_err();
    assert!(error.downcast_ref::<Reverted>().is_some());
    assert_eq!(mock.requests.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn a_refusing_endpoint_fails_within_one_deadline() {
    let mock = Mock::start(|_| (503, json!({})));
    let started = Instant::now();
    let error = Rpc::new(&mock.url)
        .unwrap()
        .request::<U256>("eth_blockNumber", json!([]))
        .await
        .unwrap_err();
    assert_eq!(error.to_string(), "eth_blockNumber failed (HTTP 503)");
    // The first attempt and one after each pause, all inside the deadline.
    assert_eq!(mock.requests.lock().unwrap().len(), 1 + RETRIES.len());
    assert!(started.elapsed() < DEADLINE);
}

#[tokio::test]
async fn a_log_query_refused_for_its_size_is_not_retried_but_marked() {
    let mock = Mock::start(|_| {
        (
            200,
            json!({"error":{"code":-32005,"message":"query returned more than 10000 results"}}),
        )
    });
    let error = Rpc::new(&mock.url)
        .unwrap()
        .request::<Value>("eth_getLogs", json!([{}]))
        .await
        .unwrap_err();
    assert!(error.downcast_ref::<RangeLimited>().is_some());
    assert_eq!(mock.requests.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn a_log_query_a_pruned_node_refused_is_asked_again() {
    let asked = Arc::new(Mutex::new(0));
    let count = asked.clone();
    let mock = Mock::start(move |_| {
        let mut asked = count.lock().unwrap();
        *asked += 1;
        if *asked == 1 {
            (
                200,
                json!({"error":{"code":4444,"message":"pruned history unavailable"}}),
            )
        } else {
            (200, json!({"result": []}))
        }
    });
    let logs = Rpc::new(&mock.url)
        .unwrap()
        .request::<Vec<Value>>("eth_getLogs", json!([{}]))
        .await
        .unwrap();
    assert!(logs.is_empty());
    assert_eq!(*asked.lock().unwrap(), 2);
}

#[test]
fn range_refusals_are_told_apart_from_rate_limits() {
    for refusal in [
        "query returned more than 10000 results",
        "Log response size exceeded. You can make eth_getLogs requests with up to a 2K block range",
        "block range is too large",
        "exceed maximum block range: 50000",
        "eth_getLogs is limited to a 10,000 range",
    ] {
        assert!(range_refusal(refusal), "{refusal}");
    }
    for limit in [
        "Your app has exceeded its compute units per second capacity",
        "rate limit exceeded",
        "Too Many Requests",
        "header not found",
    ] {
        assert!(!range_refusal(limit), "{limit}");
    }
}

/// Answers the calls `send_data` makes the way a load-balanced endpoint can: the receipt's block
/// is missing on the first read, the pending nonce never moves, and the estimate for the second
/// transaction first comes from a node without the first.
fn lagging_endpoint(estimates: Arc<Mutex<usize>>, raw: Arc<Mutex<Vec<Bytes>>>) -> Mock {
    let hash = B256::repeat_byte(7);
    let blocks = Arc::new(Mutex::new(0));
    Mock::start(move |request| {
        let params = &request["params"];
        let result = match request["method"].as_str().unwrap() {
            "eth_estimateGas" => {
                let mut calls = estimates.lock().unwrap();
                *calls += 1;
                if *calls == 2 {
                    return (
                        200,
                        json!({"error":{"code":3,"message":"execution reverted","data":"0xfb8f41b2"}}),
                    );
                }
                json!("0x5208")
            }
            "eth_getTransactionCount" => json!("0x0"),
            "eth_gasPrice" => json!("0x3b9aca00"),
            "eth_sendRawTransaction" => {
                let bytes: Bytes = serde_json::from_value(params[0].clone()).unwrap();
                raw.lock().unwrap().push(bytes.clone());
                json!(alloy::primitives::keccak256(&bytes))
            }
            "eth_getTransactionReceipt" => {
                json!({"transactionHash":params[0], "status":"0x1","blockNumber":"0x10","blockHash":hash})
            }
            "eth_getBlockByNumber" => {
                let mut calls = blocks.lock().unwrap();
                *calls += 1;
                if *calls == 1 {
                    Value::Null
                } else {
                    json!({"number":"0x10","timestamp":"0x1","hash":hash})
                }
            }
            method => panic!("unexpected {method}"),
        };
        (200, json!({ "result": result }))
    })
}

#[tokio::test]
async fn a_second_transaction_survives_a_node_behind_the_first() {
    use alloy::consensus::{Transaction, TxEnvelope};
    use alloy::eips::eip2718::Decodable2718;

    let estimates = Arc::new(Mutex::new(0));
    let raw = Arc::new(Mutex::new(Vec::new()));
    let mock = lagging_endpoint(estimates.clone(), raw.clone());
    let rpc = Rpc::new(&mock.url).unwrap();
    let signer = Secp256k1Signer::random();
    for _ in 0..2 {
        rpc.send_data(
            &signer,
            1,
            TxKind::Call(Address::ZERO),
            Bytes::new(),
            U256::ZERO,
        )
        .await
        .unwrap();
    }
    // The reverted estimate was asked again, not believed.
    assert_eq!(*estimates.lock().unwrap(), 3);
    // The second transaction took the next nonce although the node still counted 0 pending.
    let nonces: Vec<u64> = raw
        .lock()
        .unwrap()
        .iter()
        .map(|bytes| {
            TxEnvelope::decode_2718(&mut bytes.as_ref())
                .unwrap()
                .nonce()
        })
        .collect();
    assert_eq!(nonces, [0, 1]);
    assert_eq!(rpc.confirmed.load(Ordering::Relaxed), 16);
}

#[tokio::test]
async fn before_any_transaction_a_reverted_estimate_is_believed() {
    let mock = Mock::start(|_| {
        (
            200,
            json!({"error":{"code":3,"message":"execution reverted","data":"0xfb8f41b2"}}),
        )
    });
    let error = Rpc::new(&mock.url)
        .unwrap()
        .send_data(
            &Secp256k1Signer::random(),
            1,
            TxKind::Call(Address::ZERO),
            Bytes::new(),
            U256::ZERO,
        )
        .await
        .unwrap_err();
    assert!(error.downcast_ref::<Reverted>().is_some());
    assert_eq!(mock.methods("eth_estimateGas").len(), 1);
}

#[tokio::test]
async fn receipt_polling_outlasts_a_temporary_outage_and_checks_the_requested_hash() {
    let hash = B256::repeat_byte(17);
    let block_hash = B256::repeat_byte(18);
    let attempts = Arc::new(Mutex::new(0));
    let count = attempts.clone();
    let mock = Mock::start(move |request| {
        if request["method"] == "eth_getBlockByNumber" {
            return (
                200,
                json!({"result":{"number":"0x2","timestamp":"0x1","hash":block_hash}}),
            );
        }
        assert_eq!(request["method"], "eth_getTransactionReceipt");
        let mut n = count.lock().unwrap();
        *n += 1;
        if *n <= 4 {
            return (503, json!({}));
        }
        (
            200,
            json!({"result":{"status":"0x1","blockNumber":"0x2","blockHash":block_hash,"transactionHash":hash}}),
        )
    });
    let rpc = Rpc::new(&mock.url).unwrap();
    rpc.receipt(hash).await.unwrap();
    assert_eq!(*attempts.lock().unwrap(), 5);
    assert!(
        rpc.receipt(B256::ZERO)
            .await
            .unwrap_err()
            .to_string()
            .contains("different transaction")
    );
}

#[tokio::test]
async fn only_a_canonical_failed_receipt_proves_the_transaction_reverted() {
    let hash = B256::repeat_byte(17);
    let canonical = B256::repeat_byte(18);
    for (block_hash, status, reverted) in [
        (canonical, "0x0", true),
        (B256::ZERO, "0x0", false),
        (canonical, "invalid", false),
    ] {
        let mock = Mock::start(move |request| {
            let result = if request["method"] == "eth_getBlockByNumber" {
                json!({"number":"0x2","timestamp":"0x1","hash":canonical})
            } else {
                json!({"status":status,"blockNumber":"0x2","blockHash":block_hash,"transactionHash":hash})
            };
            (200, json!({"result":result}))
        });
        let error = Rpc::new(&mock.url)
            .unwrap()
            .receipt(hash)
            .await
            .unwrap_err();
        assert_eq!(error.is::<TransactionReverted>(), reverted, "{error}");
    }
}

#[tokio::test]
async fn the_synced_head_waits_for_a_node_behind_a_confirmed_transaction() {
    let reads = Arc::new(Mutex::new(0));
    let counted = reads.clone();
    let mock = Mock::start(move |request| {
        assert_eq!(request["method"], "eth_getBlockByNumber");
        assert_eq!(request["params"][0], "latest");
        let mut calls = counted.lock().unwrap();
        *calls += 1;
        // The first two answers come from a node one block behind the receipt.
        let number = if *calls <= 2 { "0xf" } else { "0x10" };
        (
            200,
            json!({"result":{"number":number,"timestamp":"0x1","hash":B256::repeat_byte(7)}}),
        )
    });
    let rpc = Rpc::new(&mock.url).unwrap();
    rpc.confirmed.store(16, Ordering::Relaxed);
    let head = rpc.synced_head().await.unwrap();
    assert_eq!(head.number, U256::from(16));
    assert_eq!(*reads.lock().unwrap(), 3);
}

#[tokio::test]
async fn before_any_transaction_the_synced_head_is_the_first_answer() {
    let mock = Mock::start(|_| {
        (
            200,
            json!({"result":{"number":"0x1","timestamp":"0x1","hash":B256::repeat_byte(7)}}),
        )
    });
    let rpc = Rpc::new(&mock.url).unwrap();
    assert_eq!(rpc.synced_head().await.unwrap().number, U256::from(1));
    assert_eq!(mock.methods("eth_getBlockByNumber").len(), 1);
}

#[tokio::test]
async fn a_new_run_waits_for_the_block_its_saved_wallet_reached() {
    // A new `seal` process confirmed nothing yet, but its saved wallet was read to block 16 by
    // the run before, which deposited in it: a node at block 15 still shows the allowance that
    // deposit spent.
    let reads = Arc::new(Mutex::new(0));
    let counted = reads.clone();
    let mock = Mock::start(move |_| {
        let mut calls = counted.lock().unwrap();
        *calls += 1;
        let number = if *calls == 1 { "0xf" } else { "0x10" };
        (
            200,
            json!({"result":{"number":number,"timestamp":"0x1","hash":B256::repeat_byte(7)}}),
        )
    });
    let rpc = Rpc::new(&mock.url).unwrap();
    rpc.reached(16);
    // An older saved block never lowers it.
    rpc.reached(3);
    assert_eq!(rpc.synced_head().await.unwrap().number, U256::from(16));
    assert_eq!(*reads.lock().unwrap(), 2);
}
