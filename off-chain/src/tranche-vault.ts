// TrancheVault off-chain bindings: datum/redeemer encoding and transaction
// part builders for the `tranche_vault` validator (see spec/tranchevault.md).
//
// Composition with the Cardano ContractsLibrary (@contracts-library/meshjs):
// - authorization of claim/reclaim transactions goes through the library's
//   `authorizationParts`, the off-chain mirror of
//   `contracts_library/authorization.is_authorized` on-chain;
// - credentials and options are encoded with the library's `credentialToData`
//   and `option` helpers, and the builders follow the same PartEntry shape as
//   the library's linear-vesting builders (lock/claim/cancel parts).
// The tranche schedule builders themselves are this project's new work.
//
// CBOR constructor layout (must match the Aiken blueprint exactly):
//   Credential  = Constr 0 [vkh] (key) | Constr 1 [scripthash] (script)
//   Tranche     = Constr 0 [amount, release_time, Option<milestone_hash>]
//   VaultDatum  = Constr 0 [funder, beneficiary, [Tranche], deadline, grace_ms]
//   Claim       = Constr 0 [index, Option<milestone_preimage>]
//   Reclaim     = Constr 1 []

import {
  authorizationParts,
  credentialToData,
  option,
  type Credential,
  type ScriptAuthorizer,
} from "@contracts-library/meshjs";
import {
  applyCborEncoding,
  deserializeDatum,
  mConStr0,
  mConStr1,
  output,
  serializePlutusScript,
  spend,
  validity,
  type Data,
  type PartEntry,
  type UTxO,
} from "@meshsdk/core";

import { findValidator, LANGUAGE_VERSION, type Blueprint } from "./blueprint.js";

export type { Credential, ScriptAuthorizer };

/** One scheduled payment. Times are POSIX milliseconds. */
export interface Tranche {
  /** Lovelace paid when this tranche is claimed. */
  amount: bigint;
  /** POSIX ms at/after which the beneficiary may claim. */
  releaseTime: number;
  /** blake2b-256 hash (hex) of a milestone preimage, or null for ungated. */
  milestoneHash: string | null;
}

/** Vault state (inline datum). `tranches` holds only unclaimed tranches. */
export interface VaultDatum {
  funder: Credential;
  beneficiary: Credential;
  tranches: Tranche[];
  /** POSIX ms; reclaim opens after `deadline + graceMs`. */
  deadline: number;
  graceMs: number;
}

/** Default min-UTxO floor (lovelace) for the continuing vault output. */
export const DEFAULT_MIN_UTXO_LOVELACE = 1_500_000n;

/** Sum of tranche amounts (lovelace). */
export function sumTranches(tranches: Tranche[]): bigint {
  return tranches.reduce((acc, t) => acc + t.amount, 0n);
}

/**
 * Throws unless the datum is well-formed exactly as the validator requires
 * on claim: non-empty tranches, positive amounts, strictly increasing
 * release times, deadline at/after the last release, non-negative grace.
 * A vault that breaks this can never be claimed (only reclaimed after the
 * deadline), so builders reject it up front instead of locking funds.
 */
export function assertValidVaultDatum(datum: VaultDatum): void {
  if (datum.tranches.length === 0) {
    throw new Error("Invalid vault: tranches must be non-empty");
  }
  if (datum.graceMs < 0) {
    throw new Error("Invalid vault: graceMs must be non-negative");
  }
  let previousRelease = -Infinity;
  for (const t of datum.tranches) {
    if (t.amount <= 0n) {
      throw new Error("Invalid vault: every tranche amount must be positive");
    }
    if (t.releaseTime <= previousRelease) {
      throw new Error(
        "Invalid vault: release times must be strictly increasing",
      );
    }
    previousRelease = t.releaseTime;
  }
  if (datum.deadline < previousRelease) {
    throw new Error(
      "Invalid vault: deadline must be at or after the last release time",
    );
  }
}

export function trancheToData(t: Tranche): Data {
  return mConStr0([
    t.amount,
    t.releaseTime,
    option(t.milestoneHash, (h) => h),
  ]);
}

export function vaultDatumToData(d: VaultDatum): Data {
  return mConStr0([
    credentialToData(d.funder),
    credentialToData(d.beneficiary),
    d.tranches.map(trancheToData),
    d.deadline,
    d.graceMs,
  ]);
}

/** Claim redeemer; `milestonePreimageHex` is the preimage as hex, if gated. */
export function claimRedeemer(
  index: number,
  milestonePreimageHex: string | null = null,
): Data {
  return mConStr0([index, option(milestonePreimageHex, (p) => p)]);
}

/** Reclaim redeemer. */
export function reclaimRedeemer(): Data {
  return mConStr1([]);
}

/** The compiled `tranche_vault` spend validator from a blueprint. */
export function getTrancheVaultValidator(blueprint: Blueprint): string {
  return findValidator(blueprint, "tranche_vault.spend");
}

/**
 * Plutus V3 script object for the vault validator. Aiken emits
 * single-CBOR-encoded compiled code; MeshJS expects the double-encoded
 * form (the same `applyCborEncoding` step the ContractsLibrary vesting
 * builders apply to their pinned blueprint code).
 */
export function vaultScript(compiledCode: string) {
  return { code: applyCborEncoding(compiledCode), version: LANGUAGE_VERSION };
}

/** Bech32 script address of the vault validator (0 = test networks). */
export function vaultScriptAddress(
  compiledCode: string,
  networkId = 0,
): string {
  return serializePlutusScript(vaultScript(compiledCode), undefined, networkId)
    .address;
}

export interface CreateVaultParams {
  datum: VaultDatum;
  compiledCode: string;
  networkId?: number;
  /** Lovelace to lock; defaults to the tranche sum floored at min-UTxO. */
  lovelace?: bigint;
  minUtxoLovelace?: bigint;
}

/** Create: lock the tranche sum at the script with the inline datum. */
export function createVaultParts(p: CreateVaultParams): PartEntry[] {
  assertValidVaultDatum(p.datum);
  const minLovelace = p.minUtxoLovelace ?? DEFAULT_MIN_UTXO_LOVELACE;
  const total = sumTranches(p.datum.tranches);
  const lovelace = p.lovelace ?? (total < minLovelace ? minLovelace : total);
  if (lovelace < total) {
    throw new Error(
      `Invalid vault funding: ${lovelace} lovelace is below the tranche sum ${total}; an underfunded vault can never pay out`,
    );
  }
  return [
    output({
      address: vaultScriptAddress(p.compiledCode, p.networkId ?? 0),
      value: [{ unit: "lovelace", quantity: lovelace.toString() }],
      datum: { type: "inline", data: vaultDatumToData(p.datum) },
    }),
  ];
}

function vaultLovelace(utxo: UTxO): bigint {
  const entry = utxo.output.amount.find((a) => a.unit === "lovelace");
  return entry ? BigInt(entry.quantity) : 0n;
}

export interface ClaimParams {
  vaultUtxo: UTxO;
  datum: VaultDatum;
  index: number;
  compiledCode: string;
  /** Address that receives the tranche amount (the beneficiary's). */
  beneficiaryAddress: string;
  /** Validity-range lower bound (POSIX ms); must be >= the release time. */
  validFrom: number;
  /** Milestone preimage (hex) for a gated tranche. */
  milestonePreimageHex?: string | null;
  /** Authorizer for a script beneficiary credential (see ScriptAuthorizer). */
  authorizer?: ScriptAuthorizer;
  minUtxoLovelace?: bigint;
}

/**
 * Claim: spend the vault UTxO, pay the beneficiary the tranche amount, and
 * recreate the vault with that tranche removed (unless it was the last).
 * The continuing output keeps the vault's surplus: input minus the claimed
 * amount, floored at the remaining tranche sum and the min-UTxO floor.
 */
export function claimParts(p: ClaimParams): PartEntry[] {
  assertValidVaultDatum(p.datum);
  const tranche = p.datum.tranches[p.index];
  if (!tranche) {
    throw new Error(`Invalid claim: tranche index ${p.index} out of range`);
  }
  if (p.validFrom < tranche.releaseTime) {
    throw new Error(
      `Cannot claim before release time ${tranche.releaseTime} (validFrom ${p.validFrom})`,
    );
  }
  if (tranche.milestoneHash !== null && !p.milestonePreimageHex) {
    throw new Error(
      "Cannot claim a milestone-gated tranche without its preimage",
    );
  }
  const remaining = p.datum.tranches.filter((_, i) => i !== p.index);
  const minLovelace = p.minUtxoLovelace ?? DEFAULT_MIN_UTXO_LOVELACE;
  const continuingLovelace = (() => {
    const kept = vaultLovelace(p.vaultUtxo) - tranche.amount;
    const floor = sumTranches(remaining);
    const base = kept > floor ? kept : floor;
    return base < minLovelace ? minLovelace : base;
  })();
  return [
    spend.plutus({
      utxo: p.vaultUtxo,
      script: vaultScript(p.compiledCode),
      redeemer: {
        data: claimRedeemer(p.index, p.milestonePreimageHex ?? null),
      },
    }),
    output({
      address: p.beneficiaryAddress,
      value: [{ unit: "lovelace", quantity: tranche.amount.toString() }],
    }),
    remaining.length > 0 &&
      output({
        address: p.vaultUtxo.output.address,
        value: [
          { unit: "lovelace", quantity: continuingLovelace.toString() },
        ],
        datum: {
          type: "inline",
          data: vaultDatumToData({ ...p.datum, tranches: remaining }),
        },
      }),
    authorizationParts(p.datum.beneficiary, p.authorizer),
    validity({ from: p.validFrom }),
  ];
}

export interface ReclaimParams {
  vaultUtxo: UTxO;
  datum: VaultDatum;
  compiledCode: string;
  /** Validity-range lower bound (POSIX ms); must be > deadline + grace. */
  validFrom: number;
  /** Authorizer for a script funder credential (see ScriptAuthorizer). */
  authorizer?: ScriptAuthorizer;
}

/**
 * Reclaim: after deadline + grace the funder recovers the whole remainder
 * (it lands in the payer's change). No continuing output is produced.
 */
export function reclaimParts(p: ReclaimParams): PartEntry[] {
  if (p.datum.graceMs < 0) {
    throw new Error("Invalid vault: graceMs must be non-negative");
  }
  if (p.validFrom <= p.datum.deadline + p.datum.graceMs) {
    throw new Error(
      `Cannot reclaim at or before deadline + grace (${p.datum.deadline + p.datum.graceMs})`,
    );
  }
  return [
    spend.plutus({
      utxo: p.vaultUtxo,
      script: vaultScript(p.compiledCode),
      redeemer: { data: reclaimRedeemer() },
    }),
    authorizationParts(p.datum.funder, p.authorizer),
    validity({ from: p.validFrom }),
  ];
}

// --- Datum decoding (chain -> typed datum, for display and CLI flows) ---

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
function decodeCredential(d: unknown): Credential {
  const c = asConstr(d);
  return c.alternative === 0
    ? { kind: "key", hash: asBytes(c.fields[0]) }
    : { kind: "script", hash: asBytes(c.fields[0]) };
}

/** Decode a vault UTxO's inline datum; null when absent or undecodable. */
export function decodeVaultDatum(utxo: UTxO): VaultDatum | null {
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
