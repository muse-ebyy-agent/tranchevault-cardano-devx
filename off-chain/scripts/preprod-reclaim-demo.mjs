// TrancheVault preprod reclaim demo: create a short-lived vault, prove an
// early claim is rejected, wait out deadline + grace, and reclaim.
//
//   node scripts/preprod-reclaim-demo.mjs
//
// Uses the same funder/beneficiary wallets as preprod-demo.mjs.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  deserializeAddress,
  KoiosProvider,
  MeshWallet,
  output,
  spend,
  TxBuilder,
  validity,
} from "@meshsdk/core";
import { authorizationParts, slotStart } from "@contracts-library/meshjs";

import {
  claimRedeemer,
  createVaultParts,
  getTrancheVaultValidator,
  reclaimParts,
  vaultScript,
  vaultScriptAddress,
} from "../dist/index.js";
import { bundledBlueprint } from "../dist/contract.js";

const here = dirname(fileURLToPath(import.meta.url));
const credentialsDir = resolve(here, "../../../credentials");

function readMnemonic(path) {
  const line = readFileSync(path, "utf-8")
    .split("\n")
    .find((l) => l.startsWith("mnemonic:"));
  if (!line) throw new Error(`No mnemonic line in ${path}`);
  return line.slice("mnemonic:".length).trim().split(/\s+/);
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
    key: {
      type: "mnemonic",
      words: readMnemonic(resolve(credentialsDir, "preprod-wallet.txt")),
    },
  });
  const beneficiary = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: {
      type: "mnemonic",
      words: readMnemonic(resolve(credentialsDir, "preprod-beneficiary.txt")),
    },
  });
  await funder.init();
  await beneficiary.init();
  const funderAddress = await funder.getChangeAddress();
  const beneficiaryAddress = await beneficiary.getChangeAddress();

  const compiledCode = getTrancheVaultValidator(bundledBlueprint);
  const scriptAddress = vaultScriptAddress(compiledCode, 0);
  const funderBuilder = new TxBuilder({ network: "preprod", provider });
  const beneficiaryBuilder = new TxBuilder({ network: "preprod", provider });

  // Short vault: one 2 tADA tranche releasing in 90 s, grace 30 s.
  const now = slotStart(funderBuilder, Date.now());
  const datum = {
    funder: keyCredential(funderAddress),
    beneficiary: keyCredential(beneficiaryAddress),
    tranches: [
      { amount: 2_000_000n, releaseTime: now + 90_000, milestoneHash: null },
    ],
    deadline: now + 90_000,
    graceMs: 30_000,
  };

  console.log("Creating short vault (2 tADA, release +90s, grace 30s)...");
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

  // Early claim attempt (hand-assembled, validity = now): the validator must
  // reject it during script evaluation.
  console.log("Attempting early claim (must be rejected)...");
  let rejected = false;
  try {
    const earlyFrom = slotStart(beneficiaryBuilder, Date.now());
    const early = await beneficiaryBuilder.build(
      [
        spend.plutus({
          utxo: vaultUtxo,
          script: vaultScript(compiledCode),
          redeemer: { data: claimRedeemer(0) },
        }),
        output({
          address: beneficiaryAddress,
          value: [{ unit: "lovelace", quantity: "2000000" }],
        }),
        authorizationParts(datum.beneficiary, undefined),
        validity({ from: earlyFrom }),
      ],
      { payer: beneficiary },
    );
    await early.sign();
    await early.submit();
    await confirmed(provider, early.txHash, 10, 1000);
  } catch (err) {
    rejected = true;
    console.log(`  early claim rejected as expected (${String(err).slice(0, 120)}...)`);
  }
  if (!rejected) throw new Error("early claim was NOT rejected — validator bug");

  // Wait out deadline + grace in CHAIN time (the indexer tip can lag the
  // local clock; a validity bound ahead of the tip is rejected as
  // OutsideValidityInterval), then reclaim as the funder.
  const reclaimAt = datum.deadline + datum.graceMs + 2_000;
  let chainNowMs = 0;
  for (let i = 0; i < 120; i++) {
    const block = await provider.fetchLatestBlock();
    chainNowMs = Number(block.time) * 1000;
    if (chainNowMs > reclaimAt) break;
    if (i === 0) {
      console.log(
        `Waiting for chain time to pass deadline + grace (tip ${new Date(chainNowMs).toISOString()})...`,
      );
    }
    await wait(3000);
  }
  if (chainNowMs <= reclaimAt) throw new Error("chain time never passed deadline + grace");
  const reclaimFrom = slotStart(funderBuilder, chainNowMs);
  const reclaim = await funderBuilder.build(
    reclaimParts({ vaultUtxo, datum, compiledCode, validFrom: reclaimFrom }),
    { payer: funder },
  );
  await reclaim.sign();
  await reclaim.submit();
  console.log(`  reclaim tx: ${reclaim.txHash}`);
  await confirmed(provider, reclaim.txHash);

  const remaining = await provider.fetchAddressUTxOs(scriptAddress);
  const stillThere = remaining.some((u) => u.input.txHash === create.txHash);
  console.log(`Short vault UTxO still at script address: ${stillThere} (expect false)`);
  console.log("\nPreprod reclaim demo complete:");
  console.log(`  script address: ${scriptAddress}`);
  console.log(`  create tx:      ${create.txHash}`);
  console.log(`  reclaim tx:     ${reclaim.txHash}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
