//! End-to-end upgrade + migrate integration test for the escrow contract.
//!
//! This test installs the vendored previous (v1) WASM from `testdata/`, creates
//! escrows in every status, upgrades the contract to the current (v2) WASM via
//! `upgrade(new_wasm_hash)`, and then runs `migrate` in batches of at most
//! `MAX_BATCH_MIGRATION = 20`. It asserts that every escrow field is preserved,
//! that `version()` reports the new version, and that `migrate` is idempotent
//! (a second pass over the same IDs neither changes state nor emits duplicate
//! events).

use soroban_sdk::{
    testutils::{Address as _, Events as _, Ledger as _},
    Address, BytesN, Env, IntoVal, Symbol, Val, Vec,
};

use escrow::{
    types::{Escrow, EscrowStatus},
    EscrowContract, EscrowContractClient, CONTRACT_VERSION, MAX_BATCH_MIGRATION,
};

/// Vendored previous (v1) escrow WASM bytes, checked in under `testdata/`.
const V1_WASM: &[u8] = include_bytes!("../testdata/escrow_v1.wasm");

/// Current (v2) escrow WASM bytes, built from the crate under test.
const V2_WASM: &[u8] = include_bytes!("../testdata/escrow_v2.wasm");

fn setup() -> (Env, Address, EscrowContractClient<'static>, BytesN<32>, BytesN<32>) {
    let env = Env::default();
    env.mock_all_auths();

    let admin = Address::generate(&env);
    let token = Address::generate(&env);

    // Register both WASM blobs so we can install v1 and later upgrade to v2.
    let v1_hash = env.deployer().upload_contract_wasm(V1_WASM);
    let v2_hash = env.deployer().upload_contract_wasm(V2_WASM);

    let contract_id = env.register(v1_hash.clone(), (admin.clone(), token.clone()));
    let client = EscrowContractClient::new(&env, &contract_id);

    (env, admin, client, v1_hash, v2_hash)
}

/// Create an escrow in the given status on the v1 contract and return its id.
fn create_escrow_in_status(
    env: &Env,
    client: &EscrowContractClient,
    admin: &Address,
    token: &Address,
    status: EscrowStatus,
    index: u32,
) -> u64 {
    let buyer = Address::generate(env);
    let seller = Address::generate(env);
    let amount: i128 = 1_000 + (index as i128);

    let id = client.create_escrow(&buyer, &seller, token, &amount);

    match status {
        EscrowStatus::Pending => {}
        EscrowStatus::Funded => {
            client.fund_escrow(&id);
        }
        EscrowStatus::Completed => {
            client.fund_escrow(&id);
            client.release_escrow(&id);
        }
        EscrowStatus::Cancelled => {
            client.cancel_escrow(&id);
        }
        EscrowStatus::Disputed => {
            client.fund_escrow(&id);
            client.raise_dispute(&id, &buyer);
        }
    }

    let _ = admin;
    id
}

fn snapshot(env: &Env, client: &EscrowContractClient, ids: &[u64]) -> Vec<Escrow> {
    let mut out = Vec::new(env);
    for id in ids {
        out.push_back(client.get_escrow(id));
    }
    out
}

#[test]
fn upgrade_and_migrate_preserves_all_fields_and_is_idempotent() {
    let (env, admin, client, _v1_hash, v2_hash) = setup();

    // Sanity: the v1 contract reports the old version.
    assert_eq!(client.version(), 1);

    // Create escrows covering every status.
    let statuses = [
        EscrowStatus::Pending,
        EscrowStatus::Funded,
        EscrowStatus::Completed,
        EscrowStatus::Cancelled,
        EscrowStatus::Disputed,
    ];

    let mut ids: Vec<u64> = Vec::new();
    for (i, status) in statuses.iter().enumerate() {
        let id = create_escrow_in_status(
            &env,
            &client,
            &admin,
            &client.token(),
            status.clone(),
            i as u32,
        );
        ids.push_back(id);
    }

    // Also create enough extra escrows to exercise multiple migration batches.
    let extra = (MAX_BATCH_MIGRATION as usize) + 5;
    for i in 0..extra {
        let id = create_escrow_in_status(
            &env,
            &client,
            &admin,
            &client.token(),
            EscrowStatus::Pending,
            (statuses.len() + i) as u32,
        );
        ids.push_back(id);
    }

    let ids_vec: std::vec::Vec<u64> = ids.iter().collect();
    let before = snapshot(&env, &client, &ids_vec);

    // Upgrade to v2.
    client.upgrade(&v2_hash);

    // `version()` must report the new version after upgrade.
    assert_eq!(client.version(), CONTRACT_VERSION);
    assert_eq!(CONTRACT_VERSION, 2);

    // Migrate in batches of at most MAX_BATCH_MIGRATION.
    let mut cursor = 0usize;
    while cursor < ids_vec.len() {
        let end = (cursor + MAX_BATCH_MIGRATION as usize).min(ids_vec.len());
        let mut batch: Vec<u64> = Vec::new(&env);
        for id in &ids_vec[cursor..end] {
            batch.push_back(*id);
        }
        client.migrate(&batch);
        cursor = end;
    }

    // All fields preserved after migration.
    let after = snapshot(&env, &client, &ids_vec);
    assert_eq!(before, after);

    // Idempotency: run migrate again over the same IDs.
    let events_before = env.events().all().len();

    let mut cursor = 0usize;
    while cursor < ids_vec.len() {
        let end = (cursor + MAX_BATCH_MIGRATION as usize).min(ids_vec.len());
        let mut batch: Vec<u64> = Vec::new(&env);
        for id in &ids_vec[cursor..end] {
            batch.push_back(*id);
        }
        client.migrate(&batch);
        cursor = end;
    }

    // State unchanged and no duplicate events emitted.
    let after_second = snapshot(&env, &client, &ids_vec);
    assert_eq!(after, after_second);
    assert_eq!(env.events().all().len(), events_before);
}

#[test]
fn migrate_preview_matches_migrate() {
    let (env, admin, client, _v1_hash, v2_hash) = setup();

    let id = create_escrow_in_status(
        &env,
        &client,
        &admin,
        &client.token(),
        EscrowStatus::Funded,
        0,
    );

    let before = client.get_escrow(&id);

    client.upgrade(&v2_hash);
    assert_eq!(client.version(), CONTRACT_VERSION);

    let mut batch: Vec<u64> = Vec::new(&env);
    batch.push_back(id);

    let preview = client.migrate_preview(&batch);
    client.migrate(&batch);

    let after = client.get_escrow(&id);
    assert_eq!(before, after);
    assert_eq!(preview, after);
}

#[test]
fn migrate_rejects_batch_larger_than_max() {
    let (env, admin, client, _v1_hash, v2_hash) = setup();

    client.upgrade(&v2_hash);

    let mut batch: Vec<u64> = Vec::new(&env);
    for i in 0..(MAX_BATCH_MIGRATION + 1) {
        batch.push_back(i as u64);
    }

    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        client.migrate(&batch);
    }));
    assert!(result.is_err(), "migrate must reject batches over MAX_BATCH_MIGRATION");

    let _ = admin;
}