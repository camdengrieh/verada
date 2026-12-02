/**
 * The compiled circuits ship with the SDK as JSON (`@varada/sdk/noir/circuits/ballot.json`,
 * `@varada/sdk/noir/circuits/tally.json`), built by `scripts/gen-circuits.mjs` from
 * `circuits/voting` with the toolchain below. Load them with a JSON import or `fetch` and pass
 * them to the prover helpers; nothing here imports them, so plain SDK users never bundle them.
 */
export interface NoirCompiledCircuit {
  noir_version?: string;
  hash?: string | number;
  abi: unknown;
  /** Base64 gzipped ACIR. */
  bytecode: string;
}

/** nargo the shipped circuits were compiled with (noir_js must be the same `1.0.0-beta.20`). */
export const NOIR_COMPILER_VERSION = "1.0.0-beta.20+b4236c1957d0c26cb65d82adc9e5447b6ff1d629";
/** `@noir-lang/noir_js` version matching the compiler. */
export const NOIR_JS_VERSION = "1.0.0-beta.20";
/** Barretenberg (native `bb` and `@aztec/bb.js`) that produced the deployed verifier. */
export const BB_VERSION = "5.0.0-nightly.20260324";

/**
 * VK hash of the shipped tally circuit (`bb write_vk -t evm`), equal to `VK_HASH` of
 * `contracts/noir/src/TallyVerifier.sol` and of the verifier deployed on Base
 * (0xE51FCD5b8F8b298d92AE4e47EC41263b0a517d21).
 */
export const NOIR_TALLY_VK_HASH = "0x294cc5967f22953cc294a0606ef4b51b1912126d77b0884beeebd9e6e1c8cc3e" as const;

/** Package-relative paths of the shipped circuit JSON (for Node readers). */
export const NOIR_CIRCUIT_FILES = {
  ballot: "circuits/ballot.json",
  tally: "circuits/tally.json",
} as const;

export type NoirCircuitName = keyof typeof NOIR_CIRCUIT_FILES;
