use super::*;
use crate::tests::{postgres::Database, support};
use std::sync::atomic::Ordering;

#[tokio::test]
async fn handover_checks_both_signers_at_a_canonical_head_and_finality() {
    let config = support::config();
    let (rpc, chain, server) = support::mock_for(&config).await;
    let head = rpc.head(&config).await.unwrap();
    let batch = Address::repeat_byte(7);
    let check = |saved| nonces(&rpc, &head, config.executor, batch, saved);
    chain.latest_nonce.store(2, Ordering::SeqCst);
    *chain.finalized_nonce.lock().unwrap() = Some(1);
    assert!(check(2).await.is_err());
    *chain.finalized_nonce.lock().unwrap() = Some(2);
    let checked = check(2).await.unwrap();
    assert_eq!(
        (checked.executor, checked.batch, checked.finalized),
        (2, 2, 99)
    );
    assert!(check(1).await.is_err());
    assert!(check(3).await.is_err());
    chain.pending_nonce.store(3, Ordering::SeqCst);
    assert!(check(2).await.is_err());
    chain.pending_nonce.store(2, Ordering::SeqCst);
    // A pending transaction on just the derived signer blocks cutover.
    chain.pending_by_account.lock().unwrap().insert(batch, 3);
    assert!(check(2).await.is_err());
    chain.pending_by_account.lock().unwrap().clear();
    assert!(check(2).await.is_ok());
    chain.reorg.store(true, Ordering::SeqCst);
    assert!(check(2).await.is_err());
    assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 0);
    server.abort();
}

#[tokio::test]
#[ignore = "Starts a disposable loopback PostgreSQL; set SEAL_TEST_PG_BIN"]
async fn postgres_handover_checks_the_old_lane_without_installing_or_removing_tables() {
    let db = Database::start();
    let pool = db.pool();
    let config = support::config();
    let mut other = config.clone();
    other.executor = Address::repeat_byte(8);
    let client = pool.get().await.unwrap();
    assert!(check_queue(&pool, &config).await.is_err());
    assert!(
        !db::table_exists(&client, "seal_deferred", "intents")
            .await
            .unwrap()
    );
    client
        .batch_execute(include_str!("../../../../migrations/005_deferred.sql"))
        .await
        .unwrap();
    check_queue(&pool, &config).await.unwrap();
    let scope: &[&(dyn tokio_postgres::types::ToSql + Sync)] = &[
        &(config.chain_id as i64),
        &config.pool.to_string(),
        &config.executor.to_string(),
    ];
    client
        .execute(
            "INSERT INTO seal_deferred.intents(id,chain_id,pool,executor,deadline,envelope,reason)
         VALUES(repeat('cd',32),$1,$2,$3,1,'{}','waiting')",
            scope,
        )
        .await
        .unwrap();
    // Expiry still needs reconciliation on the old executor.
    assert!(check_queue(&pool, &config).await.is_err());
    check_queue(&pool, &other).await.unwrap();
    assert_eq!(
        client
            .execute("DELETE FROM seal_deferred.intents", &[])
            .await
            .unwrap(),
        1
    );

    client
        .batch_execute(include_str!(
            "../../../../migrations/013_lane_reservations.sql"
        ))
        .await
        .unwrap();
    client
        .execute(
            "INSERT INTO seal_lanes.reservations(key,chain_id,pool,lane,record,expires_at)
         VALUES(repeat('ef',32),$1,$2,$3,'one',9223372036854775807)",
            scope,
        )
        .await
        .unwrap();
    assert!(check_queue(&pool, &config).await.is_err());
    check_queue(&pool, &other).await.unwrap();
    client
        .batch_execute("UPDATE seal_lanes.reservations SET expires_at=1")
        .await
        .unwrap();
    check_queue(&pool, &config).await.unwrap();

    client
        .batch_execute(include_str!("../../../../migrations/040_batch.sql"))
        .await
        .unwrap();
    client.execute("INSERT INTO seal_batch.slots VALUES(repeat('ab',32),$1,$2,$3,'released','{\"certified\":true}','','',1)",scope).await.unwrap();
    assert!(check_queue(&pool, &config).await.is_err());
    check_queue(&pool, &other).await.unwrap();
    client
        .batch_execute("UPDATE seal_batch.slots SET status='settled'")
        .await
        .unwrap();
    check_queue(&pool, &config).await.unwrap();
    client
        .execute(
            "INSERT INTO seal_batch.batches VALUES('ours',$1,$2,$3,true,'{}',1)",
            scope,
        )
        .await
        .unwrap();
    assert!(check_queue(&pool, &config).await.is_err());
    check_queue(&pool, &other).await.unwrap();
    client
        .batch_execute("UPDATE seal_batch.batches SET open=false")
        .await
        .unwrap();
    check_queue(&pool, &config).await.unwrap();
    client
        .batch_execute("DROP TABLE seal_batch.batches")
        .await
        .unwrap();
    assert!(check_queue(&pool, &config).await.is_err());
}
