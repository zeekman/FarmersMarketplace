#![no_std]

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, panic_with_error, symbol_short, Address,
    Env, String, Symbol,
    contract, contracterror, contractimpl, contracttype, symbol_short, Address, Env, String, Symbol,
};
use fm_math::compute_fee as fm_compute_fee;

/// Ledgers per second approximation is not needed; vesting is expressed in ledgers.
const DAY_IN_LEDGERS: u32 = 17_280;

/// TTL extension thresholds and amounts for storage entries.
const INSTANCE_TTL_THRESHOLD: u32 = DAY_IN_LEDGERS;
const INSTANCE_TTL_EXTEND: u32 = DAY_IN_LEDGERS * 30;
const PERSISTENT_TTL_THRESHOLD: u32 = DAY_IN_LEDGERS;
const PERSISTENT_TTL_EXTEND: u32 = DAY_IN_LEDGERS * 30;
const TEMPORARY_TTL_THRESHOLD: u32 = DAY_IN_LEDGERS;
const TEMPORARY_TTL_EXTEND: u32 = DAY_IN_LEDGERS * 30;
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum TokenError {
    NotInitialized = 1,
    AlreadyInitialized = 2,
    InvalidAmount = 3,
    InsufficientBalance = 4,
    InsufficientAllowance = 5,
    AllowanceExpired = 6,
    Overflow = 7,
    InvalidVesting = 8,
    VestingAlreadySet = 9,
    Unauthorized = 10,
    // NEXT_CODE: 11
pub enum RewardError {
    InvalidAmount = 1,
    Overflow = 2,
    InsufficientBalance = 3,
    InsufficientAllowance = 4,
}

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    TotalSupply,
}

#[contracttype]
#[derive(Clone)]
pub struct AllowanceData {
    pub amount: i128,
    pub expiration_ledger: u32,
}

#[contracttype]
#[derive(Clone)]
pub struct VestingSchedule {
    pub total: i128,
    pub claimed: i128,
    pub start_ledger: u32,
    pub cliff_ledger: u32,
    pub end_ledger: u32,
}

#[contracttype]
#[derive(Clone)]
pub struct TokenConfig {
    pub name: String,
    pub symbol: String,
    pub decimals: u32,
    pub admin: Address,
    pub fee_bps: u32,
    pub fee_recipient: Address,
}

fn extend_instance_ttl(e: &Env) {
    e.storage()
        .instance()
        .extend_ttl(INSTANCE_TTL_THRESHOLD, INSTANCE_TTL_EXTEND);
}

fn extend_balance_ttl(e: &Env, id: &Address) {
    e.storage()
        .persistent()
        .extend_ttl(&id.clone(), PERSISTENT_TTL_THRESHOLD, PERSISTENT_TTL_EXTEND);
}

fn extend_vesting_ttl(e: &Env, id: &Address) {
    e.storage().persistent().extend_ttl(
        &(symbol_short!("VEST"), id.clone()),
        PERSISTENT_TTL_THRESHOLD,
        PERSISTENT_TTL_EXTEND,
    );
}

fn extend_allowance_ttl(e: &Env, from: &Address, spender: &Address, expiration_ledger: u32) {
    let key = (from.clone(), spender.clone());
    let ttl = if expiration_ledger > e.ledger().sequence() {
        expiration_ledger - e.ledger().sequence()
    } else {
        TEMPORARY_TTL_EXTEND
    };
    let threshold = if ttl > TEMPORARY_TTL_THRESHOLD {
        TEMPORARY_TTL_THRESHOLD
    } else {
        0
    };
    e.storage().temporary().extend_ttl(&key, threshold, ttl);
}

fn get_config(e: &Env) -> TokenConfig {
    e.storage()
        .instance()
        .get(&symbol_short!("CONFIG"))
        .unwrap_or_else(|| panic_with_error!(e, TokenError::NotInitialized))
}

fn read_balance(e: &Env, id: &Address) -> i128 {
    let key = id.clone();
    let balance = e.storage().persistent().get(&key).unwrap_or(0);
    if e.storage().persistent().has(&key) {
        extend_balance_ttl(e, id);
    }
    balance
}

fn read_total_supply(e: &Env) -> i128 {
    e.storage()
        .instance()
        .get(&DataKey::TotalSupply)
        .unwrap_or(0)
}

fn write_total_supply(e: &Env, amount: i128) {
    e.storage().instance().set(&DataKey::TotalSupply, &amount);
}

fn write_balance(e: &Env, id: &Address, amount: i128) {
    let key = id.clone();
    e.storage().persistent().set(&key, &amount);
    extend_balance_ttl(e, id);
}

fn read_allowance(e: &Env, from: &Address, spender: &Address) -> AllowanceData {
    let key = (from.clone(), spender.clone());
    let data = e
        .storage()
        .temporary()
        .get(&key)
        .unwrap_or(AllowanceData {
            amount: 0,
            expiration_ledger: 0,
        });
    if e.storage().temporary().has(&key) {
        extend_allowance_ttl(e, from, spender, data.expiration_ledger);
    }
    data
}

fn write_allowance(e: &Env, from: &Address, spender: &Address, data: &AllowanceData) {
    let key = (from.clone(), spender.clone());
    e.storage().temporary().set(&key, data);
    extend_allowance_ttl(e, from, spender, data.expiration_ledger);
}

fn read_vesting(e: &Env, id: &Address) -> Option<VestingSchedule> {
    let key = (symbol_short!("VEST"), id.clone());
    let schedule = e.storage().persistent().get(&key);
    if schedule.is_some() {
        extend_vesting_ttl(e, id);
    }
    schedule
}

fn write_vesting(e: &Env, id: &Address, schedule: &VestingSchedule) {
    let key = (symbol_short!("VEST"), id.clone());
    e.storage().persistent().set(&key, schedule);
    extend_vesting_ttl(e, id);
}

fn vested_amount(schedule: &VestingSchedule, ledger: u32) -> i128 {
    if ledger < schedule.cliff_ledger {
        return 0;
    }
    if ledger >= schedule.end_ledger {
        return schedule.total;
    }
    if ledger <= schedule.start_ledger {
        return 0;
    }
    let elapsed = (ledger - schedule.start_ledger) as i128;
    let duration = (schedule.end_ledger - schedule.start_ledger) as i128;
    schedule.total * elapsed / duration
}

/// Model (a): vesting locks part of the regular balance.
/// `locked` is the portion of `total` that has not yet vested at `ledger`.
fn locked_amount(e: &Env, id: &Address) -> i128 {
    match read_vesting(e, id) {
        Some(schedule) => {
            let vested = vested_amount(&schedule, e.ledger().sequence());
            let locked = schedule.total - vested;
            if locked < 0 {
                0
            } else {
                locked
            }
        }
        None => 0,
    }
}

fn check_unlocked(e: &Env, id: &Address, balance: i128, amount: i128) {
    let locked = locked_amount(e, id);
    if balance - amount < locked {
        panic!("insufficient unlocked balance");
    }
}

fn validate_vesting(total: i128, start_ledger: u32, cliff_ledger: u32, end_ledger: u32) -> bool {
    total > 0
        && start_ledger <= cliff_ledger
        && cliff_ledger <= end_ledger
        && start_ledger < end_ledger
}

#[contract]
pub struct RewardToken;

#[contractimpl]
impl RewardToken {
    pub fn initialize(
        e: Env,
        admin: Address,
        name: String,
        symbol: String,
        decimals: u32,
        fee_bps: u32,
        fee_recipient: Address,
    ) -> Result<(), TokenError> {
        if e.storage().instance().has(&symbol_short!("CONFIG")) {
            return Err(TokenError::AlreadyInitialized);
        }
        let config = TokenConfig {
            name,
            symbol,
            decimals,
            admin,
            fee_bps,
            fee_recipient,
        };
        e.storage().instance().set(&symbol_short!("CONFIG"), &config);
        extend_instance_ttl(&e);
        Ok(())
    }

    // ---- SEP-41 metadata ----

    pub fn name(e: Env) -> String {
        get_config(&e).name
    }

    pub fn symbol(e: Env) -> String {
        get_config(&e).symbol
    }

    pub fn decimals(e: Env) -> u32 {
        get_config(&e).decimals
    }

    pub fn balance(e: Env, id: Address) -> i128 {
        read_balance(&e, &id)
    }

    pub fn total_supply(e: Env) -> i128 {
        read_total_supply(&e)
    }

    pub fn allowance(e: Env, from: Address, spender: Address) -> i128 {
        let data = read_allowance(&e, &from, &spender);
        if data.expiration_ledger != 0 && data.expiration_ledger < e.ledger().sequence() {
            return 0;
        }
        data.amount
    }

    // ---- SEP-41 approve ----

    pub fn approve(e: Env, from: Address, spender: Address, amount: i128, expiration_ledger: u32) {
        from.require_auth();
        if amount > 0 && expiration_ledger < e.ledger().sequence() {
            panic_with_error!(&e, TokenError::AllowanceExpired);
        }
        let data = AllowanceData {
            amount,
            expiration_ledger,
        };
        write_allowance(&e, &from, &spender, &data);
        extend_instance_ttl(&e);
        e.events()
            .publish((symbol_short!("approve"), from, spender), amount);
    }

    // ---- SEP-41 transfer ----

    pub fn transfer(e: Env, from: Address, to: Address, amount: i128) {
        from.require_auth();
        Self::do_transfer(&e, &from, &to, amount);
        extend_instance_ttl(&e);
        if let Err(err) = Self::do_transfer(&e, &from, &to, amount) {
            panic_with_error!(&e, err);
        }
    }

    pub fn transfer_from(e: Env, spender: Address, from: Address, to: Address, amount: i128) {
        spender.require_auth();
        let mut data = read_allowance(&e, &from, &spender);
        if data.expiration_ledger != 0 && data.expiration_ledger < e.ledger().sequence() {
            data.amount = 0;
        }
        if data.amount < amount {
            panic_with_error!(&e, TokenError::InsufficientAllowance);
        }
        data.amount -= amount;
        write_allowance(&e, &from, &spender, &data);
        Self::do_transfer(&e, &from, &to, amount);
        extend_instance_ttl(&e);
        if let Err(err) = Self::do_transfer(&e, &from, &to, amount) {
            panic_with_error!(&e, err);
        }
    }

    // ---- SEP-41 burn ----

    pub fn burn(e: Env, from: Address, amount: i128) {
        from.require_auth();
        Self::do_burn(&e, &from, amount);
        extend_instance_ttl(&e);
        if let Err(err) = Self::do_burn(&e, &from, amount) {
            panic_with_error!(&e, err);
        }
    }

    pub fn burn_from(e: Env, spender: Address, from: Address, amount: i128) {
        spender.require_auth();
        let mut data = read_allowance(&e, &from, &spender);
        if data.expiration_ledger != 0 && data.expiration_ledger < e.ledger().sequence() {
            data.amount = 0;
        }
        if data.amount < amount {
            panic_with_error!(&e, TokenError::InsufficientAllowance);
        }
        data.amount -= amount;
        write_allowance(&e, &from, &spender, &data);
        Self::do_burn(&e, &from, amount);
        extend_instance_ttl(&e);
        if let Err(err) = Self::do_burn(&e, &from, amount) {
            panic_with_error!(&e, err);
        }
    }

    // ---- admin mint ----

    pub fn mint(e: Env, to: Address, amount: i128) -> Result<(), TokenError> {
        let config = get_config(&e);
        config.admin.require_auth();
        if amount < 0 {
            return Err(TokenError::InvalidAmount);
        }
        let balance = read_balance(&e, &to);
        let new_balance = balance
            .checked_add(amount)
            .ok_or(TokenError::Overflow)?;
        write_balance(&e, &to, new_balance);
    pub fn mint(e: Env, to: Address, amount: i128) -> Result<(), RewardError> {
        let config = get_config(&e);
        config.admin.require_auth();
        if amount <= 0 {
            return Err(RewardError::InvalidAmount);
        }
        let balance = read_balance(&e, &to);
        write_balance(&e, &to, balance + amount);
        extend_instance_ttl(&e);
        let new_balance = balance.checked_add(amount).ok_or(RewardError::Overflow)?;
        let supply = read_total_supply(&e);
        let new_supply = supply.checked_add(amount).ok_or(RewardError::Overflow)?;
        write_balance(&e, &to, new_balance);
        write_total_supply(&e, new_supply);
        e.events()
            .publish((symbol_short!("mint"), config.admin, to), amount);
        Ok(())
    }

    // ---- vesting ----

    /// Sets a vesting schedule for `account`.
    ///
    /// The schedule is rejected with `TokenError::InvalidVesting` unless
    /// `total > 0`, `start_ledger <= cliff_ledger <= end_ledger` and
    /// `start_ledger < end_ledger`.
    ///
    /// If a schedule already exists for `account`, it is rejected with
    /// `TokenError::VestingAlreadySet` unless `replace` is `true`. When
    /// replacing, the existing `claimed` progress is preserved.
    pub fn set_vesting(
        e: Env,
        account: Address,
        total: i128,
        start_ledger: u32,
        cliff_ledger: u32,
        end_ledger: u32,
        replace: bool,
    ) -> Result<(), TokenError> {
        let config = get_config(&e);
        config.admin.require_auth();
        if !validate_vesting(total, start_ledger, cliff_ledger, end_ledger) {
            return Err(TokenError::InvalidVesting);
        }
        let existing = read_vesting(&e, &account);
        if existing.is_some() && !replace {
            return Err(TokenError::VestingAlreadySet);
        }
        let claimed = existing.map(|s| s.claimed).unwrap_or(0);
        let schedule = VestingSchedule {
            total,
            claimed,
            start_ledger,
            cliff_ledger,
            end_ledger,
        };
        write_vesting(&e, &account, &schedule);
        extend_instance_ttl(&e);
        e.storage()
            .persistent()
            .set(&(symbol_short!("VEST"), account.clone()), &schedule);
        e.events().publish(
            (symbol_short!("vest_set"), account),
            (total, claimed, start_ledger, cliff_ledger, end_ledger),
        );
        Ok(())
    }

    /// Model (a): vesting locks part of the regular balance rather than minting
    /// tokens on claim, so `claimed` is unused and `vested_balance` reports the
    /// amount of the schedule that has vested (and is therefore unlocked) at the
    /// current ledger.
    pub fn vested_balance(e: Env, account: Address) -> i128 {
        match read_vesting(&e, &account) {
            Some(schedule) => vested_amount(&schedule, e.ledger().sequence()),
            None => 0,
        }
    }

    // ---- internal helpers ----

    fn do_transfer(e: &Env, from: &Address, to: &Address, amount: i128) -> Result<(), TokenError> {
        if amount < 0 {
            return Err(TokenError::InvalidAmount);
        }
        let from_balance = read_balance(e, from);
        if from_balance < amount {
            return Err(TokenError::InsufficientBalance);
        }
        check_unlocked(e, from, from_balance, amount);
        let config = get_config(e);
        let fee = fm_compute_fee(amount, config.fee_bps).map_err(|_| TokenError::Overflow)?;
        let net = amount - fee;

        write_balance(e, from, from_balance - amount);
        let to_balance = read_balance(e, to);
        let new_to_balance = to_balance.checked_add(net).ok_or(TokenError::Overflow)?;
        write_balance(e, to, new_to_balance);
        if fee > 0 {
            let fee_balance = read_balance(e, &config.fee_recipient);
            let new_fee_balance = fee_balance.checked_add(fee).ok_or(TokenError::Overflow)?;
        let new_to_balance = to_balance
            .checked_add(net)
            .expect("balance overflow");
        write_balance(e, to, new_to_balance);
        if fee > 0 {
            let fee_balance = read_balance(e, &config.fee_recipient);
            let new_fee_balance = fee_balance.checked_add(fee).expect("balance overflow");
            write_balance(e, &config.fee_recipient, new_fee_balance);
        }

        // Emit the net amount credited to the recipient so that replaying
        // transfer events reproduces balances exactly.
        e.events()
            .publish((symbol_short!("transfer"), from.clone(), to.clone()), amount);
        Ok(())
            .publish((symbol_short!("transfer"), from.clone(), to.clone()), net);
        if fee > 0 {
            e.events().publish(
                (symbol_short!("transfer"), from.clone(), config.fee_recipient.clone()),
                fee,
            );
        }
    }

    fn do_burn(e: &Env, from: &Address, amount: i128) -> Result<(), TokenError> {
        if amount < 0 {
            return Err(TokenError::InvalidAmount);
        }
        let balance = read_balance(e, from);
        if balance < amount {
            return Err(TokenError::InsufficientBalance);
        }
        check_unlocked(e, from, balance, amount);
        write_balance(e, from, balance - amount);
        let supply = read_total_supply(e);
        let new_supply = supply.checked_sub(amount).expect("supply underflow");
        write_total_supply(e, new_supply);
        e.events()
            .publish((symbol_short!("burn"), from.clone()), amount);
        Ok(())
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::testutils::Address as _;
    use soroban_sdk::token::TokenClient;
    use soroban_sdk::{Env, String};

    fn setup(e: &Env) -> (Address, Address, Address, Address) {
        let admin = Address::generate(e);
        let user = Address::generate(e);
        let spender = Address::generate(e);
        let fee_recipient = Address::generate(e);
        let contract_id = e.register(RewardToken, ());
        let client = RewardTokenClient::new(e, &contract_id);
        client.initialize(
            &admin,
            &String::from_str(e, "Reward Token"),
            &String::from_str(e, "RWD"),
            &7u32,
            &0u32,
            &fee_recipient,
        );
        (contract_id, admin, user, spender)
    }

    #[test]
    fn sep41_compliance() {
        let e = Env::default();
        e.mock_all_auths();
        let (contract_id, admin, user, spender) = setup(&e);

        let token = TokenClient::new(&e, &contract_id);

        assert_eq!(token.name(), String::from_str(&e, "Reward Token"));
        assert_eq!(token.symbol(), String::from_str(&e, "RWD"));
        assert_eq!(token.decimals(), 7u32);

        let client = RewardTokenClient::new(&e, &contract_id);
        client.mint(&user, &1_000i128);
        assert_eq!(token.balance(&user), 1_000i128);

        token.transfer(&user, &spender, &100i128);
        assert_eq!(token.balance(&user), 900i128);
        assert_eq!(token.balance(&spender), 100i128);

        token.approve(&user, &spender, &200i128, &(e.ledger().sequence() + 100));
        assert_eq!(token.allowance(&user, &spender), 200i128);

        token.transfer_from(&spender, &user, &spender, &50i128);
        assert_eq!(token.allowance(&user, &spender), 150i128);
        assert_eq!(token.balance(&spender), 150i128);

        token.burn(&user, &100i128);
        assert_eq!(token.balance(&user), 750i128);

        token.approve(&user, &spender, &100i128, &(e.ledger().sequence() + 100));
        token.burn_from(&spender, &user, &100i128);
        assert_eq!(token.balance(&user), 650i128);
        assert_eq!(token.allowance(&user, &spender), 0i128);

        let _ = admin;
    }

    #[test]
    fn approve_past_expiration_rejected() {
        let e = Env::default();
        e.mock_all_auths();
        let (contract_id, _admin, user, spender) = setup(&e);
        let token = TokenClient::new(&e, &contract_id);
        let res = token.try_approve(&user, &spender, &100i128, &0u32);
        assert_eq!(res, Err(Ok(TokenError::AllowanceExpired)));
    }

    #[test]
    fn initialize_twice_rejected() {
        let e = Env::default();
        e.mock_all_auths();
        let (contract_id, admin, _user, _spender) = setup(&e);
        let client = RewardTokenClient::new(&e, &contract_id);
        let fee_recipient = Address::generate(&e);
        let res = client.try_initialize(
            &admin,
            &String::from_str(&e, "Reward Token"),
            &String::from_str(&e, "RWD"),
            &7u32,
            &0u32,
            &fee_recipient,
        );
        assert_eq!(res, Err(Ok(TokenError::AlreadyInitialized)));
    }

    #[test]
    fn transfer_negative_amount_rejected() {
        let e = Env::default();
        e.mock_all_auths();
        let (contract_id, _admin, user, spender) = setup(&e);
        let client = RewardTokenClient::new(&e, &contract_id);
        client.mint(&user, &1_000i128);
        let res = client.try_transfer(&user, &spender, &-1i128);
        assert_eq!(res, Err(Ok(TokenError::InvalidAmount)));
    }

    #[test]
    fn transfer_insufficient_balance_rejected() {
        let e = Env::default();
        e.mock_all_auths();
        let (contract_id, _admin, user, spender) = setup(&e);
        let client = RewardTokenClient::new(&e, &contract_id);
        client.mint(&user, &10i128);
        let res = client.try_transfer(&user, &spender, &11i128);
        assert_eq!(res, Err(Ok(TokenError::InsufficientBalance)));
    }

    #[test]
    fn transfer_from_insufficient_allowance_rejected() {
        let e = Env::default();
        e.mock_all_auths();
        let (contract_id, _admin, user, spender) = setup(&e);
        let client = RewardTokenClient::new(&e, &contract_id);
        client.mint(&user, &1_000i128);
        client.approve(&user, &spender, &10i128, &(e.ledger().sequence() + 100));
        let res = client.try_transfer_from(&spender, &user, &spender, &11i128);
        assert_eq!(res, Err(Ok(TokenError::InsufficientAllowance)));
    }

    #[test]
    fn burn_negative_amount_rejected() {
        let e = Env::default();
        e.mock_all_auths();
        let (contract_id, _admin, user, _spender) = setup(&e);
        let client = RewardTokenClient::new(&e, &contract_id);
        client.mint(&user, &100i128);
        let res = client.try_burn(&user, &-1i128);
        assert_eq!(res, Err(Ok(TokenError::InvalidAmount)));
    }

    #[test]
    fn burn_insufficient_balance_rejected() {
        let e = Env::default();
        e.mock_all_auths();
        let (contract_id, _admin, user, _spender) = setup(&e);
        let client = RewardTokenClient::new(&e, &contract_id);
        client.mint(&user, &10i128);
        let res = client.try_burn(&user, &11i128);
        assert_eq!(res, Err(Ok(TokenError::InsufficientBalance)));
    }

    #[test]
    fn burn_from_insufficient_allowance_rejected() {
        let e = Env::default();
        e.mock_all_auths();
        let (contract_id, _admin, user, spender) = setup(&e);
        let client = RewardTokenClient::new(&e, &contract_id);
        client.mint(&user, &100i128);
        client.approve(&user, &spender, &10i128, &(e.ledger().sequence() + 100));
        let res = client.try_burn_from(&spender, &user, &11i128);
        assert_eq!(res, Err(Ok(TokenError::InsufficientAllowance)));
    }

    #[test]
    fn mint_negative_amount_rejected() {
        let e = Env::default();
        e.mock_all_auths();
        let (contract_id, _admin, user, _spender) = setup(&e);
        let client = RewardTokenClient::new(&e, &contract_id);
        let res = client.try_mint(&user, &-1i128);
        assert_eq!(res, Err(Ok(TokenError::InvalidAmount)));
    }

    #[test]
    fn set_vesting_valid_schedule() {
        let e = Env::default();
        e.mock_all_auths();
        let (contract_id, _admin, user, _spender) = setup(&e);
        let client = RewardTokenClient::new(&e, &contract_id);
        let res = client.try_set_vesting(&user, &1_000i128, &10u32, &20u32, &100u32, &false);
        assert_eq!(res, Ok(Ok(())));
    }

    #[test]
    fn set_vesting_rejects_non_positive_total() {
        let e = Env::default();
        e.mock_all_auths();
        let (contract_id, _admin, user, _spender) = setup(&e);
        let client = RewardTokenClient::new(&e, &contract_id);
        let res = client.try_set_vesting(&user, &0i128, &10u32, &20u32, &100u32, &false);
        assert_eq!(res, Err(Ok(TokenError::InvalidVesting)));
        let res = client.try_set_vesting(&user, &-5i128, &10u32, &20u32, &100u32, &false);
        assert_eq!(res, Err(Ok(TokenError::InvalidVesting)));
    }

    #[test]
    fn set_vesting_rejects_cliff_before_start() {
        let e = Env::default();
        e.mock_all_auths();
        let (contract_id, _admin, user, _spender) = setup(&e);
        let client = RewardTokenClient::new(&e, &contract_id);
        let res = client.try_set_vesting(&user, &1_000i128, &20u32, &10u32, &100u32, &false);
        assert_eq!(res, Err(Ok(TokenError::InvalidVesting)));
    }

    #[test]
    fn set_vesting_rejects_end_before_cliff() {
        let e = Env::default();
        e.mock_all_auths();
        let (contract_id, _admin, user, _spender) = setup(&e);
        let client = RewardTokenClient::new(&e, &contract_id);
        let res = client.try_set_vesting(&user, &1_000i128, &10u32, &100u32, &50u32, &false);
        assert_eq!(res, Err(Ok(TokenError::InvalidVesting)));
    }

    #[test]
    fn set_vesting_rejects_zero_duration() {
        let e = Env::default();
        e.mock_all_auths();
        let (contract_id, _admin, user, _spender) = setup(&e);
        let client = RewardTokenClient::new(&e, &contract_id);
        let res = client.try_set_vesting(&user, &1_000i128, &10u32, &10u32, &10u32, &false);
        assert_eq!(res, Err(Ok(TokenError::InvalidVesting)));
    }

    #[test]
    fn set_vesting_rejects_overwrite_without_replace() {
        let e = Env::default();
        e.mock_all_auths();
        let (contract_id, _admin, user, _spender) = setup(&e);
        let client = RewardTokenClient::new(&e, &contract_id);
        client.set_vesting(&user, &1_000i128, &10u32, &20u32, &100u32, &false);
        let res = client.try_set_vesting(&user, &2_000i128, &10u32, &20u32, &200u32, &false);
        assert_eq!(res, Err(Ok(TokenError::VestingAlreadySet)));
    }

    #[test]
    fn set_vesting_replace_preserves_claimed() {
        let e = Env::default();
        e.mock_all_auths();
        let (contract_id, _admin, user, _spender) = setup(&e);
        let client = RewardTokenClient::new(&e, &contract_id);
        client.set_vesting(&user, &1_000i128, &10u32, &20u32, &100u32, &false);
        // Simulate claimed progress directly in storage.
        let key = (symbol_short!("VEST"), user.clone());
        let mut schedule: VestingSchedule = e
            .as_contract(&contract_id, || e.storage().persistent().get(&key).unwrap());
        schedule.claimed = 250;
        e.as_contract(&contract_id, || {
            e.storage().persistent().set(&key, &schedule);
        });

        let res = client.try_set_vesting(&user, &2_000i128, &10u32, &20u32, &200u32, &true);
        assert_eq!(res, Ok(Ok(())));

        let updated: VestingSchedule = e
            .as_contract(&contract_id, || e.storage().persistent().get(&key).unwrap());
        assert_eq!(updated.total, 2_000);
        assert_eq!(updated.claimed, 250);
        assert_eq!(updated.end_ledger, 200);
    }

    #[test]
    fn mint_zero_rejected() {
        let e = Env::default();
        e.mock_all_auths();
        let (contract_id, _admin, user, _spender) = setup(&e);
        let client = RewardTokenClient::new(&e, &contract_id);
        let res = client.try_mint(&user, &0i128);
        assert_eq!(res, Err(Ok(RewardError::InvalidAmount)));
        assert_eq!(client.balance(&user), 0);
        assert_eq!(client.total_supply(), 0);
    }

    #[test]
    fn mint_negative_rejected() {
        let e = Env::default();
        e.mock_all_auths();
        let (contract_id, _admin, user, _spender) = setup(&e);
        let client = RewardTokenClient::new(&e, &contract_id);
        let res = client.try_mint(&user, &-1i128);
        assert_eq!(res, Err(Ok(RewardError::InvalidAmount)));
        assert_eq!(client.balance(&user), 0);
        assert_eq!(client.total_supply(), 0);
    }

    #[test]
    fn mint_overflow_returns_typed_error() {
        let e = Env::default();
        e.mock_all_auths();
        let (contract_id, _admin, user, _spender) = setup(&e);
        let client = RewardTokenClient::new(&e, &contract_id);
        client.mint(&user, &i128::MAX);
        assert_eq!(client.balance(&user), i128::MAX);
        assert_eq!(client.total_supply(), i128::MAX);
        let res = client.try_mint(&user, &1i128);
        assert_eq!(res, Err(Ok(RewardError::Overflow)));
        assert_eq!(client.balance(&user), i128::MAX);
    }

    #[test]
    fn total_supply_tracks_mint_burn_and_fees() {
        let e = Env::default();
        e.mock_all_auths();
        let admin = Address::generate(&e);
        let user = Address::generate(&e);
        let other = Address::generate(&e);
        let fee_recipient = Address::generate(&e);
        let contract_id = e.register(RewardToken, ());
        let client = RewardTokenClient::new(&e, &contract_id);
        client.initialize(
            &admin,
            &String::from_str(&e, "Reward Token"),
            &String::from_str(&e, "RWD"),
            &7u32,
            &100u32, // 1% fee
            &fee_recipient,
        );

        client.mint(&user, &10_000i128);
        assert_eq!(client.total_supply(), 10_000i128);

        client.transfer(&user, &other, &1_000i128);
        // Fee moves value between accounts; supply is unchanged.
        assert_eq!(client.total_supply(), 10_000i128);
        assert_eq!(client.balance(&user), 9_000i128);
        assert_eq!(client.balance(&other), 990i128);
        assert_eq!(client.balance(&fee_recipient), 10i128);

        client.burn(&user, &500i128);
        assert_eq!(client.total_supply(), 9_500i128);
    }

    #[test]
    fn supply_equals_sum_of_balances_after_random_ops() {
        let e = Env::default();
        e.mock_all_auths();
        let admin = Address::generate(&e);
        let a = Address::generate(&e);
        let b = Address::generate(&e);
        let c = Address::generate(&e);
        let fee_recipient = Address::generate(&e);
        let contract_id = e.register(RewardToken, ());
        let client = RewardTokenClient::new(&e, &contract_id);
        client.initialize(
            &admin,
            &String::from_str(&e, "Reward Token"),
            &String::from_str(&e, "RWD"),
            &7u32,
            &25u32,
            &fee_recipient,
        );

        let accounts = [a.clone(), b.clone(), c.clone(), fee_recipient.clone()];
        // Deterministic pseudo-random sequence (LCG) so the test is reproducible.
        let mut seed: u64 = 0x1234_5678_9abc_def0;
        let mut next = || {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            (seed >> 33) as u32
        };

        for _ in 0..200 {
            let op = next() % 3;
            let i = (next() as usize) % accounts.len();
            let j = (next() as usize) % accounts.len();
            let amount = (next() % 1_000) as i128 + 1;
            match op {
                0 => {
                    client.mint(&accounts[i], &amount);
                }
                1 => {
                    if client.balance(&accounts[i]) >= amount {
                        client.transfer(&accounts[i], &accounts[j], &amount);
                    }
                }
                _ => {
                    if client.balance(&accounts[i]) >= amount {
                        client.burn(&accounts[i], &amount);
                    }
                }
            }
            let sum: i128 = accounts.iter().map(|acc| client.balance(acc)).sum();
            assert_eq!(sum, client.total_supply());
        }
    }

    #[test]
    fn replaying_transfer_events_reproduces_balances() {
        use soroban_sdk::testutils::Events as _;
        use soroban_sdk::{TryFromVal, Val};

        let e = Env::default();
        e.mock_all_auths();
        let admin = Address::generate(&e);
        let user = Address::generate(&e);
        let other = Address::generate(&e);
        let fee_recipient = Address::generate(&e);
        let contract_id = e.register(RewardToken, ());
        let client = RewardTokenClient::new(&e, &contract_id);
        client.initialize(
            &admin,
            &String::from_str(&e, "Reward Token"),
            &String::from_str(&e, "RWD"),
            &7u32,
            &250u32, // 2.5% fee
            &fee_recipient,
        );

        client.mint(&user, &10_000i128);
        client.transfer(&user, &other, &4_000i128);
        client.transfer(&other, &user, &1_000i128);

        // Replay transfer events from scratch.
        let mut replayed: std::collections::BTreeMap<Address, i128> = std::collections::BTreeMap::new();
        for event in e.events().all().iter() {
            let topics = event.1;
            if topics.len() != 3 {
                continue;
            }
            let tag = Symbol::try_from_val(&e, &topics.get(0).unwrap());
            if tag != Ok(symbol_short!("transfer")) {
                continue;
            }
            let from = Address::try_from_val(&e, &topics.get(1).unwrap()).unwrap();
            let to = Address::try_from_val(&e, &topics.get(2).unwrap()).unwrap();
            let amount = i128::try_from_val(&e, &event.2).unwrap();
            *replayed.entry(from).or_insert(0) -= amount;
            *replayed.entry(to).or_insert(0) += amount;
        }

        // Starting from the minted balance, replaying transfers must match.
        let mut expected: std::collections::BTreeMap<Address, i128> =
            std::collections::BTreeMap::new();
        expected.insert(user.clone(), 10_000i128);
        for (addr, delta) in replayed {
            *expected.entry(addr).or_insert(0) += delta;
        }
        for addr in [user.clone(), other.clone(), fee_recipient.clone()] {
            assert_eq!(
                client.balance(&addr),
                *expected.get(&addr).unwrap_or(&0),
                "balance mismatch for {:?}",
                addr
            );
        }
        let _ = Val::VOID;
    }

    #[test]
    fn balance_survives_ledger_advance_when_touched() {
        let e = Env::default();
        e.mock_all_auths();
        let (contract_id, _admin, user, _spender) = setup(&e);
        let client = RewardTokenClient::new(&e, &contract_id);
        client.mint(&user, &1_000i128);

        // Advance well past the persistent TTL threshold, then touch the entry.
        e.ledger().with_mut(|l| {
            l.sequence_number += PERSISTENT_TTL_THRESHOLD + 1;
        });
        assert_eq!(client.balance(&user), 1_000i128);

        // After being touched, the entry must survive another long advance.
        e.ledger().with_mut(|l| {
            l.sequence_number += PERSISTENT_TTL_THRESHOLD + 1;
        });
        assert_eq!(client.balance(&user), 1_000i128);
    }

    #[test]
    fn vesting_survives_ledger_advance_when_touched() {
        let e = Env::default();
        e.mock_all_auths();
        let (contract_id, _admin, user, _spender) = setup(&e);
        let client = RewardTokenClient::new(&e, &contract_id);
        let start = e.ledger().sequence();
        client.set_vesting(&user, &1_000i128, &start, &start, &(start + 1_000));

        e.ledger().with_mut(|l| {
            l.sequence_number += PERSISTENT_TTL_THRESHOLD + 1;
        });
        let vested = client.vested_balance(&user);
        assert!(vested > 0);

        e.ledger().with_mut(|l| {
            l.sequence_number += PERSISTENT_TTL_THRESHOLD + 1;
        });
        assert!(client.vested_balance(&user) > 0);
    }

    #[test]
    fn allowance_survives_until_expiration() {
        let e = Env::default();
        e.mock_all_auths();
        let (contract_id, _admin, user, spender) = setup(&e);
        let client = RewardTokenClient::new(&e, &contract_id);
        client.mint(&user, &1_000i128);
        let expiration = e.ledger().sequence() + TEMPORARY_TTL_EXTEND;
        client.approve(&user, &spender, &200i128, &expiration);

        e.ledger().with_mut(|l| {
            l.sequence_number += TEMPORARY_TTL_THRESHOLD + 1;
        });
        assert_eq!(client.allowance(&user, &spender), 200i128);

        e.ledger().with_mut(|l| {
            l.sequence_number = expiration + 1;
        });
        assert_eq!(client.allowance(&user, &spender), 0i128);
    }

    fn set_ledger(e: &Env, seq: u32) {
        e.ledger().with_mut(|l| {
            l.sequence_number = seq;
        });
    }

    /// Mints 1_000 to `user` and vests 400 of it from ledger 100 to 200 with a
    /// cliff at 150. Locked = 400 - vested(now); the remaining 600 is always free.
    fn setup_vesting(e: &Env) -> (Address, Address, Address) {
        let (contract_id, admin, user, spender) = setup(e);
        let client = RewardTokenClient::new(e, &contract_id);
        client.mint(&user, &1_000i128);
        client.set_vesting(&user, &400i128, &100u32, &150u32, &200u32, &false);
        (contract_id, admin, user)
    }

    #[test]
    fn vesting_before_cliff_locks_all_vested_tokens() {
        let e = Env::default();
        e.mock_all_auths();
        let (contract_id, _admin, user) = setup_vesting(&e);
        let client = RewardTokenClient::new(&e, &contract_id);
        set_ledger(&e, 120);

        assert_eq!(client.vested_balance(&user), 0i128);
        // 600 unlocked, 400 locked.
        client.transfer(&user, &Address::generate(&e), &600i128);
        assert_eq!(client.balance(&user), 400i128);
    }

    #[test]
    #[should_panic]
    fn vesting_before_cliff_transfer_rejected() {
        let e = Env::default();
        e.mock_all_auths();
        let (contract_id, _admin, user) = setup_vesting(&e);
        let client = RewardTokenClient::new(&e, &contract_id);
        set_ledger(&e, 120);
        client.transfer(&user, &Address::generate(&e), &601i128);
    }

    #[test]
    #[should_panic]
    fn vesting_before_cliff_burn_rejected() {
        let e = Env::default();
        e.mock_all_auths();
        let (contract_id, _admin, user) = setup_vesting(&e);
        let client = RewardTokenClient::new(&e, &contract_id);
        set_ledger(&e, 120);
        client.burn(&user, &601i128);
    }

    #[test]
    fn vesting_at_cliff_unlocks_cliff_portion() {
        let e = Env::default();
        e.mock_all_auths();
        let (contract_id, _admin, user) = setup_vesting(&e);
        let client = RewardTokenClient::new(&e, &contract_id);
        set_ledger(&e, 150);

        // vested = 400 * 50 / 100 = 200, locked = 200.
        assert_eq!(client.vested_balance(&user), 200i128);
        client.transfer(&user, &Address::generate(&e), &800i128);
        assert_eq!(client.balance(&user), 200i128);
    }

    #[test]
    #[should_panic]
    fn vesting_at_cliff_transfer_rejected() {
        let e = Env::default();
        e.mock_all_auths();
        let (contract_id, _admin, user) = setup_vesting(&e);
        let client = RewardTokenClient::new(&e, &contract_id);
        set_ledger(&e, 150);
        client.transfer(&user, &Address::generate(&e), &801i128);
    }

    #[test]
    #[should_panic]
    fn vesting_at_cliff_burn_rejected() {
        let e = Env::default();
        e.mock_all_auths();
        let (contract_id, _admin, user) = setup_vesting(&e);
        let client = RewardTokenClient::new(&e, &contract_id);
        set_ledger(&e, 150);
        client.burn(&user, &801i128);
    }

    #[test]
    fn vesting_midway_unlocks_partial() {
        let e = Env::default();
        e.mock_all_auths();
        let (contract_id, _admin, user) = setup_vesting(&e);
        let client = RewardTokenClient::new(&e, &contract_id);
        set_ledger(&e, 175);

        // vested = 400 * 75 / 100 = 300, locked = 100.
        assert_eq!(client.vested_balance(&user), 300i128);
        client.transfer(&user, &Address::generate(&e), &900i128);
        assert_eq!(client.balance(&user), 100i128);
    }

    #[test]
    #[should_panic]
    fn vesting_midway_transfer_rejected() {
        let e = Env::default();
        e.mock_all_auths();
        let (contract_id, _admin, user) = setup_vesting(&e);
        let client = RewardTokenClient::new(&e, &contract_id);
        set_ledger(&e, 175);
        client.transfer(&user, &Address::generate(&e), &901i128);
    }

    #[test]
    #[should_panic]
    fn vesting_midway_burn_rejected() {
        let e = Env::default();
        e.mock_all_auths();
        let (contract_id, _admin, user) = setup_vesting(&e);
        let client = RewardTokenClient::new(&e, &contract_id);
        set_ledger(&e, 175);
        client.burn(&user, &901i128);
    }

    #[test]
    fn vesting_after_end_unlocks_everything() {
        let e = Env::default();
        e.mock_all_auths();
        let (contract_id, _admin, user) = setup_vesting(&e);
        let client = RewardTokenClient::new(&e, &contract_id);
        set_ledger(&e, 250);

        assert_eq!(client.vested_balance(&user), 400i128);
        client.transfer(&user, &Address::generate(&e), &1_000i128);
        assert_eq!(client.balance(&user), 0i128);
    }

    #[test]
    fn vesting_after_end_burn_allowed() {
        let e = Env::default();
        e.mock_all_auths();
        let (contract_id, _admin, user) = setup_vesting(&e);
        let client = RewardTokenClient::new(&e, &contract_id);
        set_ledger(&e, 250);

        client.burn(&user, &1_000i128);
        assert_eq!(client.balance(&user), 0i128);
    }

    #[test]
    fn vesting_does_not_affect_other_accounts() {
        let e = Env::default();
        e.mock_all_auths();
        let (contract_id, _admin, user) = setup_vesting(&e);
        let client = RewardTokenClient::new(&e, &contract_id);
        let other = Address::generate(&e);
        client.mint(&other, &500i128);
        set_ledger(&e, 120);

        // `other` has no schedule, so its full balance is transferable.
        client.transfer(&other, &user, &500i128);
        assert_eq!(client.balance(&other), 0i128);
    }
}
