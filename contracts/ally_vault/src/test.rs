#![cfg(test)]
extern crate std;

use super::*;
use soroban_sdk::{
    testutils::{Address as _, MuxedAddress as _},
    token::{StellarAssetClient, TokenClient},
    Address, BytesN, Env, MuxedAddress, String,
};

struct Setup<'a> {
    env: Env,
    vault: Address,
    client: AllyVaultClient<'a>,
    usdc: TokenClient<'a>,
    usdc_admin: StellarAssetClient<'a>,
    owner: Address,
    reconciler: Address,
}

fn setup<'a>() -> Setup<'a> {
    let env = Env::default();
    env.mock_all_auths();
    let issuer = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(issuer);
    let usdc = TokenClient::new(&env, &sac.address());
    let usdc_admin = StellarAssetClient::new(&env, &sac.address());
    let owner = Address::generate(&env);
    let reconciler = Address::generate(&env);
    let vault = env.register(AllyVault, (&owner, &reconciler, &sac.address()));
    let client = AllyVaultClient::new(&env, &vault);
    Setup {
        env,
        vault,
        client,
        usdc,
        usdc_admin,
        owner,
        reconciler,
    }
}

fn e(err: Error) -> soroban_sdk::Error {
    soroban_sdk::Error::from_contract_error(err as u32)
}

fn label(env: &Env, s: &str) -> String {
    String::from_str(env, s)
}

fn hash(env: &Env, n: u8) -> BytesN<32> {
    BytesN::from_array(env, &[n; 32])
}

#[test]
fn invoice_ids_start_at_one_and_need_owner() {
    let t = setup();
    let id = t.client.create_invoice(&100, &label(&t.env, "Logo design"));
    assert_eq!(id, 1);
    assert_eq!(t.env.auths()[0].0, t.owner);
    assert_eq!(t.client.create_invoice(&50, &label(&t.env, "x")), 2);
    assert_eq!(t.client.next_id(), 3);
}

#[test]
fn direct_pay_marks_invoice_paid() {
    let t = setup();
    let payer = Address::generate(&t.env);
    t.usdc_admin.mint(&payer, &500);
    let id = t.client.create_invoice(&200, &label(&t.env, "Website"));
    t.client.pay(&payer, &id, &200);
    let inv = t.client.get_invoice(&id);
    assert_eq!(inv.paid, 200);
    assert_eq!(inv.status, Status::Paid);
    assert_eq!(t.usdc.balance(&t.vault), 200);
    assert_eq!(t.client.totals().unallocated, 0);
}

#[test]
fn w_address_transfer_then_reconcile() {
    let t = setup();
    let payer = Address::generate(&t.env);
    t.usdc_admin.mint(&payer, &500);
    let id = t.client.create_invoice(&300, &label(&t.env, "Video edit"));

    // The client pays the invoice's own W-address from any wallet.
    let w = MuxedAddress::new(&t.vault, id);
    let sk = w.to_strkey();
    let mut buf = [0u8; 128];
    sk.copy_into_slice(&mut buf[..sk.len() as usize]);
    assert_eq!(buf[0], b'W');
    t.usdc.transfer(&payer, &w, &300);

    // Money is in the vault but not yet assigned.
    assert_eq!(t.usdc.balance(&t.vault), 300);
    assert_eq!(t.client.totals().unallocated, 300);

    t.client.record_payment(&id, &300, &hash(&t.env, 1), &0);
    assert_eq!(t.env.auths()[0].0, t.reconciler);
    let inv = t.client.get_invoice(&id);
    assert_eq!(inv.status, Status::Paid);
    assert_eq!(t.client.totals().unallocated, 0);
    assert!(t.client.is_recorded(&hash(&t.env, 1), &0));
}

#[test]
fn same_transfer_cannot_be_recorded_twice() {
    let t = setup();
    let payer = Address::generate(&t.env);
    t.usdc_admin.mint(&payer, &1_000);
    let id = t.client.create_invoice(&100, &label(&t.env, "a"));
    t.usdc
        .transfer(&payer, &MuxedAddress::new(&t.vault, id), &200);
    t.client.record_payment(&id, &100, &hash(&t.env, 7), &0);
    let again = t.client.try_record_payment(&id, &100, &hash(&t.env, 7), &0);
    assert_eq!(again, Err(Ok(e(Error::AlreadyRecorded))));
    // A second transfer in the same tx (different event index) is fine.
    t.client.record_payment(&id, &100, &hash(&t.env, 7), &1);
}

#[test]
fn reconciler_cannot_credit_money_that_never_arrived() {
    let t = setup();
    let payer = Address::generate(&t.env);
    t.usdc_admin.mint(&payer, &1_000);
    let id = t.client.create_invoice(&500, &label(&t.env, "a"));
    t.usdc
        .transfer(&payer, &MuxedAddress::new(&t.vault, id), &100);
    let r = t.client.try_record_payment(&id, &500, &hash(&t.env, 2), &0);
    assert_eq!(r, Err(Ok(e(Error::CreditExceedsReceived))));
    t.client.record_payment(&id, &100, &hash(&t.env, 2), &0);
    // Nothing left unassigned, so even 1 more unit is refused.
    let r = t.client.try_record_payment(&id, &1, &hash(&t.env, 3), &0);
    assert_eq!(r, Err(Ok(e(Error::CreditExceedsReceived))));
}

#[test]
fn partial_then_overpay_then_refund_extra() {
    let t = setup();
    let payer = Address::generate(&t.env);
    t.usdc_admin.mint(&payer, &1_000);
    let id = t.client.create_invoice(&300, &label(&t.env, "a"));

    t.client.pay(&payer, &id, &100);
    let inv = t.client.get_invoice(&id);
    assert_eq!(inv.status, Status::Open);
    assert_eq!(t.client.refundable(&id), 0);

    t.client.pay(&payer, &id, &250); // 50 too much
    assert_eq!(t.client.get_invoice(&id).status, Status::Paid);
    assert_eq!(t.client.refundable(&id), 50);

    let too_much = t.client.try_refund(&id, &payer, &51);
    assert_eq!(too_much, Err(Ok(e(Error::RefundExceedsRefundable))));
    t.client.refund(&id, &payer, &50);
    assert_eq!(t.client.refundable(&id), 0);
    assert_eq!(t.usdc.balance(&payer), 1_000 - 300);
    // Refunds keep the books balanced.
    let tot = t.client.totals();
    assert_eq!(tot.balance + tot.sent_out - tot.credited, tot.unallocated);
    assert_eq!(tot.unallocated, 0);
}

#[test]
fn cancelled_invoice_blocks_pay_but_refunds_everything() {
    let t = setup();
    let payer = Address::generate(&t.env);
    t.usdc_admin.mint(&payer, &1_000);
    let id = t.client.create_invoice(&300, &label(&t.env, "a"));
    t.client.pay(&payer, &id, &120);
    t.client.cancel_invoice(&id);
    let r = t.client.try_pay(&payer, &id, &10);
    assert_eq!(r, Err(Ok(e(Error::InvoiceCancelled))));
    // A late W-address transfer still gets recorded so it can be returned.
    t.usdc
        .transfer(&payer, &MuxedAddress::new(&t.vault, id), &30);
    t.client.record_payment(&id, &30, &hash(&t.env, 9), &0);
    assert_eq!(t.client.refundable(&id), 150);
    t.client.refund(&id, &payer, &150);
    assert_eq!(t.usdc.balance(&payer), 1_000);
}

#[test]
fn unknown_invoice_and_reserved_id_are_rejected() {
    let t = setup();
    let r = t.client.try_record_payment(&0, &1, &hash(&t.env, 1), &0);
    assert_eq!(r, Err(Ok(e(Error::ReservedId))));
    let r = t.client.try_get_invoice(&42);
    assert_eq!(r, Err(Ok(e(Error::InvoiceNotFound))));
    let r = t.client.try_create_invoice(&0, &label(&t.env, "a"));
    assert_eq!(r, Err(Ok(e(Error::InvalidAmount))));
}

#[test]
fn payout_to_an_anchor_muxed_address() {
    let t = setup();
    let payer = Address::generate(&t.env);
    t.usdc_admin.mint(&payer, &1_000);
    let id = t.client.create_invoice(&400, &label(&t.env, "a"));
    t.client.pay(&payer, &id, &400);

    // An anchor gives the user a muxed deposit address for the cash-out.
    let anchor = Address::generate(&t.env);
    let anchor_deposit = MuxedAddress::new(&anchor, 777);
    t.client.payout(&anchor_deposit, &250);
    assert_eq!(t.usdc.balance(&anchor), 250);
    let tot = t.client.totals();
    assert_eq!(tot.balance, 150);
    assert_eq!(tot.sent_out, 250);
    assert_eq!(tot.unallocated, 0);

    let r = t.client.try_payout(&MuxedAddress::from(&t.owner), &151);
    assert_eq!(r, Err(Ok(e(Error::InsufficientBalance))));
}

#[test]
fn ownership_and_reconciler_can_change() {
    let t = setup();
    let new_rec = Address::generate(&t.env);
    t.client.set_reconciler(&new_rec);
    assert_eq!(t.client.reconciler(), new_rec);
    let new_owner = Address::generate(&t.env);
    t.client.transfer_ownership(&new_owner);
    assert_eq!(t.client.owner(), new_owner);
}

#[test]
fn direct_pay_emits_payment_credited_topic() {
    use soroban_sdk::{testutils::Events as _, Symbol, TryFromVal, Val};
    let t = setup();
    let payer = Address::generate(&t.env);
    t.usdc_admin.mint(&payer, &100);
    let id = t.client.create_invoice(&100, &label(&t.env, "a"));
    t.client.pay(&payer, &id, &100);
    let all = t.env.events().all();
    let found = all.events().iter().any(|e| {
        if let soroban_sdk::xdr::ContractEventBody::V0(b) = &e.body {
            if let Some(first) = b.topics.first() {
                let v = Val::try_from_val(&t.env, first).unwrap();
                if let Ok(s) = Symbol::try_from_val(&t.env, &v) {
                    return s == Symbol::new(&t.env, "payment_credited");
                }
            }
        }
        false
    });
    assert!(found, "expected a payment_credited event");
}

#[test]
fn issuer_can_only_create_invoices_after_owner_allows_it() {
    let s = setup();
    let bot = Address::generate(&s.env);
    // Not allowed yet.
    assert_eq!(
        s.client
            .try_issue_invoice(&bot, &100, &label(&s.env, "Logo"))
            .err()
            .unwrap()
            .unwrap(),
        e(Error::NotIssuer)
    );
    s.client.set_issuer(&Some(bot.clone()));
    assert_eq!(s.client.issuer(), Some(bot.clone()));
    let id = s.client.issue_invoice(&bot, &100, &label(&s.env, "Logo"));
    assert_eq!(id, 1);
    assert_eq!(s.client.get_invoice(&id).amount, 100);
    // Another key is refused.
    let other = Address::generate(&s.env);
    assert_eq!(
        s.client
            .try_issue_invoice(&other, &5, &label(&s.env, "x"))
            .err()
            .unwrap()
            .unwrap(),
        e(Error::NotIssuer)
    );
    // Owner revokes.
    s.client.set_issuer(&None);
    assert_eq!(s.client.issuer(), None);
    assert_eq!(
        s.client
            .try_issue_invoice(&bot, &5, &label(&s.env, "x"))
            .err()
            .unwrap()
            .unwrap(),
        e(Error::NotIssuer)
    );
    let _ = (&s.owner, &s.reconciler, &s.vault, &s.usdc, &s.usdc_admin);
}

#[test]
fn issue_invoice_requires_the_issuers_signature() {
    let s = setup();
    let bot = Address::generate(&s.env);
    s.client.set_issuer(&Some(bot.clone()));
    s.client.issue_invoice(&bot, &7, &label(&s.env, "Tea"));
    let auths = s.env.auths();
    assert_eq!(auths[0].0, bot);
}

// ---------- escrow: "hold until approved" ----------

fn held_setup<'a>() -> (Setup<'a>, Address, u64) {
    let t = setup();
    let payer = Address::generate(&t.env);
    t.usdc_admin.mint(&payer, &1_000);
    let id = t
        .client
        .create_held_invoice(&100, &label(&t.env, "Logo"), &7);
    (t, payer, id)
}

#[test]
fn held_payment_cannot_be_paid_out_until_released() {
    use soroban_sdk::testutils::Ledger;
    let (t, payer, id) = held_setup();
    t.env.ledger().set_timestamp(1_000);
    t.client.pay(&payer, &id, &100);
    assert_eq!(t.client.get_invoice(&id).status, Status::Paid);
    assert_eq!(t.client.held(), 100);
    let esc = t.client.escrow(&id).unwrap();
    assert_eq!(esc.payer, Some(payer.clone()));
    assert_eq!(esc.release_at, 1_000 + 7 * 86_400);
    let owner_wallet = MuxedAddress::from(&t.owner);
    assert_eq!(
        t.client
            .try_payout(&owner_wallet, &1)
            .err()
            .unwrap()
            .unwrap(),
        e(Error::FundsHeld)
    );

    // The payer approves: the money becomes the freelancer's.
    t.client.release(&id);
    assert_eq!(t.env.auths()[0].0, payer);
    assert_eq!(t.client.held(), 0);
    t.client.payout(&owner_wallet, &100);
    assert_eq!(t.usdc.balance(&t.owner), 100);
    assert_eq!(
        t.client.try_release(&id).err().unwrap().unwrap(),
        e(Error::AlreadyReleased)
    );
}

#[test]
fn unheld_money_can_still_be_paid_out_next_to_held_money() {
    let (t, payer, id) = held_setup();
    let plain = t.client.create_invoice(&50, &label(&t.env, "Plain"));
    t.client.pay(&payer, &id, &100);
    t.client.pay(&payer, &plain, &50);
    let to = MuxedAddress::from(&t.owner);
    assert_eq!(
        t.client.try_payout(&to, &51).err().unwrap().unwrap(),
        e(Error::FundsHeld)
    );
    t.client.payout(&to, &50);
    assert_eq!(t.usdc.balance(&t.vault), 100);
}

#[test]
fn only_the_first_payer_can_pay_a_held_invoice() {
    let (t, payer, id) = held_setup();
    t.client.pay(&payer, &id, &40);
    let other = Address::generate(&t.env);
    t.usdc_admin.mint(&other, &100);
    assert_eq!(
        t.client.try_pay(&other, &id, &60).err().unwrap().unwrap(),
        e(Error::NotPayer)
    );
    t.client.pay(&payer, &id, &60);
    assert_eq!(t.client.held(), 100);
}

#[test]
fn before_the_deadline_release_needs_the_payer_after_it_anyone() {
    use soroban_sdk::testutils::Ledger;
    let t = setup();
    let payer = Address::generate(&t.env);
    t.usdc_admin.mint(&payer, &100);
    let id = t
        .client
        .create_held_invoice(&100, &label(&t.env, "Logo"), &7);
    t.env.ledger().set_timestamp(10);
    t.client.pay(&payer, &id, &100);

    // Without mocked auth, a release before the deadline must be signed by the payer.
    t.env.set_auths(&[]);
    assert!(t.client.try_release(&id).is_err());

    // After 7 days anyone can release, with no signature.
    t.env.ledger().set_timestamp(10 + 7 * 86_400);
    t.client.release(&id);
    assert_eq!(t.client.held(), 0);
}

#[test]
fn held_money_can_only_be_refunded_to_the_payer() {
    let (t, payer, id) = held_setup();
    t.client.pay(&payer, &id, &100);
    let stranger = Address::generate(&t.env);
    assert_eq!(
        t.client
            .try_refund(&id, &stranger, &100)
            .err()
            .unwrap()
            .unwrap(),
        e(Error::NotPayer)
    );
    assert_eq!(
        t.client
            .try_refund(&id, &payer, &101)
            .err()
            .unwrap()
            .unwrap(),
        e(Error::RefundExceedsRefundable)
    );
    t.client.refund(&id, &payer, &100);
    assert_eq!(t.usdc.balance(&payer), 1_000);
    assert_eq!(t.client.held(), 0);
    assert_eq!(t.client.get_invoice(&id).status, Status::Open);
}

#[test]
fn held_invoices_refuse_w_address_credits_and_bad_hold_days() {
    let (t, _payer, id) = held_setup();
    assert_eq!(
        t.client
            .try_record_payment(&id, &10, &hash(&t.env, 1), &0)
            .err()
            .unwrap()
            .unwrap(),
        e(Error::PayOnPayPage)
    );
    assert_eq!(
        t.client
            .try_create_held_invoice(&10, &label(&t.env, "x"), &0)
            .err()
            .unwrap()
            .unwrap(),
        e(Error::InvalidHoldDays)
    );
    assert_eq!(
        t.client.try_release(&id).err().unwrap().unwrap(),
        e(Error::NothingHeld)
    );
    let plain = t.client.create_invoice(&10, &label(&t.env, "plain"));
    assert_eq!(t.client.escrow(&plain), None);
    assert_eq!(
        t.client.try_release(&plain).err().unwrap().unwrap(),
        e(Error::NothingHeld)
    );
}

#[test]
fn issuer_can_create_held_invoices_but_not_touch_the_money() {
    let (t, payer, _) = held_setup();
    let bot = Address::generate(&t.env);
    let text = label(&t.env, "Promo post");
    assert_eq!(
        t.client
            .try_issue_held_invoice(&bot, &50, &text, &7)
            .err()
            .unwrap()
            .unwrap(),
        e(Error::NotIssuer)
    );
    t.client.set_issuer(&Some(bot.clone()));
    assert_eq!(
        t.client
            .try_issue_held_invoice(&bot, &50, &text, &0)
            .err()
            .unwrap()
            .unwrap(),
        e(Error::InvalidHoldDays)
    );
    let id = t.client.issue_held_invoice(&bot, &50, &text, &7);
    assert_eq!(t.env.auths()[0].0, bot);
    t.client.pay(&payer, &id, &50);
    assert_eq!(t.client.held(), 50);
    // Before the deadline a release needs the payer's signature, not the bot's.
    t.client.release(&id);
    assert_eq!(t.env.auths()[0].0, payer);
    assert_eq!(t.client.held(), 0);
}
