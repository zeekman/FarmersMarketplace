//! Fuzz target for `resolve_dispute(order_id, buyer_bps)`.
//!
//! Drives the arbitrary-split dispute resolution path with random amounts,
//! fee/royalty bps and buyer split, then asserts the settlement invariants:
//!   * buyer + farmer + fee + royalty == amount (no stroop stranded)
//!   * contract token balance == sum of remaining active escrows
//!   * the escrow is no longer active after settlement

#![no_main]

use libfuzzer_sys::fuzz_target;

use soroban_sdk::{
    testutils::Address as _,
    token::{Client as TokenClient, StellarAssetClient},
    Address, Env,
};

use escrow::{
    types::{EscrowData, EscrowStatus},
    EscrowContract, EscrowContractClient,
};

const BPS_DENOM: i128 = 10_000;

/// Clamp an arbitrary amount into a sane, non-negative range so the fuzzer
/// spends its time on the split arithmetic rather than on overflow guards.
fn clamp_amount(raw: i128) -> i128 {
    let capped = raw.rem_euclid(1_000_000_000_000);
    if capped == 0 {
        1
    } else {
        capped
    }
}

/// Clamp a basis-point value into `0..=10_000`.
fn clamp_bps(raw: u32) -> u32 {
    raw % (BPS_DENOM as u32 + 1)
}

fuzz_target!(|data: &[u8]| {
    if data.len() < 16 {
        return;
    }

    // Decode the fuzz input into the four parameters under test.
    let amount_raw = i128::from_le_bytes(data[0..8].try_into().unwrap());
    let fee_bps_raw = u32::from_le_bytes(data[8..12].try_into().unwrap());
    let royalty_bps_raw = u32::from_le_bytes(data[12..16].try_into().unwrap());
    let buyer_bps_raw = if data.len() >= 20 {
        u32::from_le_bytes(data[16..20].try_into().unwrap())
    } else {
        (data[12] as u32) << 8 | data[13] as u32
    };

    let amount = clamp_amount(amount_raw);
    let fee_bps = clamp_bps(fee_bps_raw);
    let royalty_bps = clamp_bps(royalty_bps_raw);
    let buyer_bps = clamp_bps(buyer_bps_raw);

    // Fee + royalty must not exceed the escrowed amount; skip inputs that
    // would be rejected by the contract's own validation.
    if (fee_bps as i128) + (royalty_bps as i128) > BPS_DENOM {
        return;
    }

    let env = Env::default();
    env.mock_all_auths();

    let contract_id = env.register_contract(None, EscrowContract);
    let client = EscrowContractClient::new(&env, &contract_id);

    // Mock token used for settlement.
    let token_admin = Address::generate(&env);
    let token_id = env.register_stellar_asset_contract(token_admin.clone());
    let token = TokenClient::new(&env, &token_id);
    let token_admin_client = StellarAssetClient::new(&env, &token_id);

    let buyer = Address::generate(&env);
    let farmer = Address::generate(&env);
    let admin = Address::generate(&env);

    // Fund the buyer and seed the escrow.
    token_admin_client.mint(&buyer, &amount);
    client.initialize(&admin, &token_id);

    let order_id = client.create_escrow(
        &buyer,
        &farmer,
        &amount,
        &fee_bps,
        &royalty_bps,
    );

    // Sanity: the contract now holds exactly the escrowed amount.
    assert_eq!(token.balance(&contract_id), amount);

    // Drive the arbitrary-split dispute resolution.
    client.resolve_dispute(&order_id, &buyer_bps);

    // --- Invariants -------------------------------------------------------

    // 1. The escrow is settled and no longer active.
    let escrow: EscrowData = client.get_escrow(&order_id);
    assert_eq!(escrow.status, EscrowStatus::Resolved);

    // 2. buyer + farmer + fee + royalty == amount (no stroop stranded).
    let buyer_share = amount * (buyer_bps as i128) / BPS_DENOM;
    let farmer_share = amount * ((BPS_DENOM - buyer_bps as i128) / BPS_DENOM);
    let fee = amount * (fee_bps as i128) / BPS_DENOM;
    let royalty = amount * (royalty_bps as i128) / BPS_DENOM;

    assert_eq!(
        buyer_share + farmer_share + fee + royalty,
        amount,
        "settlement split must conserve the escrowed amount"
    );

    // 3. Contract token balance equals the sum of remaining active escrows.
    //    With a single escrow resolved, that sum is zero.
    let remaining_active: i128 = if escrow.status == EscrowStatus::Active {
        escrow.amount
    } else {
        0
    };
    assert_eq!(
        token.balance(&contract_id),
        remaining_active,
        "contract balance must equal the sum of remaining active escrows"
    );

    // 4. No stroop is stranded: the contract holds nothing after settlement.
    assert_eq!(token.balance(&contract_id), 0);
});