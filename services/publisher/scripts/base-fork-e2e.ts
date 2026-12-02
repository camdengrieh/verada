/**
 * End to end of the Base keeper against the DEPLOYED Base contracts on a local anvil fork (never a
 * live chain): it refuses to run unless the RPC is anvil serving chain 8453. The steps are in
 * `base-fork-e2e-lib.ts`.
 *
 *   anvil --fork-url https://mainnet.base.org --chain-id 8453 --port 8547 &
 *   FORK_RPC_URL=http://127.0.0.1:8547 node_modules/.bin/tsx scripts/base-fork-e2e.ts [--live]
 *
 * Env: FORK_RPC_URL, CATALOG_TREE (the catalogue build's tree.json), BB (native bb binary).
 */
import { runBaseForkE2E } from "./base-fork-e2e-lib.js";

runBaseForkE2E({
  rpc: process.env.FORK_RPC_URL ?? "http://127.0.0.1:8547",
  tree: process.env.CATALOG_TREE,
  live: process.argv.includes("--live"),
  bb: process.env.BB,
}).then(
  () => process.exit(0),
  (err) => {
    console.error("[e2e] FAILED", err);
    process.exit(1);
  },
);
