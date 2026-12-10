//// TrancheVault — milestone escrow for freelance payments.
////
//// A funder locks ADA in one UTxO with a tranche schedule in its datum.
//// The beneficiary claims each tranche once its release time passes; the
//// funder reclaims whatever remains only after the final deadline plus a
//// grace period. Claiming spends the UTxO and recreates it with the claimed
//// tranche removed, so a tranche can never be paid twice.
////
//// Composition with the Cardano ContractsLibrary
//// (`input-output-hk/contracts-library-aiken` v0.2.0):
//// - authorization of both actions goes through
////   `contracts_library/authorization.is_authorized`, so funder and
////   beneficiary are pluggable `Credential`s (key or script), exactly as in
////   the library's linear-vesting contract;
//// - time is read as the finite lower bound of the validity range in POSIX
////   milliseconds, following `contracts_library/vesting`.
//// The tranche schedule itself — N independently claimable tranches with
//// opposing claim/reclaim rights, milestone hash gates and a grace period —
//// is the new functionality of this project. See `spec/tranchevault.md`.

use aiken/collection/list
use aiken/crypto.{blake2b_256}
use aiken/interval.{Finite}
use cardano/address.{Address, Credential, Script, VerificationKey}
use cardano/assets.{Assets, lovelace_of}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction,
}
use contracts_library/authorization

/// One scheduled payment. `release_time` is POSIX milliseconds.
/// `milestone_hash`, when set, is the blake2b-256 hash of a milestone
/// preimage the beneficiary must present to claim this tranche.
pub type Tranche {
  amount: Int,
  release_time: Int,
  milestone_hash: Option<ByteArray>,
}

/// Vault state, carried as an inline datum on the vault UTxO. `tranches`
/// holds only the tranches that remain unclaimed. `deadline` is POSIX
/// milliseconds; reclaim is blocked until `deadline + grace_ms`.
pub type VaultDatum {
  funder: Credential,
  beneficiary: Credential,
  tranches: List<Tranche>,
  deadline: Int,
  grace_ms: Int,
}

pub type VaultRedeemer {
  Claim { index: Int, milestone_preimage: Option<ByteArray> }
  Reclaim
}

fn sum_amounts(tranches: List<Tranche>) -> Int {
  list.foldl(tranches, 0, fn(t, acc) { acc + t.amount })
}

/// A schedule is well-formed when every amount is positive and release
/// times strictly increase. The datum is untrusted input — it is written by
/// whoever locked the funds — so the validator re-checks it on every claim
/// instead of assuming the funder behaved.
fn schedule_well_formed(tranches: List<Tranche>) -> Bool {
  when tranches is {
    [] -> False
    [first, ..rest] -> {
      let (ok, _) =
        list.foldl(
          rest,
          (first.amount > 0, first.release_time),
          fn(t, acc) {
            let (so_far, previous_release) = acc
            (so_far && t.amount > 0 && t.release_time > previous_release, t.release_time)
          },
        )
      ok
    }
  }
}

fn last_release_time(tranches: List<Tranche>) -> Int {
  list.foldl(tranches, 0, fn(t, _) { t.release_time })
}

fn datum_well_formed(datum: VaultDatum) -> Bool {
  schedule_well_formed(datum.tranches) && datum.grace_ms >= 0 && datum.deadline >= last_release_time(
    datum.tranches,
  )
}

fn remove_at(tranches: List<Tranche>, index: Int) -> List<Tranche> {
  let before = list.take(tranches, index)
  let rest = list.drop(tranches, index)
  when rest is {
    [] -> fail
    [_, ..after] -> list.concat(before, after)
  }
}

/// Lovelace paid to outputs whose payment credential is `credential`.
fn paid_to_credential(outputs: List<Output>, credential: Credential) -> Int {
  list.foldl(
    outputs,
    0,
    fn(output, acc) {
      if output.address.payment_credential == credential {
        acc + lovelace_of(output.value)
      } else {
        acc
      }
    },
  )
}

validator tranche_vault {
  spend(
    datum: Option<VaultDatum>,
    redeemer: VaultRedeemer,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    // Only inline datums are accepted: the vault state must travel with the
    // UTxO so the continuing output can be checked against it exactly.
    expect Some(d) = datum

    let Transaction { inputs, outputs, validity_range, extra_signatories, withdrawals, .. } =
      tx

    expect Some(own_input) =
      list.find(inputs, fn(i) { i.output_reference == own_ref })

    // Time is the finite lower bound of the validity range (POSIX ms), the
    // same reading the ContractsLibrary vesting contract uses. A range
    // without a finite lower bound can never prove a tranche has matured.
    expect Finite(now) = validity_range.lower_bound.bound_type

    // Exactly one input may spend from this script address. With two vault
    // UTxOs in one transaction, each invocation could otherwise be satisfied
    // by the other vault's continuing output (cross-contamination).
    let script_inputs =
      list.filter(
        inputs,
        fn(i) {
          i.output.address.payment_credential == own_input.output.address.payment_credential
        },
      )
    expect list.length(script_inputs) == 1

    // Outputs back to the full vault address (payment + stake credential).
    let continuing_outputs =
      list.filter(outputs, fn(o) { o.address == own_input.output.address })

    when redeemer is {
      Claim { index, milestone_preimage } -> {
        // The beneficiary credential must be satisfied (key signature or
        // script invocation, via the library's pluggable authorization).
        expect
          authorization.is_authorized(d.beneficiary, extra_signatories, withdrawals)

        // The schedule must be well-formed and fully funded.
        expect datum_well_formed(d)
        expect lovelace_of(own_input.output.value) >= sum_amounts(d.tranches)

        expect Some(tranche) = list.at(d.tranches, index)

        // The tranche must have matured.
        expect now >= tranche.release_time

        // A milestone-gated tranche pays only against its hash preimage.
        expect when tranche.milestone_hash is {
          None -> True
          Some(hash) -> when milestone_preimage is {
            Some(preimage) -> blake2b_256(preimage) == hash
            None -> False
          }
        }

        // The beneficiary receives at least the tranche amount.
        expect paid_to_credential(outputs, d.beneficiary) >= tranche.amount

        // The vault continues with exactly the claimed tranche removed —
        // funder, beneficiary, deadline, grace, order and remaining amounts
        // are reproduced verbatim — funded with at least the sum of the
        // remaining tranches. Claiming the last tranche closes the vault.
        let remaining = remove_at(d.tranches, index)
        when remaining is {
          [] -> continuing_outputs == []
          _ -> {
            expect [continuing] = continuing_outputs
            let expected_datum = VaultDatum { ..d, tranches: remaining }
            continuing.datum == InlineDatum(expected_datum) && lovelace_of(
              continuing.value,
            ) >= sum_amounts(remaining)
          }
        }
      }
      Reclaim -> {
        // Only the funder credential can reclaim.
        expect authorization.is_authorized(d.funder, extra_signatories, withdrawals)

        // The grace period protects the beneficiary: even a matured but
        // unclaimed tranche cannot be reclaimed until the deadline plus
        // grace has fully passed. A negative grace would defeat it, so it
        // is rejected here too. (Tranche well-formedness is not required:
        // the funder must always be able to recover funds from a malformed
        // vault once the deadline and grace have passed.)
        expect d.grace_ms >= 0
        expect now > d.deadline + d.grace_ms

        // The vault closes completely; nothing returns to the script.
        continuing_outputs == []
      }
    }
  }

  else(_) {
    fail
  }
}

// ------------------------------- TESTS --------------------------------------

const funder_pkh = #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const beneficiary_pkh = #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const attacker_pkh = #"dddddddddddddddddddddddddddddddddddddddddddddddddddddddd"

const vault_script_hash = #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

fn test_datum() -> VaultDatum {
  VaultDatum {
    funder: VerificationKey(funder_pkh),
    beneficiary: VerificationKey(beneficiary_pkh),
    tranches: [
      Tranche { amount: 2_000_000, release_time: 1000, milestone_hash: None },
      Tranche { amount: 3_000_000, release_time: 2000, milestone_hash: None },
    ],
    deadline: 2000,
    grace_ms: 500,
  }
}

fn vault_address() -> Address {
  Address { payment_credential: Script(vault_script_hash), stake_credential: None }
}

fn vk_address(pkh: ByteArray) -> Address {
  Address { payment_credential: VerificationKey(pkh), stake_credential: None }
}

fn ada(lovelace: Int) -> Assets {
  assets.from_lovelace(lovelace)
}

fn vault_input(datum: VaultDatum, lovelace: Int) -> Input {
  Input {
    output_reference: OutputReference {
      transaction_id: #"0000000000000000000000000000000000000000000000000000000000000000",
      output_index: 0,
    },
    output: Output {
      address: vault_address(),
      value: ada(lovelace),
      datum: InlineDatum(datum),
      reference_script: None,
    },
  }
}

fn second_vault_input(datum: VaultDatum, lovelace: Int) -> Input {
  Input {
    output_reference: OutputReference {
      transaction_id: #"1111111111111111111111111111111111111111111111111111111111111111",
      output_index: 0,
    },
    output: Output {
      address: vault_address(),
      value: ada(lovelace),
      datum: InlineDatum(datum),
      reference_script: None,
    },
  }
}

fn make_tx(
  inputs: List<Input>,
  outputs: List<Output>,
  signatories: List<ByteArray>,
  lower: Int,
) -> Transaction {
  Transaction {
    ..transaction.placeholder,
    inputs,
    outputs,
    extra_signatories: signatories,
    validity_range: interval.Interval {
      lower_bound: interval.IntervalBound {
        bound_type: Finite(lower),
        is_inclusive: True,
      },
      upper_bound: interval.IntervalBound {
        bound_type: interval.PositiveInfinity,
        is_inclusive: True,
      },
    },
  }
}

fn pay_output(pkh: ByteArray, lovelace: Int) -> Output {
  Output {
    address: vk_address(pkh),
    value: ada(lovelace),
    datum: transaction.NoDatum,
    reference_script: None,
  }
}

fn continuing_output(datum: VaultDatum, lovelace: Int) -> Output {
  Output {
    address: vault_address(),
    value: ada(lovelace),
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

fn remaining_datum() -> VaultDatum {
  VaultDatum {
    ..test_datum(),
    tranches: [Tranche { amount: 3_000_000, release_time: 2000, milestone_hash: None }],
  }
}

// H1: claim a matured tranche; the vault continues with it removed.
test claim_matured_tranche_ok() {
  let d = test_datum()
  let input = vault_input(d, 5_000_000)
  let tx =
    make_tx(
      [input],
      [pay_output(beneficiary_pkh, 2_000_000), continuing_output(remaining_datum(), 3_000_000)],
      [beneficiary_pkh],
      1500,
    )
  tranche_vault.spend(
    Some(d),
    Claim { index: 0, milestone_preimage: None },
    input.output_reference,
    tx,
  )
}

// H2: claim the final remaining tranche; the vault closes.
test claim_final_tranche_ok() {
  let d = remaining_datum()
  let input = vault_input(d, 3_000_000)
  let tx = make_tx([input], [pay_output(beneficiary_pkh, 3_000_000)], [beneficiary_pkh], 2500)
  tranche_vault.spend(
    Some(d),
    Claim { index: 0, milestone_preimage: None },
    input.output_reference,
    tx,
  )
}

// H3: reclaim after deadline + grace recovers the remainder.
test reclaim_after_grace_ok() {
  let d = test_datum()
  let input = vault_input(d, 5_000_000)
  let tx = make_tx([input], [pay_output(funder_pkh, 5_000_000)], [funder_pkh], 3000)
  tranche_vault.spend(Some(d), Reclaim, input.output_reference, tx)
}

// H4: a milestone-gated tranche claims against the correct preimage.
test claim_with_milestone_preimage_ok() {
  let d =
    VaultDatum {
      ..test_datum(),
      tranches: [
        Tranche {
          amount: 2_000_000,
          release_time: 1000,
          milestone_hash: Some(blake2b_256("milestone-1-delivered")),
        },
      ],
      deadline: 1000,
    }
  let input = vault_input(d, 2_000_000)
  let tx = make_tx([input], [pay_output(beneficiary_pkh, 2_000_000)], [beneficiary_pkh], 1500)
  tranche_vault.spend(
    Some(d),
    Claim { index: 0, milestone_preimage: Some("milestone-1-delivered") },
    input.output_reference,
    tx,
  )
}

// A1: claiming before the release time fails.
test claim_before_release_fails() fail {
  let d = test_datum()
  let input = vault_input(d, 5_000_000)
  let tx =
    make_tx(
      [input],
      [pay_output(beneficiary_pkh, 2_000_000), continuing_output(remaining_datum(), 3_000_000)],
      [beneficiary_pkh],
      500,
    )
  tranche_vault.spend(
    Some(d),
    Claim { index: 0, milestone_preimage: None },
    input.output_reference,
    tx,
  )
}

// A2: claiming without the beneficiary's authorization fails (funder signed).
test claim_wrong_signer_fails() fail {
  let d = test_datum()
  let input = vault_input(d, 5_000_000)
  let tx =
    make_tx(
      [input],
      [pay_output(beneficiary_pkh, 2_000_000), continuing_output(remaining_datum(), 3_000_000)],
      [funder_pkh],
      1500,
    )
  tranche_vault.spend(
    Some(d),
    Claim { index: 0, milestone_preimage: None },
    input.output_reference,
    tx,
  )
}

// A2b: an unrelated third party cannot claim either.
test claim_by_attacker_fails() fail {
  let d = test_datum()
  let input = vault_input(d, 5_000_000)
  let tx =
    make_tx(
      [input],
      [pay_output(attacker_pkh, 2_000_000), continuing_output(remaining_datum(), 3_000_000)],
      [attacker_pkh],
      1500,
    )
  tranche_vault.spend(
    Some(d),
    Claim { index: 0, milestone_preimage: None },
    input.output_reference,
    tx,
  )
}

// A3: double-claim — after tranche 0 is removed, claiming index 1 (the old
// second position) against the shrunk datum fails; the tranche is gone.
test double_claim_fails() fail {
  let d = remaining_datum()
  let input = vault_input(d, 3_000_000)
  let tx = make_tx([input], [pay_output(beneficiary_pkh, 3_000_000)], [beneficiary_pkh], 2500)
  tranche_vault.spend(
    Some(d),
    Claim { index: 1, milestone_preimage: None },
    input.output_reference,
    tx,
  )
}

// A4: value leak — a continuing output short of the remaining tranches fails.
test claim_value_leak_fails() fail {
  let d = test_datum()
  let input = vault_input(d, 5_000_000)
  let tx =
    make_tx(
      [input],
      [pay_output(beneficiary_pkh, 2_000_000), continuing_output(remaining_datum(), 2_999_999)],
      [beneficiary_pkh],
      1500,
    )
  tranche_vault.spend(
    Some(d),
    Claim { index: 0, milestone_preimage: None },
    input.output_reference,
    tx,
  )
}

// A4b: paying the beneficiary less than the tranche amount fails.
test claim_underpaid_beneficiary_fails() fail {
  let d = test_datum()
  let input = vault_input(d, 5_000_000)
  let tx =
    make_tx(
      [input],
      [pay_output(beneficiary_pkh, 1_999_999), continuing_output(remaining_datum(), 3_000_000)],
      [beneficiary_pkh],
      1500,
    )
  tranche_vault.spend(
    Some(d),
    Claim { index: 0, milestone_preimage: None },
    input.output_reference,
    tx,
  )
}

// A5: datum tamper — swapping the beneficiary in the continuing datum fails.
test claim_datum_tamper_fails() fail {
  let d = test_datum()
  let input = vault_input(d, 5_000_000)
  let tampered =
    VaultDatum { ..remaining_datum(), beneficiary: VerificationKey(attacker_pkh) }
  let tx =
    make_tx(
      [input],
      [pay_output(beneficiary_pkh, 2_000_000), continuing_output(tampered, 3_000_000)],
      [beneficiary_pkh],
      1500,
    )
  tranche_vault.spend(
    Some(d),
    Claim { index: 0, milestone_preimage: None },
    input.output_reference,
    tx,
  )
}

// A5b: inflating a remaining tranche amount in the continuing datum fails.
test claim_inflated_remaining_fails() fail {
  let d = test_datum()
  let input = vault_input(d, 5_000_000)
  let tampered =
    VaultDatum {
      ..test_datum(),
      tranches: [Tranche { amount: 4_000_000, release_time: 2000, milestone_hash: None }],
    }
  let tx =
    make_tx(
      [input],
      [pay_output(beneficiary_pkh, 2_000_000), continuing_output(tampered, 4_000_000)],
      [beneficiary_pkh],
      1500,
    )
  tranche_vault.spend(
    Some(d),
    Claim { index: 0, milestone_preimage: None },
    input.output_reference,
    tx,
  )
}

// A6: reclaim inside the grace window fails, even for a matured tranche.
test reclaim_before_grace_fails() fail {
  let d = test_datum()
  let input = vault_input(d, 5_000_000)
  // deadline 2000 + grace 500 = 2500; reclaim at 2400 must fail.
  let tx = make_tx([input], [pay_output(funder_pkh, 5_000_000)], [funder_pkh], 2400)
  tranche_vault.spend(Some(d), Reclaim, input.output_reference, tx)
}

// A6b: reclaim exactly at deadline + grace still fails (must be after).
test reclaim_at_grace_boundary_fails() fail {
  let d = test_datum()
  let input = vault_input(d, 5_000_000)
  let tx = make_tx([input], [pay_output(funder_pkh, 5_000_000)], [funder_pkh], 2500)
  tranche_vault.spend(Some(d), Reclaim, input.output_reference, tx)
}

// A7: reclaim signed by the beneficiary fails.
test reclaim_by_beneficiary_fails() fail {
  let d = test_datum()
  let input = vault_input(d, 5_000_000)
  let tx = make_tx([input], [pay_output(beneficiary_pkh, 5_000_000)], [beneficiary_pkh], 3000)
  tranche_vault.spend(Some(d), Reclaim, input.output_reference, tx)
}

// A8: a milestone-gated tranche rejects a wrong preimage.
test claim_wrong_milestone_preimage_fails() fail {
  let d =
    VaultDatum {
      ..test_datum(),
      tranches: [
        Tranche {
          amount: 2_000_000,
          release_time: 1000,
          milestone_hash: Some(blake2b_256("milestone-1-delivered")),
        },
      ],
      deadline: 1000,
    }
  let input = vault_input(d, 2_000_000)
  let tx = make_tx([input], [pay_output(beneficiary_pkh, 2_000_000)], [beneficiary_pkh], 1500)
  tranche_vault.spend(
    Some(d),
    Claim { index: 0, milestone_preimage: Some("not-the-milestone") },
    input.output_reference,
    tx,
  )
}

// A9: two vault UTxOs in one transaction fail (no cross-contamination).
test two_vault_inputs_fail() fail {
  let d = test_datum()
  let input = vault_input(d, 5_000_000)
  let other = second_vault_input(d, 5_000_000)
  let tx =
    make_tx(
      [input, other],
      [pay_output(beneficiary_pkh, 2_000_000), continuing_output(remaining_datum(), 3_000_000)],
      [beneficiary_pkh],
      1500,
    )
  tranche_vault.spend(
    Some(d),
    Claim { index: 0, milestone_preimage: None },
    input.output_reference,
    tx,
  )
}

// A10: a malformed schedule (non-increasing release times) cannot pay out.
test claim_malformed_schedule_fails() fail {
  let d =
    VaultDatum {
      ..test_datum(),
      tranches: [
        Tranche { amount: 2_000_000, release_time: 2000, milestone_hash: None },
        Tranche { amount: 3_000_000, release_time: 2000, milestone_hash: None },
      ],
    }
  let input = vault_input(d, 5_000_000)
  let tx =
    make_tx(
      [input],
      [
        pay_output(beneficiary_pkh, 2_000_000),
        continuing_output(
          VaultDatum {
            ..d,
            tranches: [Tranche { amount: 3_000_000, release_time: 2000, milestone_hash: None }],
          },
          3_000_000,
        ),
      ],
      [beneficiary_pkh],
      2500,
    )
  tranche_vault.spend(
    Some(d),
    Claim { index: 0, milestone_preimage: None },
    input.output_reference,
    tx,
  )
}

// A10b: a zero-amount tranche cannot pay out.
test claim_zero_amount_fails() fail {
  let d =
    VaultDatum {
      ..test_datum(),
      tranches: [Tranche { amount: 0, release_time: 1000, milestone_hash: None }],
      deadline: 1000,
    }
  let input = vault_input(d, 2_000_000)
  let tx = make_tx([input], [pay_output(beneficiary_pkh, 2_000_000)], [beneficiary_pkh], 1500)
  tranche_vault.spend(
    Some(d),
    Claim { index: 0, milestone_preimage: None },
    input.output_reference,
    tx,
  )
}

// A10c: an underfunded vault (value below the tranche sum) cannot pay out.
test claim_underfunded_vault_fails() fail {
  let d = test_datum()
  let input = vault_input(d, 4_000_000)
  let tx =
    make_tx(
      [input],
      [pay_output(beneficiary_pkh, 2_000_000), continuing_output(remaining_datum(), 3_000_000)],
      [beneficiary_pkh],
      1500,
    )
  tranche_vault.spend(
    Some(d),
    Claim { index: 0, milestone_preimage: None },
    input.output_reference,
    tx,
  )
}

// Claiming a non-final tranche without a continuing output fails.
test claim_without_continuing_output_fails() fail {
  let d = test_datum()
  let input = vault_input(d, 5_000_000)
  let tx = make_tx([input], [pay_output(beneficiary_pkh, 3_000_000)], [beneficiary_pkh], 2500)
  tranche_vault.spend(
    Some(d),
    Claim { index: 1, milestone_preimage: None },
    input.output_reference,
    tx,
  )
}
