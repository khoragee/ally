#![no_std]
//! Ally vault: one contract that collects USDC for many invoices.
//!
//! Every invoice gets its own deposit address off-chain: the vault's contract
//! address plus the invoice id, encoded as a CAP-84 muxed contract address
//! (`W...`). Payers can settle an invoice in two ways:
//!
//! 1. **Plain transfer to the invoice's W-address** from any wallet that
//!    supports it (e.g. Varial >= 5.52). The token contract emits a transfer
//!    event carrying `to_muxed_id = invoice id`. The off-chain reconciler reads
//!    that event and calls [`AllyVault::record_payment`].
//! 2. **Direct call** to [`AllyVault::pay`], which pulls the funds and credits
//!    the invoice in the same transaction. No reconciler is involved.
//!
//! The reconciler is a trusted role, but it cannot credit money that never
//! arrived: total credits are capped at `balance + total sent out`.

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, token,
    Address, BytesN, Env, MuxedAddress, String,
};

/// Roughly 30 days of ledgers at ~5s each; persistent entries are bumped to this.
const LEDGERS_30_DAYS: u32 = 518_400;
const LEDGERS_15_DAYS: u32 = LEDGERS_30_DAYS / 2;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    InvalidAmount = 1,
    InvoiceNotFound = 2,
    InvoiceCancelled = 3,
    AlreadyRecorded = 4,
    CreditExceedsReceived = 5,
    RefundExceedsRefundable = 6,
    InsufficientBalance = 7,
    ReservedId = 8,
    NotIssuer = 9,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Status {
    Open = 0,
    Paid = 1,
    Cancelled = 2,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Invoice {
    pub amount: i128,
    pub paid: i128,
    pub refunded: i128,
    pub status: Status,
    pub label: String,
    pub created_at: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Totals {
    /// Token balance the vault holds right now.
    pub balance: i128,
    /// Sum of every credit applied to invoices (direct + reconciled).
    pub credited: i128,
    /// Sum of everything sent out (refunds + payouts).
    pub sent_out: i128,
    /// Money that arrived but is not assigned to any invoice
    /// (e.g. a transfer to an unknown id). `balance + sent_out - credited`.
    pub unallocated: i128,
}

#[contracttype]
enum DataKey {
    Owner,
    Reconciler,
    Token,
    NextId,
    Credited,
    SentOut,
    Invoice(u64),
    Seen(BytesN<32>, u32),
    Issuer,
}

// ---------- events ----------

#[contractevent]
pub struct InvoiceCreated {
    #[topic]
    pub id: u64,
    pub amount: i128,
    pub label: String,
}

#[contractevent]
pub struct PaymentCredited {
    #[topic]
    pub id: u64,
    pub amount: i128,
    pub paid_total: i128,
    /// true = paid through `pay`, false = reconciled W-address transfer.
    pub direct: bool,
}

#[contractevent]
pub struct InvoiceCancelled {
    #[topic]
    pub id: u64,
}

#[contractevent]
pub struct Refunded {
    #[topic]
    pub id: u64,
    pub to: Address,
    pub amount: i128,
}

#[contractevent]
pub struct PayoutSent {
    #[topic]
    pub to: Address,
    pub to_muxed_id: Option<u64>,
    pub amount: i128,
}

#[contract]
pub struct AllyVault;

#[contractimpl]
impl AllyVault {
    pub fn __constructor(env: Env, owner: Address, reconciler: Address, token: Address) {
        let s = env.storage().instance();
        s.set(&DataKey::Owner, &owner);
        s.set(&DataKey::Reconciler, &reconciler);
        s.set(&DataKey::Token, &token);
        // id 0 is reserved: a plain (un-muxed) transfer to the vault has no id.
        s.set(&DataKey::NextId, &1u64);
        s.set(&DataKey::Credited, &0i128);
        s.set(&DataKey::SentOut, &0i128);
    }

    // ---------- owner actions ----------

    /// Create an invoice and return its id. The deposit address is the
    /// vault's `C...` address muxed with this id (`W...`), built off-chain.
    pub fn create_invoice(env: Env, amount: i128, label: String) -> u64 {
        Self::owner(env.clone()).require_auth();
        new_invoice(&env, amount, label)
    }

    /// Create an invoice as the vault's issuer: a key the owner allowed to
    /// create invoices only (e.g. the Ally Telegram bot). It can't move money.
    pub fn issue_invoice(env: Env, issuer: Address, amount: i128, label: String) -> u64 {
        issuer.require_auth();
        let allowed: Option<Address> = env.storage().instance().get(&DataKey::Issuer);
        if allowed != Some(issuer) {
            panic_with_error!(&env, Error::NotIssuer);
        }
        new_invoice(&env, amount, label)
    }

    /// Owner sets (or clears, with None) the one key allowed to call `issue_invoice`.
    pub fn set_issuer(env: Env, issuer: Option<Address>) {
        Self::owner(env.clone()).require_auth();
        let s = env.storage().instance();
        match issuer {
            Some(a) => s.set(&DataKey::Issuer, &a),
            None => s.remove(&DataKey::Issuer),
        }
        bump_instance(&env);
    }

    pub fn issuer(env: Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::Issuer)
    }


    pub fn cancel_invoice(env: Env, id: u64) {
        Self::owner(env.clone()).require_auth();
        let mut inv = read_invoice(&env, id);
        inv.status = Status::Cancelled;
        write_invoice(&env, id, &inv);
        InvoiceCancelled { id }.publish(&env);
    }

    /// Send back money paid on an invoice. Allowed up to the overpaid part,
    /// or everything paid if the invoice was cancelled.
    pub fn refund(env: Env, id: u64, to: Address, amount: i128) {
        Self::owner(env.clone()).require_auth();
        if amount <= 0 {
            panic_with_error!(&env, Error::InvalidAmount);
        }
        let mut inv = read_invoice(&env, id);
        if amount > refundable(&inv) {
            panic_with_error!(&env, Error::RefundExceedsRefundable);
        }
        send(&env, &MuxedAddress::from(&to), amount);
        inv.refunded += amount;
        write_invoice(&env, id, &inv);
        Refunded { id, to, amount }.publish(&env);
    }

    /// Move funds out, e.g. to the owner's wallet or to an anchor's
    /// muxed deposit address for a fiat cash-out.
    pub fn payout(env: Env, to: MuxedAddress, amount: i128) {
        Self::owner(env.clone()).require_auth();
        if amount <= 0 {
            panic_with_error!(&env, Error::InvalidAmount);
        }
        send(&env, &to, amount);
        PayoutSent {
            to: to.address(),
            to_muxed_id: to.id(),
            amount,
        }
        .publish(&env);
    }

    pub fn set_reconciler(env: Env, reconciler: Address) {
        Self::owner(env.clone()).require_auth();
        env.storage().instance().set(&DataKey::Reconciler, &reconciler);
    }

    /// Both the current and the new owner must sign.
    pub fn transfer_ownership(env: Env, new_owner: Address) {
        Self::owner(env.clone()).require_auth();
        new_owner.require_auth();
        env.storage().instance().set(&DataKey::Owner, &new_owner);
    }

    // ---------- payments ----------

    /// Pay an invoice directly: pulls `amount` from `from` and credits it
    /// in the same transaction.
    pub fn pay(env: Env, from: Address, id: u64, amount: i128) {
        from.require_auth();
        if amount <= 0 {
            panic_with_error!(&env, Error::InvalidAmount);
        }
        let inv = read_invoice(&env, id);
        if inv.status == Status::Cancelled {
            panic_with_error!(&env, Error::InvoiceCancelled);
        }
        let tok = token::Client::new(&env, &Self::token(env.clone()));
        tok.transfer(&from, &env.current_contract_address(), &amount);
        credit(&env, id, inv, amount, true);
    }

    /// Reconciler: credit a transfer that was sent to the invoice's
    /// W-address. `tx_hash` + `event_index` identify the transfer event, so
    /// the same transfer can never be credited twice. Payments to cancelled
    /// invoices are still recorded (the money did arrive) so they can be
    /// refunded.
    pub fn record_payment(env: Env, id: u64, amount: i128, tx_hash: BytesN<32>, event_index: u32) {
        Self::reconciler(env.clone()).require_auth();
        if amount <= 0 {
            panic_with_error!(&env, Error::InvalidAmount);
        }
        if id == 0 {
            panic_with_error!(&env, Error::ReservedId);
        }
        let seen = DataKey::Seen(tx_hash, event_index);
        let p = env.storage().persistent();
        if p.has(&seen) {
            panic_with_error!(&env, Error::AlreadyRecorded);
        }
        let inv = read_invoice(&env, id);
        let t = Self::totals(env.clone());
        if amount > t.unallocated {
            panic_with_error!(&env, Error::CreditExceedsReceived);
        }
        p.set(&seen, &true);
        p.extend_ttl(&seen, LEDGERS_15_DAYS, LEDGERS_30_DAYS);
        credit(&env, id, inv, amount, false);
    }

    // ---------- views ----------

    pub fn get_invoice(env: Env, id: u64) -> Invoice {
        read_invoice(&env, id)
    }

    pub fn refundable(env: Env, id: u64) -> i128 {
        refundable(&read_invoice(&env, id))
    }

    pub fn is_recorded(env: Env, tx_hash: BytesN<32>, event_index: u32) -> bool {
        env.storage().persistent().has(&DataKey::Seen(tx_hash, event_index))
    }

    pub fn next_id(env: Env) -> u64 {
        env.storage().instance().get(&DataKey::NextId).unwrap()
    }

    pub fn totals(env: Env) -> Totals {
        let s = env.storage().instance();
        let credited: i128 = s.get(&DataKey::Credited).unwrap();
        let sent_out: i128 = s.get(&DataKey::SentOut).unwrap();
        let balance = token::Client::new(&env, &Self::token(env.clone()))
            .balance(&env.current_contract_address());
        Totals {
            balance,
            credited,
            sent_out,
            unallocated: balance + sent_out - credited,
        }
    }

    pub fn owner(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Owner).unwrap()
    }

    pub fn reconciler(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Reconciler).unwrap()
    }

    pub fn token(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Token).unwrap()
    }
}

// ---------- helpers ----------

fn read_invoice(env: &Env, id: u64) -> Invoice {
    let key = DataKey::Invoice(id);
    let p = env.storage().persistent();
    match p.get(&key) {
        Some(inv) => {
            p.extend_ttl(&key, LEDGERS_15_DAYS, LEDGERS_30_DAYS);
            inv
        }
        None => panic_with_error!(env, Error::InvoiceNotFound),
    }
}

fn write_invoice(env: &Env, id: u64, inv: &Invoice) {
    let key = DataKey::Invoice(id);
    let p = env.storage().persistent();
    p.set(&key, inv);
    p.extend_ttl(&key, LEDGERS_15_DAYS, LEDGERS_30_DAYS);
}

fn bump_instance(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(LEDGERS_15_DAYS, LEDGERS_30_DAYS);
}

fn refundable(inv: &Invoice) -> i128 {
    let kept = if inv.status == Status::Cancelled { 0 } else { inv.amount };
    let r = inv.paid - inv.refunded - kept;
    if r > 0 {
        r
    } else {
        0
    }
}

fn credit(env: &Env, id: u64, mut inv: Invoice, amount: i128, direct: bool) {
    inv.paid += amount;
    if inv.status == Status::Open && inv.paid >= inv.amount {
        inv.status = Status::Paid;
    }
    write_invoice(env, id, &inv);
    let s = env.storage().instance();
    let c: i128 = s.get(&DataKey::Credited).unwrap();
    s.set(&DataKey::Credited, &(c + amount));
    bump_instance(env);
    PaymentCredited {
        id,
        amount,
        paid_total: inv.paid,
        direct,
    }
    .publish(env);
}

fn send(env: &Env, to: &MuxedAddress, amount: i128) {
    let tok_addr: Address = env.storage().instance().get(&DataKey::Token).unwrap();
    let tok = token::Client::new(env, &tok_addr);
    let me = env.current_contract_address();
    if tok.balance(&me) < amount {
        panic_with_error!(env, Error::InsufficientBalance);
    }
    tok.transfer(&me, to, &amount);
    let s = env.storage().instance();
    let o: i128 = s.get(&DataKey::SentOut).unwrap();
    s.set(&DataKey::SentOut, &(o + amount));
    bump_instance(env);
}

#[cfg(test)]
mod test;

fn new_invoice(env: &Env, amount: i128, label: String) -> u64 {
    if amount <= 0 {
        panic_with_error!(env, Error::InvalidAmount);
    }
    let s = env.storage().instance();
    let id: u64 = s.get(&DataKey::NextId).unwrap();
    s.set(&DataKey::NextId, &(id + 1));
    let inv = Invoice {
        amount,
        paid: 0,
        refunded: 0,
        status: Status::Open,
        label: label.clone(),
        created_at: env.ledger().timestamp(),
    };
    write_invoice(env, id, &inv);
    bump_instance(env);
    InvoiceCreated { id, amount, label }.publish(env);
    id
}
