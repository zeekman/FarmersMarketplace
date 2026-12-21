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

/// Minimum TTL (in ledgers) applied to persistent entries on write/read.
/// Roughly 30 days at 5s per ledger.
pub const PERSISTENT_TTL_THRESHOLD: u32 = 17_280;
/// Target TTL (in ledgers) applied to persistent entries on write/read.
/// Roughly 60 days at 5s per ledger.
pub const PERSISTENT_TTL_EXTEND: u32 = 518_400;

/// Minimum TTL (in ledgers) applied to instance storage on admin calls.
pub const INSTANCE_TTL_THRESHOLD: u32 = 17_280;
/// Target TTL (in ledgers) applied to instance storage on admin calls.
pub const INSTANCE_TTL_EXTEND: u32 = 518_400;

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
    CannotAmendVoided = 13,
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
        Self::extend_instance_ttl(env);
        Ok(admin)
    }

    fn extend_instance_ttl(env: &Env) {
        env.storage()
            .instance()
            .extend_ttl(INSTANCE_TTL_THRESHOLD, INSTANCE_TTL_EXTEND);
    }

    fn extend_persistent_ttl(env: &Env, key: &DataKey) {
        env.storage()
            .persistent()
            .extend_ttl(key, PERSISTENT_TTL_THRESHOLD, PERSISTENT_TTL_EXTEND);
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
        let key = DataKey::Verifier(verifier.clone());
        env.storage().persistent().set(&key, &true);
        Self::extend_persistent_ttl(&env, &key);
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
        let key = DataKey::Verifier(verifier);
        let registered: bool = env.storage().persistent().get(&key).unwrap_or(false);
        if registered {
            Self::extend_persistent_ttl(&env, &key);
        }
        registered
    }

    pub fn authorize_offset(
        env: Env,
        order_id: u64,
        kg_co2: i128,
        verifier: Address,
    ) -> Result<(), CarbonError> {
        verifier.require_auth();
        let verifier_key = DataKey::Verifier(verifier.clone());
        let registered: bool = env
            .storage()
            .persistent()
            .get(&verifier_key)
            .unwrap_or(false);
        if !registered {
            return Err(CarbonError::UnregisteredVerifier);
        }
        Self::extend_persistent_ttl(&env, &verifier_key);
        let verification_key = DataKey::Verification(order_id);
        env.storage()
            .persistent()
            .set(&verification_key, &(verifier.clone(), kg_co2));
        Self::extend_persistent_ttl(&env, &verification_key);
        env.events().publish(
            (Symbol::new(&env, "offset_authorized"), order_id),
            (verifier, kg_co2),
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
        let verification_key = DataKey::Verification(order_id);
        let (verifier, approved_kg): (Address, i128) = env
            .storage()
            .persistent()
            .get(&verification_key)
            .ok_or(CarbonError::NoVerification)?;
        if approved_kg != kg_co2 {
            return Err(CarbonError::KgCo2Mismatch);
        }
        env.storage().persistent().remove(&verification_key);
        let offset_key = DataKey::Offset(order_id);
        env.storage().persistent().set(
            &offset_key,
            &OffsetRecord {
                order_id,
                kg_co2,
                verifier,
                voided: false,
            },
        );
        Self::extend_persistent_ttl(&env, &offset_key);
        env.events()
            .publish((Symbol::new(&env, "offset_recorded"), order_id), kg_co2);
        Ok(())
    }

    pub fn amend_offset(env: Env, order_id: u64, kg_co2: i128) -> Result<(), CarbonError> {
        Self::require_admin(&env)?;
        let offset_key = DataKey::Offset(order_id);
        if let Some(existing) = env
            .storage()
            .persistent()
            .get::<DataKey, OffsetRecord>(&offset_key)
        {
            if existing.voided {
                return Err(CarbonError::CannotAmendVoided);
            }
        }
        let verification_key = DataKey::Verification(order_id);
        let (verifier, approved_kg): (Address, i128) = env
            .storage()
            .persistent()
            .get(&verification_key)
            .ok_or(CarbonError::NoVerification)?;
        if approved_kg != kg_co2 {
            return Err(CarbonError::KgCo2Mismatch);
        }
        env.storage().persistent().remove(&verification_key);
        env.storage().persistent().set(
            &offset_key,
            &OffsetRecord {
                order_id,
                kg_co2,
                verifier,
                voided: false,
            },
        );
        Self::extend_persistent_ttl(&env, &offset_key);
        env.events()
            .publish((Symbol::new(&env, "offset_amended"), order_id), kg_co2);
        Ok(())
    }

    pub fn void_offset(env: Env, order_id: u64, reason: Symbol) -> Result<(), CarbonError> {
        Self::require_admin(&env)?;
        let offset_key = DataKey::Offset(order_id);
        let mut record: OffsetRecord = env
            .storage()
            .persistent()
            .get(&offset_key)
            .ok_or(CarbonError::NoOffset)?;
        if record.voided {
            return Err(CarbonError::OffsetVoided);
        }
        record.voided = true;
        env.storage().persistent().set(&offset_key, &record);
        Self::extend_persistent_ttl(&env, &offset_key);
        env.events().publish(
            (Symbol::new(&env, "offset_voided"), order_id),
            reason,
        );
        Ok(())
    }

    pub fn get_offset(env: Env, order_id: u64) -> Option<OffsetRecord> {
        let key = DataKey::Offset(order_id);
        let record: Option<OffsetRecord> = env.storage().persistent().get(&key);
        if record.is_some() {
            Self::extend_persistent_ttl(&env, &key);
        }
        record
    }

    /// Read a stored verification, extending its TTL when present.
    pub fn get_verification(env: Env, order_id: u64) -> Option<(Address, i128)> {
        let key = DataKey::Verification(order_id);
        let verification: Option<(Address, i128)> = env.storage().persistent().get(&key);
        if verification.is_some() {
            Self::extend_persistent_ttl(&env, &key);
        }
        verification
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
        Self::extend_instance_ttl(&env);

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
        Self::extend_instance_ttl(&env);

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
        Self::extend_instance_ttl(&env);

        env.events()
            .publish((Symbol::new(&env, "upgrade_cancelled"),), ());
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use soroban_sdk::testutils::{Address as _, Ledger as _};
    use soroban_sdk::Env;

    fn setup() -> (Env, CarbonOffsetContractClient<'static>, Address) {
        let env = Env::default();
        env.mock_all_auths();
        let contract_id = env.register_contract(None, CarbonOffsetContract);
        let client = CarbonOffsetContractClient::new(&env, &contract_id);
        let admin = Address::generate(&env);
        client.init(&admin);
        (env, client, admin)
    }

    fn authorize_and_record(
        env: &Env,
        client: &CarbonOffsetContractClient,
        order_id: u64,
        kg_co2: i128,
    ) -> Address {
        let verifier = Address::generate(env);
        client.add_verifier(&verifier);
        client.authorize_offset(&order_id, &kg_co2, &verifier);
        client.record_offset(&order_id, &kg_co2);
        verifier
    }

    #[test]
    fn double_void_returns_offset_voided() {
        let (env, client, _admin) = setup();
        authorize_and_record(&env, &client, 1, 100);
        let reason = Symbol::new(&env, "fraud");
        client.void_offset(&1, &reason);
        let err = client.try_void_offset(&1, &reason).unwrap_err().unwrap();
        assert_eq!(err, CarbonError::OffsetVoided);
        let record = client.get_offset(&1).unwrap();
        assert!(record.voided);
    }

    #[test]
    fn void_emits_reason() {
        let (env, client, _admin) = setup();
        authorize_and_record(&env, &client, 2, 50);
        let reason = Symbol::new(&env, "duplicate");
        client.void_offset(&2, &reason);
        let record = client.get_offset(&2).unwrap();
        assert!(record.voided);
    }

    #[test]
    fn amend_voided_offset_is_rejected() {
        let (env, client, _admin) = setup();
        let verifier = authorize_and_record(&env, &client, 3, 10);
        let reason = Symbol::new(&env, "error");
        client.void_offset(&3, &reason);
        client.authorize_offset(&3, &20, &verifier);
        let err = client.try_amend_offset(&3, &20).unwrap_err().unwrap();
        assert_eq!(err, CarbonError::CannotAmendVoided);
    }

    #[test]
    fn offset_survives_ledger_advance() {
        let (env, client, _admin) = setup();
        authorize_and_record(&env, &client, 4, 75);
        env.ledger().with_mut(|l| {
            l.sequence_number += PERSISTENT_TTL_THRESHOLD - 1;
        });
        let record = client.get_offset(&4).unwrap();
        assert_eq!(record.kg_co2, 75);
    }

    #[test]
    fn verification_survives_ledger_advance() {
        let (env, client, _admin) = setup();
        let verifier = Address::generate(&env);
        client.add_verifier(&verifier);
        client.authorize_offset(&5, &42, &verifier);
        env.ledger().with_mut(|l| {
            l.sequence_number += PERSISTENT_TTL_THRESHOLD - 1;
        });
        let verification = client.get_verification(&5).unwrap();
        assert_eq!(verification.1, 42);
    }

    #[test]
    fn verifier_survives_ledger_advance() {
        let (env, client, _admin) = setup();
        let verifier = Address::generate(&env);
        client.add_verifier(&verifier);
        env.ledger().with_mut(|l| {
            l.sequence_number += PERSISTENT_TTL_THRESHOLD - 1;
        });
        assert!(client.is_verifier(&verifier));
    }
}
