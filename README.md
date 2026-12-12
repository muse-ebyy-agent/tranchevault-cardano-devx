# TrancheVault — Milestone Escrow on Cardano

Milestone escrow for freelance and grant payments: a funder locks ADA in a
single Aiken validator with a tranche schedule; the beneficiary claims each
tranche once it matures; the funder can reclaim whatever remains only after
the final deadline plus a grace period. Built for the Cardano DevX Hackathon
with `cardano-init` + ContractsLibrary.

## Problem

Freelance and grant payments on Cardano are all-or-nothing: either the payer
sends everything up front (and trusts the recipient), or pays after delivery
(and the recipient trusts the payer). Milestone-based work needs a third
option: funds locked visibly on-chain, released in tranches as each milestone
matures, with a fair reclaim path if the work stalls.

## Solution

TrancheVault locks ADA in one validator UTxO with a tranche schedule in its
inline datum. The beneficiary claims each tranche once its release time
passes (optionally proving a milestone hash preimage). The funder can reclaim
whatever remains only after the final deadline plus a grace period. Every
payout is rule-driven; there is no intermediary who can freeze, skim, or
redirect funds. Double-claims are impossible by construction: claiming a
tranche spends the UTxO and recreates it with that tranche removed.

The eUTxO model fits escrow well: tranche state is explicit in the datum,
one UTxO is consumed per claim, and validation is deterministic.

## How it works

- **Datum** (inline): funder, beneficiary (both `Credential`s), remaining
  tranches `(amount, release_time, milestone_hash?)`, final deadline, grace
  period. Times are POSIX milliseconds.
- **Claim(index, preimage?)**: beneficiary-authorized; validity interval
  starts at or after the tranche's release time; a milestone-gated tranche
  requires `blake2b_256(preimage) == milestone_hash`; the beneficiary
  receives at least the tranche amount; exactly one continuing output
  carries the datum minus that tranche (or none, when the last tranche is
  claimed), funded with at least the sum of the remaining tranches.
- **Reclaim**: funder-authorized; validity interval starts strictly after
  deadline + grace; the vault closes completely. The grace period protects
  the beneficiary: a matured-but-unclaimed tranche cannot be reclaimed
  inside it.

Full specification: [`spec/tranchevault.md`](spec/tranchevault.md).

## Built with ContractsLibrary

Scaffolded with `cardano-init --on-chain aiken --off-chain meshjs --devnet
yaci` (first commit of this repository) and composed with the Cardano
ContractsLibrary:

- **On-chain** (`input-output-hk/contracts-library-aiken` v0.2.0):
  authorization of both actions goes through
  `contracts_library/authorization.is_authorized`, so funder and beneficiary
  are pluggable `Credential`s (key or script) exactly as in the library's
  linear-vesting contract; time is read as the finite lower bound of the
  validity range in POSIX milliseconds, following
  `contracts_library/vesting`. TrancheVault generalizes the library's single
  linear vesting schedule into N independently claimable tranches with
  opposing claim/reclaim rights, milestone hash gates, and a grace period.
- **Off-chain** (`@contracts-library/meshjs` v0.2.0): transaction builders
  in `off-chain/src/tranche-vault.ts` mirror the library's vesting builders —
  `authorizationParts` for credential satisfaction, `credentialToData` /
  `option` for encoding, `slotStart` for validity bounds. The builders
  reject early claims, gated claims without a preimage, reclaims inside the
  grace window, and malformed or underfunded vaults before building.

New work by the team: the tranche validator, its test suite, the
create/claim/reclaim builders, the devnet e2e test, and the preprod demo.
Library components are identified above and in code comments at each use
site.

## Run it

Prerequisites: Aiken v1.1.24, just, Node 22+, Yaci DevKit
(`npm install -g @bloxbean/yaci-devkit`) for the devnet tests.

```bash
just build   # Aiken validators -> blueprint/plutus.json, then MeshJS bundle
just test    # Aiken tests + MeshJS unit tests + Yaci devnet e2e (create ->
             # claim -> early claim rejected -> reclaim after grace)
```

Preprod demo (creates a 3-tranche vault on Cardano preprod via Koios and
claims the first tranche; needs a funded preprod wallet mnemonic file — see
the script header):

```bash
just build
cd off-chain && node scripts/preprod-demo.mjs
```

### Frontend (preprod dApp, one command)

```bash
just build     # blueprint + off-chain bundle the page imports
just frontend  # bundle + serve at http://localhost:5173
```

Open the page, connect a CIP-30 wallet set to **preprod** (Eternl, Lace, …),
and create / claim / reclaim vaults against the live script address below.
Vaults already on preprod are listed with their decoded datum — tranche
amounts, release times, matured/locked status, and claim/reclaim buttons
when the connected wallet is the beneficiary/funder. Chain access defaults
to the public Koios preprod API (no key needed); paste a Blockfrost preprod
project id in the page to use your own provider instead
(`frontend/.env.example` documents the variable; never commit a real key).

### Demo walkthrough

[`demo.mp4`](demo.mp4) is a ~80-second walkthrough: problem, validator
design, ContractsLibrary composition, the live preprod transactions below,
and the test suite. [`pitch.pdf`](pitch.pdf) is the Business Phase pitch
deck. To reproduce the on-chain flow yourself: `just frontend`, create a
2-tranche vault with the first release a minute out, claim it once matured,
then create a short vault and watch an early claim fail while a reclaim
after deadline + grace succeeds (or run the scripted version:
`off-chain/scripts/preprod-reclaim-demo.mjs`).

### Repository layout

```
on-chain/    Aiken validator (validators/tranche_vault.ak) + tests
off-chain/   MeshJS builders (src/tranche-vault.ts), CLI, unit + devnet e2e tests,
             preprod demo scripts
devnet/      Yaci DevKit integration test harness
frontend/    Preprod dApp (esbuild bundle, static serve, CIP-30)
spec/        Protocol specification the code is reviewed against
blueprint/   CIP-57 Plutus blueprint produced by `just build`
```

## Preprod deployment

- **Script address** (preprod): `addr_test1wqe7xmqm47y3r8jcxy4tysayr2hv82g2yumuavagx3l4dxsfz2qzv`
- **Script hash**: the payment credential of the address above
  (spending validator only — TrancheVault has no minting policy, so there is
  no policy ID; the vault locks plain ADA).
- **Demo vault** (10 tADA, 3 tranches):
  - create: [`35d040ef19bba0d21fb6b69e768b11037f1bc93343ae400595d2b6afc179cd3c`](https://preprod.cardanoscan.io/transaction/35d040ef19bba0d21fb6b69e768b11037f1bc93343ae400595d2b6afc179cd3c)
  - claim tranche 1 (2 tADA): [`34e44985b389d7efa9b2df748e80dbb7aca35f560999424d92950472abf596f3`](https://preprod.cardanoscan.io/transaction/34e44985b389d7efa9b2df748e80dbb7aca35f560999424d92950472abf596f3)
  - the continuing vault UTxO (8 tADA, tranches 2+3) sits at the script
    address above.
- **Reclaim demo** (short vault, 2 tADA, release +90 s, grace 30 s):
  - create: [`09ea772cfa0637e2d94358123cef662c826e3585b1535cfd6287c5de2ac815f1`](https://preprod.cardanoscan.io/transaction/09ea772cfa0637e2d94358123cef662c826e3585b1535cfd6287c5de2ac815f1)
  - an early claim attempt was rejected by the validator during script
    evaluation (no transaction landed);
  - reclaim after deadline + grace: [`1a002ab53dbb8de7c2440a3a4294df4921c2ff5fb3430f82aaa2ca47839e8986`](https://preprod.cardanoscan.io/transaction/1a002ab53dbb8de7c2440a3a4294df4921c2ff5fb3430f82aaa2ca47839e8986)
  - reproduce with `node scripts/preprod-reclaim-demo.mjs` in `off-chain/`.

## Testing

- `aiken check` — 21 TrancheVault tests: happy-path claims (matured, final,
  milestone preimage), reclaim after grace; adversarial failures: early
  claim, wrong claimant (funder and third party), double-claim, value leak,
  underpaid beneficiary, datum tampering (beneficiary swap, inflated
  remaining tranche), reclaim before/at the grace boundary, reclaim by the
  beneficiary, wrong milestone preimage, two vault inputs in one
  transaction, malformed schedules (non-increasing release times, zero
  amount), underfunded vault, missing continuing output.
- MeshJS unit tests (19) — datum validation mirroring the on-chain checks,
  encoding, and builder rejections.
- Devnet e2e (Yaci) — full round-trip: create → claim → validator rejects an
  early claim → reclaim after deadline + grace → script address empty.
- Preprod — the demo above, verified on-chain via Koios/Cardanoscan.

## Business model

Escrow is a product: a small fee per vault (0.5–1% of the escrowed amount)
or a subscription for freelance platforms that embed TrancheVault as their
payout rail. Cross-border freelance payments are a large market whose escrow
today is held by expensive intermediaries; TrancheVault replaces them with a
validator anyone can audit. Roadmap: mainnet deployment after an expanded
audit test pass, a hosted frontend, and a pilot with Indonesian freelance
communities.

## Team

Solo entry by **Andrean** (Indonesia), built with an AI coding agent (Putri)
under his direction — `cardano-init` is agent-native by design. Design
decisions, review, and the recorded presentation are his. All project code
was written after the hackathon opened on 10 Dec 2026; the first commit is
the unmodified `cardano-init` scaffold.

## License

Apache-2.0.
