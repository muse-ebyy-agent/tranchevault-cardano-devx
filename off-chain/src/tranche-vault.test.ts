import { describe, expect, it } from "vitest";

import { bundledBlueprint } from "./blueprint.js";
import {
  assertValidVaultDatum,
  claimParts,
  claimRedeemer,
  createVaultParts,
  getTrancheVaultValidator,
  reclaimParts,
  reclaimRedeemer,
  sumTranches,
  vaultDatumToData,
  vaultScriptAddress,
  type VaultDatum,
} from "./tranche-vault.js";

// Unit tests for the TrancheVault off-chain builders: datum validation
// mirrors the on-chain well-formedness checks, and the part builders reject
// claims/reclaims the validator would refuse, before any transaction is
// built. Transaction-level behaviour is covered by the devnet e2e tests.

const funder = { kind: "key", hash: "aa".repeat(28) } as const;
const beneficiary = { kind: "key", hash: "bb".repeat(28) } as const;

function datum(): VaultDatum {
  return {
    funder,
    beneficiary,
    tranches: [
      { amount: 2_000_000n, releaseTime: 1000, milestoneHash: null },
      { amount: 3_000_000n, releaseTime: 2000, milestoneHash: null },
    ],
    deadline: 2000,
    graceMs: 500,
  };
}

// Real validator code/address from the bundled blueprint: Mesh validates
// UTxO addresses when building spend parts, so test fixtures must be real.
const compiledCode = getTrancheVaultValidator(bundledBlueprint!);
const beneficiaryAddress =
  "addr_test1qpcdgwewkl9arcryg3kfuwwqeuxpw0t9c48cegkckt5rqfjh02s777v4c9cl9n5w2wh58xpv8ra6ssvvmdqzc80pmymsa327d2";

function vaultUtxo(lovelace: bigint) {
  return {
    input: { txHash: "00".repeat(32), outputIndex: 0 },
    output: {
      address: vaultScriptAddress(compiledCode, 0),
      amount: [{ unit: "lovelace", quantity: lovelace.toString() }],
    },
  } as never;
}

describe("assertValidVaultDatum", () => {
  it("accepts a well-formed datum", () => {
    expect(() => assertValidVaultDatum(datum())).not.toThrow();
  });

  it("rejects empty tranches", () => {
    expect(() =>
      assertValidVaultDatum({ ...datum(), tranches: [] }),
    ).toThrow(/non-empty/);
  });

  it("rejects a zero amount", () => {
    const d = datum();
    d.tranches[0] = { ...d.tranches[0], amount: 0n };
    expect(() => assertValidVaultDatum(d)).toThrow(/positive/);
  });

  it("rejects non-increasing release times", () => {
    const d = datum();
    d.tranches[1] = { ...d.tranches[1], releaseTime: 1000 };
    expect(() => assertValidVaultDatum(d)).toThrow(/strictly increasing/);
  });

  it("rejects a deadline before the last release", () => {
    expect(() =>
      assertValidVaultDatum({ ...datum(), deadline: 1500 }),
    ).toThrow(/deadline/);
  });

  it("rejects negative grace", () => {
    expect(() => assertValidVaultDatum({ ...datum(), graceMs: -1 })).toThrow(
      /graceMs/,
    );
  });
});

describe("encoding", () => {
  it("encodes the datum as Constr 0 with credentials first", () => {
    const data = vaultDatumToData(datum()) as {
      alternative: number;
      fields: unknown[];
    };
    expect(data.alternative).toBe(0);
    expect(data.fields).toHaveLength(5);
  });

  it("encodes claim and reclaim redeemers", () => {
    expect((claimRedeemer(1) as { alternative: number }).alternative).toBe(0);
    expect((reclaimRedeemer() as { alternative: number }).alternative).toBe(1);
  });

  it("sums tranche amounts", () => {
    expect(sumTranches(datum().tranches)).toBe(5_000_000n);
  });
});

describe("createVaultParts", () => {
  it("locks the tranche sum by default", () => {
    const parts = createVaultParts({ datum: datum(), compiledCode });
    expect(parts).toHaveLength(1);
  });

  it("rejects underfunding", () => {
    expect(() =>
      createVaultParts({ datum: datum(), compiledCode, lovelace: 4_000_000n }),
    ).toThrow(/below the tranche sum/);
  });
});

describe("claimParts", () => {
  const base = {
    vaultUtxo: vaultUtxo(5_000_000n),
    datum: datum(),
    compiledCode,
    beneficiaryAddress,
  };

  it("builds a matured claim with a continuing output", () => {
    const parts = claimParts({ ...base, index: 0, validFrom: 1500 });
    // spend + beneficiary payment + continuing output + authorization + validity
    expect(parts.filter(Boolean)).toHaveLength(5);
  });

  it("omits the continuing output on the final tranche", () => {
    const parts = claimParts({
      ...base,
      datum: {
        ...datum(),
        tranches: [datum().tranches[1]],
      },
      index: 0,
      validFrom: 2500,
    });
    expect(parts.filter(Boolean)).toHaveLength(4);
  });

  it("rejects an early claim", () => {
    expect(() => claimParts({ ...base, index: 0, validFrom: 500 })).toThrow(
      /before release/,
    );
  });

  it("rejects an out-of-range index", () => {
    expect(() => claimParts({ ...base, index: 2, validFrom: 2500 })).toThrow(
      /out of range/,
    );
  });

  it("rejects a gated claim without a preimage", () => {
    const d = datum();
    d.tranches[0] = { ...d.tranches[0], milestoneHash: "ab".repeat(32) };
    expect(() =>
      claimParts({ ...base, datum: d, index: 0, validFrom: 1500 }),
    ).toThrow(/preimage/);
  });
});

describe("reclaimParts", () => {
  const base = {
    vaultUtxo: vaultUtxo(5_000_000n),
    datum: datum(),
    compiledCode,
  };

  it("builds a reclaim after grace", () => {
    const parts = reclaimParts({ ...base, validFrom: 3000 });
    expect(parts.filter(Boolean)).toHaveLength(3);
  });

  it("rejects a reclaim inside the grace window", () => {
    expect(() => reclaimParts({ ...base, validFrom: 2400 })).toThrow(
      /deadline \+ grace/,
    );
  });

  it("rejects a reclaim exactly at the grace boundary", () => {
    expect(() => reclaimParts({ ...base, validFrom: 2500 })).toThrow(
      /deadline \+ grace/,
    );
  });
});
