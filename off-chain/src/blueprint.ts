// Blueprint plumbing shared by the TrancheVault bindings.
//
// The on-chain `aiken build` writes the CIP-57 blueprint to
// ../blueprint/plutus.json; scripts/bundle-blueprint.mjs inlines it at build
// time (see blueprint.generated.ts), so consumers never supply validator
// code themselves and never reach into on-chain sources. This module has no
// Node-only dependencies, so it is safe to import in a browser frontend.

import { bundledBlueprint } from "./blueprint.generated.js";

/** Plutus language version the on-chain validators are compiled to. */
export const LANGUAGE_VERSION = "V3" as const;

/**
 * Shape of the CIP-57 blueprint produced by the on-chain `aiken build`. Only
 * the fields this library reads are named; the index signatures tolerate the
 * many other fields a real plutus.json carries (preamble, redeemer, datum, …).
 */
export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

// Aiken prefixes validator titles with their module name, e.g.
// "tranche_vault.tranche_vault.spend". We match on the "<validator>.<purpose>"
// suffix so the lookup is independent of the module (file) name.
export function findValidator(blueprint: Blueprint, suffix: string): string {
  const validator = blueprint.validators.find(
    (v) => v.title === suffix || v.title.endsWith(`.${suffix}`),
  );
  if (!validator) {
    const known = blueprint.validators.map((v) => v.title).join(", ");
    throw new Error(
      `Validator "${suffix}" not found in blueprint. Available: ${known}`,
    );
  }
  return validator.compiledCode;
}

/** The blueprint inlined at build time, or null if none was bundled. */
export { bundledBlueprint };

/** Whether a blueprint was bundled into this build. */
export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

/**
 * The bundled blueprint, throwing a build-guidance error when absent —
 * build the on-chain component and run the off-chain `just build` first.
 */
export function requireBundledBlueprint(): Blueprint {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint was bundled into this build. Build the on-chain component " +
        "(its `just build` writes ../blueprint/plutus.json), then run the " +
        "off-chain `just build`.",
    );
  }
  return bundledBlueprint;
}
