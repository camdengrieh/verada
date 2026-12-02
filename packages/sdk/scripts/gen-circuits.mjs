#!/usr/bin/env node
// Compiles circuits/voting (nargo) and copies the ballot and tally programs into circuits/, keeping
// only what noir_js and bb need (noir_version, hash, abi, bytecode). The tally program must keep
// the VK of the deployed TallyVerifier: test/noir-circuits.test.ts checks its VK hash with native
// bb when bb is installed.
// Usage: node scripts/gen-circuits.mjs [--nargo <path>]
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, "..");
const circuitsDir = join(pkgRoot, "../../circuits/voting");
const args = process.argv.slice(2);
const nargo = args.includes("--nargo") ? args[args.indexOf("--nargo") + 1] : process.env.NARGO ?? `${process.env.HOME}/.nargo/bin/nargo`;

execFileSync(nargo, ["compile", "--workspace"], { cwd: circuitsDir, stdio: "inherit" });
mkdirSync(join(pkgRoot, "circuits"), { recursive: true });
for (const name of ["ballot", "tally"]) {
  const j = JSON.parse(readFileSync(join(circuitsDir, "target", `${name}.json`), "utf8"));
  const slim = { noir_version: j.noir_version, hash: j.hash, abi: j.abi, bytecode: j.bytecode };
  writeFileSync(join(pkgRoot, "circuits", `${name}.json`), JSON.stringify(slim) + "\n");
  console.log(`gen-circuits: circuits/${name}.json (${j.noir_version})`);
}
