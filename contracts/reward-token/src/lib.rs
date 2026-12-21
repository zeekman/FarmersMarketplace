#![no_std]

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, panic_with_error, symbol_short, Address,
    Env, String, Symbol,
};
use fm_math::compute_fee as fm_compute_fee;

/// Ledgers per second approximation is not needed; vesting is expressed in ledgers.
const DAY_IN_LEDGERS: u32 = 17_280;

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

fn get_config(e: &Env) -> TokenConfig {
    e.storage()
        .instance()
        .get(&symbol_short!("CONFIG"))
        .unwrap_or_else(|| panic_with_error!(e, TokenError::NotInitialized))
}

fn read_balance(e: &Env, id: &Address) -> i128 {
    e.storage().persistent().get(&id.clone()).unwrap_or(0)
}

fn write_balance(e: &Env, id: &Address, amount: i128) {
    e.storage().persistent().set(&id.clone(), &amount);
}

fn read_allowance(e: &Env, from: &Address, spender: &Address) -> AllowanceData {
    let key = (from.clone(), spender.clone());
    e.storage()
        .persistent()
        .get(&key)
        .unwrap_or(AllowanceData {
            amount: 0,
            expiration_ledger: 0,
        })
}

fn write_allowance(e: &Env, from: &Address, spender: &Address, data: &AllowanceData) {
    let key = (from.clone(), spender.clone());
    e.storage().persistent().set(&key, data);
}

fn read_vesting(e: &Env, id: &Address) -> Option<VestingSchedule> {
    e.storage().persistent().get(&(symbol_short!("VEST"), id.clone()))
}

fn vested_amount(schedule: &VestingSchedule, ledger: u32) -> i128 {
    if ledger < schedule.cliff_ledger {
        return 0;
    }
    if ledger >= schedule.end_ledger {
        return schedule.total;
    }
    let elapsed = (ledger - schedule.start_ledger) as i128;
    let duration = (schedule.end_ledger - schedule.start_ledger) as i128;
    schedule.total * elapsed / duration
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
        e.events()
            .publish((symbol_short!("approve"), from, spender), amount);
    }

    // ---- SEP-41 transfer ----

    pub fn transfer(e: Env, from: Address, to: Address, amount: i128) {
        from.require_auth();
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
        if let Err(err) = Self::do_transfer(&e, &from, &to, amount) {
            panic_with_error!(&e, err);
        }
    }

    // ---- SEP-41 burn ----

    pub fn burn(e: Env, from: Address, amount: i128) {
        from.require_auth();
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
        e.storage()
            .persistent()
            .set(&(symbol_short!("VEST"), account.clone()), &schedule);
        e.events().publish(
            (symbol_short!("vest_set"), account),
            (total, claimed, start_ledger, cliff_ledger, end_ledger),
        );
        Ok(())
    }

    pub fn vested_balance(e: Env, account: Address) -> i128 {
        match read_vesting(&e, &account) {
            Some(schedule) => vested_amount(&schedule, e.ledger().sequence()) - schedule.claimed,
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
            write_balance(e, &config.fee_recipient, new_fee_balance);
        }

        e.events()
            .publish((symbol_short!("transfer"), from.clone(), to.clone()), amount);
        Ok(())
    }

    fn do_burn(e: &Env, from: &Address, amount: i128) -> Result<(), TokenError> {
        if amount < 0 {
            return Err(TokenError::InvalidAmount);
        }
        let balance = read_balance(e, from);
        if balance < amount {
            return Err(TokenError::InsufficientBalance);
        }
        write_balance(e, from, balance - amount);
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
}
