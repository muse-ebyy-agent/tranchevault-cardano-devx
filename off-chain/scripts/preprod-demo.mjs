// TrancheVault preprod demo: create a 3-tranche vault and claim the first
// (already matured) tranche, against Cardano preprod via Koios.
//
//   node scripts/preprod-demo.mjs
//
// Wallets: the funder mnemonic is read from MNEMONIC_FILE (default
// ../../credentials/preprod-wallet.txt, "mnemonic: ..." line). The
// beneficiary wallet is generated once and stored next to it as
// preprod-beneficiary.txt (chmod 600). Never commit either file.
//
// Prints the script address and transaction hashes; record them in the
// README's preprod deployment section.

import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  deserializeAddress,
  KoiosProvider,
  MeshWallet,
  output,
  TxBuilder,
} from "@meshsdk/core";
import { slotStart } from "@contracts-library/meshjs";

import {
  claimParts,
  createVaultParts,
  getTrancheVaultValidator,
  vaultScriptAddress,
} from "../dist/index.js";
import { bundledBlueprint } from "../dist/contract.js";

const here = dirname(fileURLToPath(import.meta.url));
const credentialsDir = resolve(here, "../../../credentials");
const funderFile =
  process.env.MNEMONIC_FILE ?? resolve(credentialsDir, "preprod-wallet.txt");
const beneficiaryFile = resolve(credentialsDir, "preprod-beneficiary.txt");

function readMnemonic(path) {
  const line = readFileSync(path, "utf-8")
    .split("\n")
    .find((l) => l.startsWith("mnemonic:"));
  if (!line) throw new Error(`No mnemonic line in ${path}`);
  return line.slice("mnemonic:".length).trim().split(/\s+/);
}

function beneficiaryMnemonic() {
  if (existsSync(beneficiaryFile)) return readMnemonic(beneficiaryFile);
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  writeFileSync(
    beneficiaryFile,
    `mnemonic: ${words.join(" ")}\ncreated: ${new Date().toISOString()}\n`,
    { mode: 0o600 },
  );
  chmodSync(beneficiaryFile, 0o600);
  return words;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function confirmed(provider, txHash, tries = 90, ms = 2000) {
  for (let i = 0; i < tries; i++) {
    try {
      const utxos = await provider.fetchUTxOs(txHash);
      if (utxos.length > 0) return;
    } catch {
      // not indexed yet
    }
    await wait(ms);
  }
  throw new Error(`tx ${txHash} not confirmed in time`);
}

async function poll(fn, ok, tries = 60, ms = 2000) {
  let last;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await wait(ms);
  }
  throw new Error("timed out waiting for chain state");
}

function keyCredential(address) {
  const { pubKeyHash } = deserializeAddress(address);
  if (!pubKeyHash) throw new Error(`No payment key hash in ${address}`);
  return { kind: "key", hash: pubKeyHash };
}

async function main() {
  const provider = new KoiosProvider("preprod");
  const funder = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: readMnemonic(funderFile) },
  });
  const beneficiary = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: beneficiaryMnemonic() },
  });
  await funder.init();
  await beneficiary.init();
  const funderAddress = await funder.getChangeAddress();
  const beneficiaryAddress = await beneficiary.getChangeAddress();
  console.log(`Funder:      ${funderAddress}`);
  console.log(`Beneficiary: ${beneficiaryAddress}`);

  const compiledCode = getTrancheVaultValidator(bundledBlueprint);
  const scriptAddress = vaultScriptAddress(compiledCode, 0);
  console.log(`Script address (preprod): ${scriptAddress}`);

  const funderBuilder = new TxBuilder({ network: "preprod", provider });
  const beneficiaryBuilder = new TxBuilder({ network: "preprod", provider });

  // Fund the beneficiary with fee/collateral money if it is empty.
  const beneficiaryUtxos = await provider.fetchAddressUTxOs(beneficiaryAddress);
  const beneficiaryLovelace = beneficiaryUtxos.reduce(
    (acc, u) =>
      acc +
      BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? 0),
    0n,
  );
  if (beneficiaryLovelace < 5_000_000n) {
    console.log("Funding beneficiary with 10 tADA for fees/collateral...");
    const fund = await funderBuilder.build(
      [
        output({
          address: beneficiaryAddress,
          value: [{ unit: "lovelace", quantity: "10000000" }],
        }),
      ],
      { payer: funder },
    );
    await fund.sign();
    await fund.submit();
    console.log(`  funding tx: ${fund.txHash}`);
    await confirmed(provider, fund.txHash);
  }

  // 3 tranches: the first already matured, then +1h and +24h.
  const now = slotStart(funderBuilder, Date.now());
  const datum = {
    funder: keyCredential(funderAddress),
    beneficiary: keyCredential(beneficiaryAddress),
    tranches: [
      { amount: 2_000_000n, releaseTime: now - 120_000, milestoneHash: null },
      { amount: 3_000_000n, releaseTime: now + 3_600_000, milestoneHash: null },
      { amount: 5_000_000n, releaseTime: now + 86_400_000, milestoneHash: null },
    ],
    deadline: now + 86_400_000,
    graceMs: 7 * 86_400_000,
  };

  console.log("Creating vault (10 tADA locked)...");
  const create = await funderBuilder.build(
    createVaultParts({ datum, compiledCode }),
    { payer: funder },
  );
  await create.sign();
  await create.submit();
  console.log(`  create tx: ${create.txHash}`);
  await confirmed(provider, create.txHash);

  const vaultUtxos = await poll(
    () => provider.fetchAddressUTxOs(scriptAddress),
    (utxos) => utxos.some((u) => u.input.txHash === create.txHash),
  );
  const vaultUtxo = vaultUtxos.find((u) => u.input.txHash === create.txHash);

  console.log("Claiming tranche 1 (2 tADA)...");
  const claimFrom = slotStart(beneficiaryBuilder, Date.now());
  const claim = await beneficiaryBuilder.build(
    claimParts({
      vaultUtxo,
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
  console.log(`  claim tx: ${claim.txHash}`);
  await confirmed(provider, claim.txHash);

  const remaining = await provider.fetchAddressUTxOs(scriptAddress);
  console.log(
    `Vault UTxOs remaining at script address: ${remaining.length} (expect 1, holding tranches 2+3)`,
  );
  console.log("\nPreprod demo complete:");
  console.log(`  script address: ${scriptAddress}`);
  console.log(`  create tx:      ${create.txHash}`);
  console.log(`  claim tx:       ${claim.txHash}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
