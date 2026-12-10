# TrancheVault protocol

Milestone escrow for freelance and grant payments on Cardano. A **funder**
locks ADA in a single validator UTxO with a tranche schedule; the
**beneficiary** claims each tranche once it matures; the funder can reclaim
whatever remains only after the final deadline plus a grace period. Every
payout is rule-driven — no intermediary can freeze, skim, or redirect funds.

## Overview

All-or-nothing payments force one side of a freelance engagement to trust the
other: pay up front and the payer carries the risk, pay on delivery and the
payee does. TrancheVault removes the trust requirement. The full amount is
locked visibly on-chain up front, released in tranches as each milestone's
release time passes, and returned to the funder only if the work stalls past
the deadline and grace period.

Double-claims are impossible by construction: claiming a tranche spends the
vault UTxO and recreates it with that tranche removed from the datum (UTxO
chaining). There is no state in which the same tranche can be paid twice.

## Actors

| Actor       | Role                                                                 |
|-------------|----------------------------------------------------------------------|
| Funder      | Creates and funds the vault; may reclaim after deadline + grace.     |
| Beneficiary | Claims each tranche after its release time (pull-based, one tx per claim). |

Both actors are identified by a `Credential` (ContractsLibrary pluggable
authorization): a verification key authorizes by signing the transaction, a
script credential by being invoked in it. The common case is two wallet keys.

## Assets

- **Locked ADA**: lovelace held at the `tranche_vault` script address. The
  vault UTxO value must cover the sum of the remaining tranches; any surplus
  stays locked until the vault closes.

## Validators

### `tranche_vault` (spending validator)

Datum (inline, on the vault UTxO):

```
VaultDatum {
  funder: Credential,
  beneficiary: Credential,
  tranches: List<Tranche>,   // remaining tranches only
  deadline: Int,             // POSIX milliseconds
  grace_ms: Int,             // reclaim blocked until deadline + grace_ms
}
Tranche { amount: Int (lovelace), release_time: Int (POSIX ms),
          milestone_hash: Option<ByteArray> }
```

Redeemers:

- `Claim { index, milestone_preimage }` — the beneficiary claims one matured
  tranche. The validator requires **all** of:
  1. the beneficiary credential is authorized in the transaction
     (`contracts_library/authorization.is_authorized`);
  2. the validity range has a finite lower bound `now >= tranche.release_time`
     (a claim before release fails);
  3. `index` is in range;
  4. if `milestone_hash` is set, `blake2b_256(milestone_preimage)` equals it;
  5. the beneficiary receives at least `tranche.amount` lovelace;
  6. exactly one continuing output to the same script address carries the
     input datum with that tranche removed (order preserved) and at least the
     sum of the remaining tranche amounts — unless it was the last tranche,
     in which case there is no continuing output and the vault closes;
  7. the datum is well-formed (non-empty tranches, positive amounts, strictly
     increasing release times, `deadline >=` last release time, `grace_ms >= 0`)
     and the input value covers the sum of all tranches;
  8. exactly one input in the transaction spends from this script address
     (no cross-contamination between two vaults in one transaction).

- `Reclaim` — the funder recovers everything left. The validator requires:
  1. the funder credential is authorized;
  2. finite lower bound `now > deadline + grace_ms` (reclaiming a
     matured-but-unclaimed tranche inside the grace window fails — the grace
     period protects the beneficiary);
  3. no continuing script output (the vault fully closes).

Any other redeemer or transaction shape fails.

## Transactions

- **Create**: funder pays `sum(tranches)` (+ min-ADA headroom) to the script
  address with the inline datum. Creation is off-chain; the validator
  re-checks datum well-formedness on every spend, so a malformed vault can
  never pay out incorrectly.
- **Claim**: beneficiary spends the vault UTxO with `Claim`, receives the
  tranche amount, and recreates the vault with the remaining tranches.
- **Reclaim**: after `deadline + grace_ms`, funder spends the vault UTxO with
  `Reclaim` and recovers the remainder.

## Invariants

- I1. A tranche is paid at most once (spent UTxO datum no longer contains it).
- I2. Only the beneficiary credential can claim; only the funder can reclaim.
- I3. No claim before its tranche's release time; no reclaim at or before
  `deadline + grace_ms`.
- I4. Value preservation: the continuing output always holds at least the sum
  of the remaining tranches; the beneficiary always receives at least the
  claimed amount. Value cannot leak to third parties or be created.
- I5. The continuing datum differs from the input datum only by the removal of
  the claimed tranche — funder, beneficiary, deadline, grace, order and amounts
  of remaining tranches cannot be tampered with.
- I6. A milestone-gated tranche pays only against its hash preimage.

## ContractsLibrary composition

This protocol composes the Cardano ContractsLibrary
(`input-output-hk/contracts-library-aiken` v0.2.0):

- **Authorization**: `contracts_library/authorization.is_authorized` decides
  both claim and reclaim authorization from `Credential`s, exactly as the
  library's linear-vesting contract does.
- **Time checks**: the finite-lower-bound reading of the validity range and
  the POSIX-millisecond convention follow `contracts_library/vesting`
  (`linear.ak`, `types.ak`). TrancheVault generalizes the library's single
  linear vesting schedule into N independently claimable tranches with
  opposing claim/reclaim rights and a grace period — that generalization,
  the tranche validator, its tests, the off-chain builders and the frontend
  are the new work of this project.
- **Off-chain**: transaction building uses MeshJS with
  `@contracts-library/meshjs` where its builders fit.

## Testing

Aiken unit tests cover the happy paths (claim a matured tranche, claim the
final tranche, reclaim after grace, milestone preimage claim) and the
adversarial cases that must fail: early claim, wrong claimant, missing or
underfunded continuing output, datum tampering, value leak, early reclaim
(including inside the grace window), reclaim by the beneficiary, wrong
milestone preimage, two vault inputs in one transaction, and malformed
datums. Devnet end-to-end tests run create → claim → reclaim against Yaci
DevKit; the preprod demo repeats the flow on the public testnet.
