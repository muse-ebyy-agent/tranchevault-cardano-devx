import { deserializeAddress } from "@meshsdk/core";
import { slotStart } from "@contracts-library/meshjs";

import { hasBundledBlueprint, requireBundledBlueprint } from "./blueprint.js";
import {
  createTrancheContextFromEnv,
  loadEnv,
  topupOnDevnet,
} from "./node.js";
import {
  claimParts,
  createVaultParts,
  decodeVaultDatum,
  getTrancheVaultValidator,
  reclaimParts,
  vaultScriptAddress,
  type Tranche,
  type VaultDatum,
} from "./tranche-vault.js";

// TrancheVault CLI. Submits real transactions when the blueprint is bundled
// and the required environment variables are present (see .env.example);
// degrades to guidance otherwise.
//
//   npm start                                   # status
//   npx tsx src/cli.ts create <beneficiaryAddress> <ada:releaseOffsetSec,...> [graceDays]
//   npx tsx src/cli.ts claim <vaultTxHash> <trancheIndex>
//   npx tsx src/cli.ts reclaim <vaultTxHash>
//
// Example: create addr_test1... 2:60,3:3600,5:86400 7
// (2 ADA in 60 s, 3 ADA in 1 h, 5 ADA in 24 h; 7-day grace after deadline.)

function printStatus(): void {
  if (!hasBundledBlueprint()) {
    console.log("No blueprint bundled.");
    console.log(
      "Build the on-chain component first:  just -f ../on-chain/Justfile build",
    );
    return;
  }
  const compiledCode = getTrancheVaultValidator(requireBundledBlueprint());
  console.log("Bundled on-chain blueprint:");
  console.log(`  tranche_vault (spend): ${compiledCode.length} hex chars`);
  console.log(`  script address (test): ${vaultScriptAddress(compiledCode, 0)}`);
  console.log("");
  const env = loadEnv();
  if (env.ok) {
    console.log("Environment ready.");
    console.log("Run a transaction:");
    console.log("  npx tsx src/cli.ts create <beneficiaryAddress> <ada:offsetSec,...> [graceDays]");
    console.log("  npx tsx src/cli.ts claim <vaultTxHash> <trancheIndex>");
    console.log("  npx tsx src/cli.ts reclaim <vaultTxHash>");
  } else {
    console.log("To submit transactions, set the following (see .env.example):");
    for (const key of env.missing) console.log(`  - ${key}`);
  }
}

function requireEnv() {
  if (!hasBundledBlueprint()) {
    throw new Error(
      "No blueprint bundled. Build on-chain first: " +
        "just -f ../on-chain/Justfile build",
    );
  }
  const env = loadEnv();
  if (!env.ok) {
    throw new Error(
      `Missing required configuration: ${env.missing.join(", ")}. ` +
        "See .env.example.",
    );
  }
  return env.env;
}

function keyCredential(address: string) {
  const { pubKeyHash, scriptHash } = deserializeAddress(address);
  if (scriptHash) return { kind: "script", hash: scriptHash } as const;
  if (!pubKeyHash) throw new Error(`No payment credential in ${address}`);
  return { kind: "key", hash: pubKeyHash } as const;
}

async function context() {
  const env = requireEnv();
  const ctx = await createTrancheContextFromEnv({ env });
  const address = await ctx.wallet.getChangeAddress();
  const topped = await topupOnDevnet(ctx.provider, address, "10000");
  if (topped) console.log(`Funded ${address.slice(0, 20)}… from the devnet faucet.`);
  return { ...ctx, address };
}

async function create(
  beneficiaryAddress: string,
  schedule: string,
  graceDaysRaw?: string,
): Promise<void> {
  const { builder, wallet, compiledCode, address } = await context();
  const now = slotStart(builder, Date.now());
  const tranches: Tranche[] = schedule.split(",").map((part) => {
    const [ada, offsetSec] = part.split(":");
    if (!ada || !offsetSec) {
      throw new Error(`Bad schedule entry "${part}"; use <ada:offsetSec,...>`);
    }
    return {
      amount: BigInt(Math.round(Number(ada) * 1_000_000)),
      releaseTime: now + Number(offsetSec) * 1000,
      milestoneHash: null,
    };
  });
  tranches.sort((a, b) => a.releaseTime - b.releaseTime);
  const datum: VaultDatum = {
    funder: keyCredential(address),
    beneficiary: keyCredential(beneficiaryAddress),
    tranches,
    deadline: tranches[tranches.length - 1].releaseTime,
    graceMs: Number(graceDaysRaw ?? 7) * 86_400_000,
  };
  const built = await builder.build(createVaultParts({ datum, compiledCode }), {
    payer: wallet,
  });
  await built.sign();
  await built.submit();
  console.log("Vault created.");
  console.log(`  tx: ${built.txHash}`);
  console.log("Once confirmed, the beneficiary claims with:");
  console.log(`  npx tsx src/cli.ts claim ${built.txHash} 0`);
}

async function vaultFromTx(txHash: string) {
  const ctx = await context();
  const utxos = await ctx.provider.fetchUTxOs(txHash);
  const vaultUtxo = utxos.find((u) => u.output.address === ctx.scriptAddress);
  if (!vaultUtxo) {
    throw new Error(`No vault UTxO at the script address in tx ${txHash}.`);
  }
  const datum = decodeVaultDatum(vaultUtxo);
  if (!datum) throw new Error(`Vault UTxO in tx ${txHash} has no decodable datum.`);
  return { ...ctx, vaultUtxo, datum };
}

async function claim(txHash: string, indexRaw: string): Promise<void> {
  const { builder, wallet, compiledCode, address, vaultUtxo, datum } =
    await vaultFromTx(txHash);
  const built = await builder.build(
    claimParts({
      vaultUtxo,
      datum,
      index: Number(indexRaw),
      compiledCode,
      beneficiaryAddress: address,
      validFrom: slotStart(builder, Date.now()),
    }),
    { payer: wallet },
  );
  await built.sign();
  await built.submit();
  console.log(`Tranche ${indexRaw} claimed.`);
  console.log(`  tx: ${built.txHash}`);
}

async function reclaim(txHash: string): Promise<void> {
  const { builder, wallet, compiledCode, vaultUtxo, datum } =
    await vaultFromTx(txHash);
  const built = await builder.build(
    reclaimParts({
      vaultUtxo,
      datum,
      compiledCode,
      validFrom: slotStart(builder, Date.now()),
    }),
    { payer: wallet },
  );
  await built.sign();
  await built.submit();
  console.log("Vault reclaimed; remainder returned to the funder.");
  console.log(`  tx: ${built.txHash}`);
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  switch (command) {
    case undefined:
    case "status":
      printStatus();
      break;
    case "create":
      if (args.length < 2) {
        throw new Error("usage: create <beneficiaryAddress> <ada:offsetSec,...> [graceDays]");
      }
      await create(args[0]!, args[1]!, args[2]);
      break;
    case "claim":
      if (args.length < 2) throw new Error("usage: claim <vaultTxHash> <trancheIndex>");
      await claim(args[0]!, args[1]!);
      break;
    case "reclaim":
      if (args.length < 1) throw new Error("usage: reclaim <vaultTxHash>");
      await reclaim(args[0]!);
      break;
    default:
      throw new Error(`Unknown command "${command}". Use: status | create | claim | reclaim`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
