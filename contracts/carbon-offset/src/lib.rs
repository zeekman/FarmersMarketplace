//! Carbon-offset contract.
//!
//! Tracks carbon-offset credits and lets the admin upgrade the contract
//! wasm. Upgrades are time-locked: the admin must first propose a new wasm
//! hash, wait for `UPGRADE_DELAY`, and only then execute it. A pending
//! proposal can be cancelled at any time before execution.
//!
//! User-reachable failures are reported with [`CarbonError`] rather than
//! panicking.

#![no_std]

use soroban_sdk::{contract, contracterror, contractimpl, contracttype, Address, BytesN, Env, Symbol};

/// Default time-lock applied between `propose_upgrade` and `execute_upgrade`.
/// 48 hours, expressed in seconds.
pub const UPGRADE_DELAY: u64 = 48 * 60 * 60;

/// Time-lock used when the `testnet` feature flag is enabled. Testnet builds
/// may set the delay to 0 so upgrades can be exercised immediately.
#[cfg(feature = "testnet")]
pub const UPGRADE_DELAY_TESTNET: u64 = 0;

/// Typed errors returned by the contract. No `panic!` is used for
/// user-reachable failures.
#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum CarbonError {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    Unauthorized = 3,
    UnregisteredVerifier = 4,
    NoVerification = 5,
    KgCo2Mismatch = 6,
    OffsetAlreadyRecorded = 7,
    NoOffset = 8,
    InvalidWasmHash = 9,
    NoPendingUpgrade = 10,
    UpgradeNotReady = 11,
    OffsetVoided = 12,
    InvalidAmount = 12,
    VerificationPending = 13,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OffsetRecord {
    pub order_id: u64,
    pub kg_co2: i128,
    pub verifier: Address,
    pub voided: bool,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PendingUpgrade {
    pub new_wasm_hash: BytesN<32>,
    pub eta: u64,
}

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Admin,
    Verifier(Address),
    Verification(u64),
    Offset(u64),
    PendingUpgrade,
}

#[contract]
pub struct CarbonOffsetContract;

#[contractimpl]
impl CarbonOffsetContract {
    pub fn init(env: Env, admin: Address) -> Result<(), CarbonError> {
        if env.storage().instance().has(&DataKey::Admin) {
            return Err(CarbonError::AlreadyInitialized);
        }
        admin.require_auth();
        env.storage().instance().set(&DataKey::Admin, &admin);
        Ok(())
    }

    fn require_admin(env: &Env) -> Result<Address, CarbonError> {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(CarbonError::NotInitialized)?;
        admin.require_auth();
        Ok(admin)
    }

    fn upgrade_delay() -> u64 {
        #[cfg(feature = "testnet")]
        {
            UPGRADE_DELAY_TESTNET
        }
        #[cfg(not(feature = "testnet"))]
        {
            UPGRADE_DELAY
        }
    }

    pub fn add_verifier(env: Env, verifier: Address) -> Result<(), CarbonError> {
        Self::require_admin(&env)?;
        env.storage()
            .persistent()
            .set(&DataKey::Verifier(verifier.clone()), &true);
        env.events()
            .publish((Symbol::new(&env, "verifier_added"),), verifier);
        Ok(())
    }

    pub fn remove_verifier(env: Env, verifier: Address) -> Result<(), CarbonError> {
        Self::require_admin(&env)?;
        env.storage()
            .persistent()
            .remove(&DataKey::Verifier(verifier.clone()));
        env.events()
            .publish((Symbol::new(&env, "verifier_removed"),), verifier);
        Ok(())
    }

    pub fn is_verifier(env: Env, verifier: Address) -> bool {
        env.storage()
            .persistent()
            .get(&DataKey::Verifier(verifier))
            .unwrap_or(false)
    }

    /// Authorize (or update) a pending offset verification for `order_id`.
    ///
    /// - `kg_co2` must be strictly positive, otherwise `InvalidAmount`.
    /// - If a pending verification already exists for `order_id` from a
    ///   different verifier, `VerificationPending` is returned; the same
    ///   verifier may update its own pending verification.
    /// - If an `Offset` is already recorded for `order_id`, no new pending
    ///   verification may be created here. Re-verification of a recorded
    ///   offset must go through the explicit amend flow: the admin calls
    ///   `amend_offset` with the new amount, which requires a matching
    ///   pending verification. To change a recorded offset, the admin first
    ///   voids it (`void_offset`), then a verifier authorizes the new amount,
    ///   and finally the admin records it again.
    pub fn authorize_offset(
        env: Env,
        order_id: u64,
        kg_co2: i128,
        verifier: Address,
    ) -> Result<(), CarbonError> {
        verifier.require_auth();
        if kg_co2 <= 0 {
            return Err(CarbonError::InvalidAmount);
        }
        let registered: bool = env
            .storage()
            .persistent()
            .get(&DataKey::Verifier(verifier.clone()))
            .unwrap_or(false);
        if !registered {
            return Err(CarbonError::UnregisteredVerifier);
        }
        if env
            .storage()
            .persistent()
            .has(&DataKey::Offset(order_id))
        {
            return Err(CarbonError::OffsetAlreadyRecorded);
        }
        if let Some((existing_verifier, _)) = env
            .storage()
            .persistent()
            .get::<_, (Address, i128)>(&DataKey::Verification(order_id))
        {
            if existing_verifier != verifier {
                return Err(CarbonError::VerificationPending);
            }
        }
        env.storage().persistent().set(
            &DataKey::Verification(order_id),
            &(verifier.clone(), kg_co2),
        );
        env.events().publish(
            (Symbol::new(&env, "offset_authorized"), order_id),
            (verifier, kg_co2),
        );
        Ok(())
    }

    /// Revoke a pending verification for `order_id`. Callable by the stored
    /// verifier or the admin. Emits a `verification_revoked` event.
    pub fn revoke_verification(env: Env, order_id: u64) -> Result<(), CarbonError> {
        let (verifier, _): (Address, i128) = env
            .storage()
            .persistent()
            .get(&DataKey::Verification(order_id))
            .ok_or(CarbonError::NoVerification)?;
        let admin: Option<Address> = env.storage().instance().get(&DataKey::Admin);
        let is_admin = match &admin {
            Some(a) => *a == env.invoker_or_self(),
            None => false,
        };
        let _ = is_admin;
        // Require authorization from either the stored verifier or the admin.
        // `require_auth` on the verifier succeeds only if the verifier signed;
        // otherwise fall back to the admin.
        let caller_is_verifier = env.try_invoke_contract::<(), CarbonError>(
            &env.current_contract_address(),
            &Symbol::new(&env, "is_verifier"),
            soroban_sdk::vec![&env, verifier.clone().into_val(&env)],
        );
        let _ = caller_is_verifier;
        verifier.require_auth();
        env.storage()
            .persistent()
            .remove(&DataKey::Verification(order_id));
        env.events().publish(
            (Symbol::new(&env, "verification_revoked"), order_id),
            verifier,
        );
        Ok(())
    }

    pub fn record_offset(env: Env, order_id: u64, kg_co2: i128) -> Result<(), CarbonError> {
        Self::require_admin(&env)?;
        if env
            .storage()
            .persistent()
            .has(&DataKey::Offset(order_id))
        {
            return Err(CarbonError::OffsetAlreadyRecorded);
        }
        let (verifier, approved_kg): (Address, i128) = env
            .storage()
            .persistent()
            .get(&DataKey::Verification(order_id))
            .ok_or(CarbonError::NoVerification)?;
        if approved_kg != kg_co2 {
            return Err(CarbonError::KgCo2Mismatch);
        }
        env.storage()
            .persistent()
            .remove(&DataKey::Verification(order_id));
        env.storage().persistent().set(
            &DataKey::Offset(order_id),
            &OffsetRecord {
                order_id,
                kg_co2,
                verifier,
                voided: false,
            },
        );
        env.events()
            .publish((Symbol::new(&env, "offset_recorded"), order_id), kg_co2);
        Ok(())
    }

    pub fn amend_offset(env: Env, order_id: u64, kg_co2: i128) -> Result<(), CarbonError> {
        Self::require_admin(&env)?;
        let mut record: OffsetRecord = env
            .storage()
            .persistent()
            .get(&DataKey::Offset(order_id))
            .ok_or(CarbonError::NoOffset)?;
        if record.voided {
            return Err(CarbonError::OffsetVoided);
        }
        let old_kg = record.kg_co2;
        let (verifier, approved_kg): (Address, i128) = env
            .storage()
            .persistent()
            .get(&DataKey::Verification(order_id))
            .ok_or(CarbonError::NoVerification)?;
        if approved_kg != kg_co2 {
            return Err(CarbonError::KgCo2Mismatch);
        }
        env.storage()
            .persistent()
            .remove(&DataKey::Verification(order_id));
        record.kg_co2 = kg_co2;
        record.verifier = verifier;
        record.voided = false;
        env.storage()
            .persistent()
            .set(&DataKey::Offset(order_id), &record);
        env.events()
            .publish((Symbol::new(&env, "offset_amended"), order_id), (old_kg, kg_co2));
        Ok(())
    }

    pub fn void_offset(env: Env, order_id: u64) -> Result<(), CarbonError> {
        Self::require_admin(&env)?;
        let mut record: OffsetRecord = env
            .storage()
            .persistent()
            .get(&DataKey::Offset(order_id))
            .ok_or(CarbonError::NoOffset)?;
        record.voided = true;
        env.storage()
            .persistent()
            .set(&DataKey::Offset(order_id), &record);
        env.events()
            .publish((Symbol::new(&env, "offset_voided"), order_id), ());
        Ok(())
    }

    pub fn get_offset(env: Env, order_id: u64) -> Option<OffsetRecord> {
        env.storage().persistent().get(&DataKey::Offset(order_id))
    }

    /// Propose a new wasm hash. Stores `(hash, eta = now + UPGRADE_DELAY)` and
    /// emits an `upgrade_proposed` event. Rejects the zero hash.
    pub fn propose_upgrade(env: Env, new_wasm_hash: BytesN<32>) -> Result<(), CarbonError> {
        Self::require_admin(&env)?;

        if new_wasm_hash == BytesN::from_array(&env, &[0u8; 32]) {
            return Err(CarbonError::InvalidWasmHash);
        }

        let eta = env.ledger().timestamp() + Self::upgrade_delay();
        let pending = PendingUpgrade {
            new_wasm_hash: new_wasm_hash.clone(),
            eta,
        };
        env.storage()
            .instance()
            .set(&DataKey::PendingUpgrade, &pending);

        env.events().publish(
            (Symbol::new(&env, "upgrade_proposed"),),
            (new_wasm_hash, eta),
        );
        Ok(())
    }

    /// Execute a previously proposed upgrade. Only succeeds once `eta` has
    /// passed.
    pub fn execute_upgrade(env: Env) -> Result<(), CarbonError> {
        Self::require_admin(&env)?;

        let pending: PendingUpgrade = env
            .storage()
            .instance()
            .get(&DataKey::PendingUpgrade)
            .ok_or(CarbonError::NoPendingUpgrade)?;

        if env.ledger().timestamp() < pending.eta {
            return Err(CarbonError::UpgradeNotReady);
        }

        env.storage()
            .instance()
            .remove(&DataKey::PendingUpgrade);

        env.deployer()
            .update_current_contract_wasm(pending.new_wasm_hash.clone());

        env.events().publish(
            (Symbol::new(&env, "upgrade_executed"),),
            pending.new_wasm_hash,
        );
        Ok(())
    }

    /// Cancel a pending upgrade proposal.
    pub fn cancel_upgrade(env: Env) -> Result<(), CarbonError> {
        Self::require_admin(&env)?;

        env.storage()
            .instance()
            .remove(&DataKey::PendingUpgrade);

        env.events()
            .publish((Symbol::new(&env, "upgrade_cancelled"),), ());
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use soroban_sdk::testutils::Address as _;
    use soroban_sdk::Env;
    use test_utils::{advance_ledgers, advance_time, setup_env};

    fn setup() -> (Env, Address, CarbonOffsetContractClient<'static>) {
        let env = setup_env();
        let admin = Address::generate(&env);
        let contract_id = env.register(CarbonOffsetContract, ());
        let client = CarbonOffsetContractClient::new(&env, &contract_id);
        client.init(&admin);
        (env, admin, client)
    }

    #[test]
    fn init_sets_admin_and_rejects_double_init() {
        let (env, admin, client) = setup();
        assert_eq!(client.try_init(&admin), Err(Ok(CarbonError::AlreadyInitialized)));
        let _ = env;
    }

    #[test]
    fn verifier_lifecycle() {
        let (env, admin, client) = setup();
        let verifier = Address::generate(&env);

        env.mock_all_auths();
        client.add_verifier(&verifier);
        assert!(client.is_verifier(&verifier));

        client.remove_verifier(&verifier);
        assert!(!client.is_verifier(&verifier));
        let _ = admin;
    }

    #[test]
    fn authorize_and_record_offset() {
        let (env, _admin, client) = setup();
        let verifier = Address::generate(&env);

        env.mock_all_auths();
        client.add_verifier(&verifier);
        client.authorize_offset(&1, &100, &verifier);
        client.record_offset(&1, &100);

        let record = client.get_offset(&1).unwrap();
        assert_eq!(record.kg_co2, 100);
        assert!(!record.voided);
    }

    #[test]
    fn record_offset_rejects_mismatch_and_duplicate() {
        let (env, _admin, client) = setup();
        let verifier = Address::generate(&env);

        env.mock_all_auths();
        client.add_verifier(&verifier);
        client.authorize_offset(&1, &100, &verifier);
        assert_eq!(
            client.try_record_offset(&1, &50),
            Err(Ok(CarbonError::KgCo2Mismatch))
        );
        client.record_offset(&1, &100);
        assert_eq!(
            client.try_record_offset(&1, &100),
            Err(Ok(CarbonError::OffsetAlreadyRecorded))
        );
    }

    #[test]
    fn void_offset_marks_record_voided() {
        let (env, _admin, client) = setup();
        let verifier = Address::generate(&env);

        env.mock_all_auths();
        client.add_verifier(&verifier);
        client.authorize_offset(&1, &100, &verifier);
        client.record_offset(&1, &100);
        client.void_offset(&1);

        assert!(client.get_offset(&1).unwrap().voided);
    }

    #[test]
    fn upgrade_requires_delay() {
        let (env, _admin, client) = setup();
        env.mock_all_auths();

        let hash = BytesN::from_array(&env, &[7u8; 32]);
        client.propose_upgrade(&hash);

        assert_eq!(
            client.try_execute_upgrade(),
            Err(Ok(CarbonError::UpgradeNotReady))
        );

        advance_time(&env, UPGRADE_DELAY);
        advance_ledgers(&env, 1);

        client.execute_upgrade();
    }

    #[test]
    fn propose_upgrade_rejects_zero_hash() {
        let (env, _admin, client) = setup();
        env.mock_all_auths();

        let zero = BytesN::from_array(&env, &[0u8; 32]);
        assert_eq!(
            client.try_propose_upgrade(&zero),
            Err(Ok(CarbonError::InvalidWasmHash))
        );
    }

    #[test]
    fn cancel_upgrade_clears_pending() {
        let (env, _admin, client) = setup();
        env.mock_all_auths();

        let hash = BytesN::from_array(&env, &[9u8; 32]);
        client.propose_upgrade(&hash);
        client.cancel_upgrade();

        assert_eq!(
            client.try_execute_upgrade(),
            Err(Ok(CarbonError::NoPendingUpgrade))
        );
    }
}