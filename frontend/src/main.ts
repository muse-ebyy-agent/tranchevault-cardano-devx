// TrancheVault preprod frontend.
//
// Connect a CIP-30 wallet, create a milestone escrow vault, claim matured
// tranches, and reclaim after deadline + grace — all against Cardano
// preprod. Transaction building reuses the off-chain builders in
// ../../off-chain/src/tranche-vault.ts (ContractsLibrary composition), and
// the validator code comes from the bundled blueprint, exactly like the
// backend library: this page never reaches into on-chain sources.

import {
  BlockfrostProvider,
  BrowserWallet,
  deserializeAddress,
  deserializeDatum,
  KoiosProvider,
  TxBuilder,
  type UTxO,
} from "@meshsdk/core";
import { slotStart } from "@contracts-library/meshjs";

import { bundledBlueprint } from "../../off-chain/src/contract.js";
import {
  claimParts,
  createVaultParts,
  getTrancheVaultValidator,
  reclaimParts,
  vaultScriptAddress,
  type Tranche,
  type VaultDatum,
} from "../../off-chain/src/tranche-vault.js";

const compiledCode = getTrancheVaultValidator(bundledBlueprint!);
const scriptAddress = vaultScriptAddress(compiledCode, 0);

type Provider = KoiosProvider | BlockfrostProvider;

let wallet: BrowserWallet | null = null;
let walletAddress = "";
let provider: Provider = new KoiosProvider("preprod");

const el = (id: string) => document.getElementById(id)!;
const log = (msg: string) => {
  el("log").textContent += `${msg}\n`;
};

function currentProvider(): Provider {
  const key = (el("blockfrostKey") as HTMLInputElement).value.trim();
  provider = key ? new BlockfrostProvider(key) : new KoiosProvider("preprod");
  return provider;
}

function keyCredential(address: string) {
  const { pubKeyHash, scriptHash } = deserializeAddress(address);
  if (scriptHash) return { kind: "script", hash: scriptHash } as const;
  if (!pubKeyHash) throw new Error(`No payment credential in ${address}`);
  return { kind: "key", hash: pubKeyHash } as const;
}

async function connect(): Promise<void> {
  const wallets = BrowserWallet.getInstalledWallets();
  if (wallets.length === 0) {
    log("No CIP-30 wallet found. Install a Cardano wallet (e.g. Eternl, Lace) set to preprod.");
    return;
  }
  wallet = await BrowserWallet.enable(wallets[0].id);
  walletAddress = await wallet.getChangeAddress();
  el("walletStatus").textContent = `Connected: ${walletAddress}`;
  log(`Wallet connected (${wallets[0].name}): ${walletAddress}`);
  await refreshVaults();
}

function builder(): TxBuilder {
  return new TxBuilder({ network: "preprod", provider: currentProvider() });
}

async function submit(parts: Parameters<TxBuilder["build"]>[0]): Promise<string> {
  if (!wallet) throw new Error("Connect a wallet first");
  const built = await builder().build(parts, { payer: wallet });
  await built.sign();
  await built.submit();
  return built.txHash;
}

// --- Datum decoding (display only; builders take typed datums) ---

type DataConstr = { alternative: number; fields: unknown[] };

function asConstr(d: unknown): DataConstr {
  return d as DataConstr;
}
function asInt(d: unknown): number {
  return Number((d as { int: bigint }).int);
}
function asBytes(d: unknown): string {
  return (d as { bytes: string }).bytes;
}
function decodeCredential(d: unknown) {
  const c = asConstr(d);
  return c.alternative === 0
    ? ({ kind: "key", hash: asBytes(c.fields[0]) } as const)
    : ({ kind: "script", hash: asBytes(c.fields[0]) } as const);
}
function decodeDatum(utxo: UTxO): VaultDatum | null {
  if (!utxo.output.plutusData) return null;
  try {
    const d = asConstr(deserializeDatum(utxo.output.plutusData));
    const tranches = (d.fields[2] as { list: unknown[] }).list.map((t) => {
      const tc = asConstr(t);
      const hash = asConstr(tc.fields[2]);
      return {
        amount: BigInt(asInt(tc.fields[0])),
        releaseTime: asInt(tc.fields[1]),
        milestoneHash: hash.alternative === 0 ? asBytes(hash.fields[0]) : null,
      } satisfies Tranche;
    });
    return {
      funder: decodeCredential(d.fields[0]),
      beneficiary: decodeCredential(d.fields[1]),
      tranches,
      deadline: asInt(d.fields[3]),
      graceMs: asInt(d.fields[4]),
    };
  } catch {
    return null;
  }
}

function fmtAda(lovelace: bigint): string {
  return `${Number(lovelace) / 1_000_000} ADA`;
}
function fmtTime(ms: number): string {
  return new Date(ms).toLocaleString();
}

async function refreshVaults(): Promise<void> {
  const list = el("vaults");
  list.innerHTML = "Loading vaults...";
  const utxos = await currentProvider().fetchAddressUTxOs(scriptAddress);
  if (utxos.length === 0) {
    list.innerHTML = "<p>No vaults at the script address yet. Create one below.</p>";
    return;
  }
  list.innerHTML = "";
  const now = Date.now();
  for (const utxo of utxos) {
    const datum = decodeDatum(utxo);
    const card = document.createElement("div");
    card.className = "vault";
    if (!datum) {
      card.textContent = `UTxO ${utxo.input.txHash}#${utxo.input.outputIndex} (undecodable datum)`;
      list.appendChild(card);
      continue;
    }
    const mine =
      walletAddress &&
      keyCredential(walletAddress).hash === datum.beneficiary.hash;
    const funderMine =
      walletAddress && keyCredential(walletAddress).hash === datum.funder.hash;
    let html = `<strong>Vault</strong> ${utxo.input.txHash.slice(0, 12)}...#${utxo.input.outputIndex}<br>`;
    datum.tranches.forEach((t, i) => {
      const matured = now >= t.releaseTime;
      html += `Tranche ${i + 1}: ${fmtAda(t.amount)} — releases ${fmtTime(t.releaseTime)} ${matured ? "(matured)" : ""} ${t.milestoneHash ? "(milestone-gated)" : ""}`;
      if (matured && mine) {
        html += ` <button data-claim="${i}">Claim</button>`;
      }
      html += "<br>";
    });
    html += `Deadline ${fmtTime(datum.deadline)}, grace ${datum.graceMs / 86_400_000} days.`;
    if (funderMine && now > datum.deadline + datum.graceMs) {
      html += ` <button data-reclaim="1">Reclaim remainder</button>`;
    }
    card.innerHTML = html;
    card.querySelectorAll("[data-claim]").forEach((btn) => {
      btn.addEventListener("click", () =>
        claim(utxo, datum, Number((btn as HTMLElement).dataset.claim)),
      );
    });
    card.querySelectorAll("[data-reclaim]").forEach((btn) => {
      btn.addEventListener("click", () => reclaim(utxo, datum));
    });
    list.appendChild(card);
  }
}

async function claim(utxo: UTxO, datum: VaultDatum, index: number): Promise<void> {
  try {
    const tranche = datum.tranches[index];
    let preimage: string | null = null;
    if (tranche.milestoneHash) {
      const text = prompt("Milestone preimage (text):") ?? "";
      preimage = [...new TextEncoder().encode(text)]
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
    }
    const validFrom = slotStart(builder(), Date.now());
    const txHash = await submit(
      claimParts({
        vaultUtxo: utxo,
        datum,
        index,
        compiledCode,
        beneficiaryAddress: walletAddress,
        validFrom,
        milestonePreimageHex: preimage,
      }),
    );
    log(`Claim submitted: ${txHash}`);
    await refreshVaults();
  } catch (err) {
    log(`Claim failed: ${err instanceof Error ? err.message : err}`);
  }
}

async function reclaim(utxo: UTxO, datum: VaultDatum): Promise<void> {
  try {
    const validFrom = slotStart(builder(), Date.now());
    const txHash = await submit(
      reclaimParts({ vaultUtxo: utxo, datum, compiledCode, validFrom }),
    );
    log(`Reclaim submitted: ${txHash}`);
    await refreshVaults();
  } catch (err) {
    log(`Reclaim failed: ${err instanceof Error ? err.message : err}`);
  }
}

function trancheRow(): HTMLDivElement {
  const row = document.createElement("div");
  row.className = "tranche-row";
  row.innerHTML = `
    <label>Amount (ADA) <input type="number" step="0.1" min="0.1" class="t-amount" value="2"></label>
    <label>Release <input type="datetime-local" class="t-release"></label>
    <button type="button" class="t-remove">Remove</button>`;
  row.querySelector(".t-remove")!.addEventListener("click", () => row.remove());
  return row;
}

async function create(): Promise<void> {
  try {
    if (!wallet) throw new Error("Connect a wallet first");
    const beneficiaryAddress = (
      el("beneficiary") as HTMLInputElement
    ).value.trim();
    if (!beneficiaryAddress) throw new Error("Beneficiary address required");
    const rows = [...document.querySelectorAll(".tranche-row")];
    const tranches: Tranche[] = rows.map((row) => {
      const amountAda = Number(
        (row.querySelector(".t-amount") as HTMLInputElement).value,
      );
      const release = (
        row.querySelector(".t-release") as HTMLInputElement
      ).value;
      if (!release) throw new Error("Every tranche needs a release time");
      return {
        amount: BigInt(Math.round(amountAda * 1_000_000)),
        releaseTime: new Date(release).getTime(),
        milestoneHash: null,
      };
    });
    tranches.sort((a, b) => a.releaseTime - b.releaseTime);
    const graceDays = Number((el("graceDays") as HTMLInputElement).value || 7);
    const datum: VaultDatum = {
      funder: keyCredential(walletAddress),
      beneficiary: keyCredential(beneficiaryAddress),
      tranches,
      deadline: tranches[tranches.length - 1].releaseTime,
      graceMs: graceDays * 86_400_000,
    };
    const txHash = await submit(createVaultParts({ datum, compiledCode }));
    log(`Vault created: ${txHash}`);
    await refreshVaults();
  } catch (err) {
    log(`Create failed: ${err instanceof Error ? err.message : err}`);
  }
}

el("scriptAddress").textContent = scriptAddress;
el("connect").addEventListener("click", connect);
el("refresh").addEventListener("click", refreshVaults);
el("create").addEventListener("click", create);
el("addTranche").addEventListener("click", () =>
  el("trancheRows").appendChild(trancheRow()),
);
el("trancheRows").appendChild(trancheRow());
refreshVaults().catch((err) => log(`Load failed: ${err}`));
