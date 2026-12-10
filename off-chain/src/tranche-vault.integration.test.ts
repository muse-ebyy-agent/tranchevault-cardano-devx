import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  deserializeAddress,
  MeshWallet,
  output,
  spend,
  TxBuilder,
  validity,
  YaciProvider,
} from "@meshsdk/core";
import { authorizationParts, slotStart } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import { bundledBlueprint, hasBundledBlueprint } from "./blueprint.js";
import { resolveNetwork } from "./node.js";
import {
  claimParts,
  claimRedeemer,
  createVaultParts,
  getTrancheVaultValidator,
  reclaimParts,
  vaultScript,
  vaultScriptAddress,
  type VaultDatum,
} from "./tranche-vault.js";

// End-to-end TrancheVault round-trip against a real local devnet (Yaci
// DevKit): create a 2-tranche vault, claim the matured tranche, watch an
// early claim of the second tranche get rejected by the validator, then
// reclaim the remainder after deadline + grace. Gated like the GiftCard
// integration test: runs only with a live devnet (INDEXER_URL) and a bundled
// blueprint; otherwise it skips so `just test` stays green without one.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function poll<T>(
  fn: () => Promise<T>,
  ok: (v: T) => boolean,
  tries = 60,
  ms = 1000,
): Promise<T> {
  let last!: T;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await wait(ms);
  }
  throw new Error("timed out waiting for the devnet to reach the expected state");
}

async function confirmed(
  provider: YaciProvider,
  txHash: string,
  tries = 60,
  ms = 1000,
): Promise<void> {
  for (let i = 0; i < tries; i++) {
    try {
      const utxos = await provider.fetchUTxOs(txHash);
      if (utxos.length > 0) return;
    } catch {
      // not indexed yet — keep waiting
    }
    await wait(ms);
  }
  throw new Error(`tx ${txHash} was not confirmed on the devnet in time`);
}

async function freshWallet(provider: YaciProvider): Promise<MeshWallet> {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  // Yaci topup amounts are in ADA: collateral UTxO + funds UTxO. The faucet
  // serializes on its own UTxOs, so concurrent topups (parallel test files)
  // can fail with "Topup failed" — retry until each lands.
  for (const ada of ["10", "10000"]) {
    let topped = false;
    for (let attempt = 1; attempt <= 15 && !topped; attempt++) {
      try {
        await provider.addressTopup(address, ada);
        topped = true;
      } catch {
        await wait(2000);
      }
    }
    if (!topped) throw new Error(`faucet topup of ${ada} ADA never landed`);
  }
  await poll(
    () => provider.fetchAddressUTxOs(address),
    (utxos) => utxos.length >= 2,
  );
  return wallet;
}

async function keyCredential(wallet: MeshWallet) {
  const { pubKeyHash } = deserializeAddress(await wallet.getChangeAddress());
  if (!pubKeyHash) throw new Error("wallet address has no payment key hash");
  return { kind: "key", hash: pubKeyHash } as const;
}

(canRun ? describe : describe.skip)(
  "TrancheVault round-trip on a Yaci devnet",
  () => {
    it(
      "creates a vault, claims a matured tranche, rejects an early claim, reclaims after grace",
      async () => {
        const provider = new YaciProvider(indexerUrl, adminUrl);
        const funder = await freshWallet(provider);
        const beneficiary = await freshWallet(provider);
        const funderAddress = await funder.getChangeAddress();
        const beneficiaryAddress = await beneficiary.getChangeAddress();

        const network = await resolveNetwork(
          {
            network: "preview",
            networkId: 0,
            provider: { kind: "yaci", url: indexerUrl, adminUrl },
            mnemonic: [],
          },
          provider,
        );
        const funderBuilder = new TxBuilder({ network, provider });
        const beneficiaryBuilder = new TxBuilder({ network, provider });
        const compiledCode = getTrancheVaultValidator(bundledBlueprint!);
        const scriptAddress = vaultScriptAddress(compiledCode, 0);

        // Schedule relative to devnet time: tranche 1 already matured,
        // tranche 2 matures in ~20 s; deadline at tranche 2, grace 5 s, so
        // the reclaim path opens ~25 s after creation.
        const now = slotStart(funderBuilder, Date.now());
        const datum: VaultDatum = {
          funder: await keyCredential(funder),
          beneficiary: await keyCredential(beneficiary),
          tranches: [
            { amount: 2_000_000n, releaseTime: now - 1_000, milestoneHash: null },
            { amount: 3_000_000n, releaseTime: now + 20_000, milestoneHash: null },
          ],
          deadline: now + 20_000,
          graceMs: 5_000,
        };

        // Create the vault.
        const create = await funderBuilder.build(
          createVaultParts({ datum, compiledCode }),
          { payer: funder },
        );
        await create.sign();
        await create.submit();
        await confirmed(provider, create.txHash);

        const vaultUtxos = await poll(
          () => provider.fetchAddressUTxOs(scriptAddress),
          (utxos) => utxos.length >= 1,
        );
        const vaultUtxo = vaultUtxos.find(
          (u) => u.input.txHash === create.txHash,
        );
        expect(vaultUtxo, "create tx should produce a vault UTxO").toBeDefined();

        // Claim the matured first tranche.
        const claimFrom = slotStart(beneficiaryBuilder, Date.now());
        const claim = await beneficiaryBuilder.build(
          claimParts({
            vaultUtxo: vaultUtxo!,
            datum,
            index: 0,
            compiledCode,
            beneficiaryAddress,
            validFrom: claimFrom,
          }),
          { payer: beneficiary },
        );
        await claim.sign();
        await claim.submit();
        await confirmed(provider, claim.txHash);

        // The vault continues with only tranche 2 (3 ADA + min-UTxO floor).
        const continued = await poll(
          () => provider.fetchAddressUTxOs(scriptAddress),
          (utxos) => utxos.some((u) => u.input.txHash === claim.txHash),
        );
        const continuedUtxo = continued.find(
          (u) => u.input.txHash === claim.txHash,
        )!;
        const remainingDatum: VaultDatum = {
          ...datum,
          tranches: [datum.tranches[1]],
        };

        // An early claim of tranche 2 must be rejected by the validator.
        // claimParts refuses to build it, so assemble the parts by hand with
        // a validity bound of "now" (before the release time): the builder's
        // script evaluation runs the real validator, which must refuse.
        const earlyFrom = slotStart(beneficiaryBuilder, Date.now());
        expect(earlyFrom).toBeLessThan(datum.tranches[1].releaseTime);
        let earlyRejected = false;
        try {
          const early = await beneficiaryBuilder.build(
            [
              spend.plutus({
                utxo: continuedUtxo,
                script: vaultScript(compiledCode),
                redeemer: { data: claimRedeemer(0) },
              }),
              output({
                address: beneficiaryAddress,
                value: [{ unit: "lovelace", quantity: "3000000" }],
              }),
              authorizationParts(remainingDatum.beneficiary, undefined),
              validity({ from: earlyFrom }),
            ],
            { payer: beneficiary },
          );
          await early.sign();
          await early.submit();
          await confirmed(provider, early.txHash, 10, 1000);
        } catch {
          earlyRejected = true;
        }
        expect(
          earlyRejected,
          "the validator must reject a claim before the release time",
        ).toBe(true);

        // Wait until deadline + grace has passed, then reclaim.
        const reclaimAt = datum.deadline + datum.graceMs + 2_000;
        const waitMs = reclaimAt - Date.now();
        if (waitMs > 0) await wait(waitMs);
        const reclaimFrom = slotStart(funderBuilder, Date.now());
        const reclaim = await funderBuilder.build(
          reclaimParts({
            vaultUtxo: continuedUtxo,
            datum: remainingDatum,
            compiledCode,
            validFrom: reclaimFrom,
          }),
          { payer: funder },
        );
        await reclaim.sign();
        await reclaim.submit();
        await confirmed(provider, reclaim.txHash);

        // The vault is closed: no UTxO remains at the script address.
        const after = await poll(
          () => provider.fetchAddressUTxOs(scriptAddress),
          (utxos) => utxos.length === 0,
        );
        expect(after).toHaveLength(0);
        expect(funderAddress).toMatch(/^addr_test/);
      },
      300_000,
    );
  },
);
