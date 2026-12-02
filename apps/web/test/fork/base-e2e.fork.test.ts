// @vitest-environment node
/**
 * Base end to end on a local anvil fork, through the integrated code paths: the deployed Base
 * contracts, the SDK, the web app's own ballot path and the publisher's production keeper job.
 *
 * - A fresh TEST decryptor key becomes the scheme's default (owner impersonated, fork only).
 * - A weekly token is launched through the factory; voters buy it through the Universal Router.
 * - The keeper prepares the ballot; every voter's ballot is built by the app's `noirVoteAdapter`
 *   (poll read from the fork, poll id checked) with `buildNoirBallot`, the module the ballot Web
 *   Worker runs: the ballot circuit executed with noir_js and proven and verified with bb.js
 *   (`prove: true`, the bundled SRS slice).
 * - After the epoch, real keeper rounds close it, reconstruct the ballots from logs, decrypt them
 *   with the TEST key, prove the tally with native bb, submit it, finalize, settle and distribute:
 *   the winning org's USDC balance must rise.
 * - A live token's rotation round goes the same way through RotationGovernor (outcome proof).
 *
 * Nothing touches a live chain; the runner refuses anything but anvil on chain 8453. Run with:
 *   anvil --fork-url https://mainnet.base.org --chain-id 8453 --port 8549 &
 *   BASE_FORK_RPC_URL=http://127.0.0.1:8549 pnpm --filter @varada/web exec vitest run test/fork/base-e2e.fork.test.ts
 * Optional: CATALOG_TREE (the catalogue build's tree.json), BB (native bb), BASE_E2E_LOG (a file
 * the run's lines are appended to).
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { Address, Hex } from "viem";
import { getChainConfig } from "@varada/sdk";
import { decodeNoirBallot, readNoirPoll, type NoirCompiledCircuit } from "@varada/sdk/noir";
import { noirTrustOf, noirVoteAdapter } from "@/lib/vote-adapter";
import { BALLOT_SRS_POINTS, buildNoirBallot, type NoirBallotResult, type NoirSrs } from "@/lib/noir/ballot-builder";
import { parseSrs } from "@/lib/noir/ballot-protocol";

/**
 * `services/publisher/scripts/base-fork-e2e-lib.ts`, loaded at run time: the publisher resolves its
 * own viem copy, so a static import would typecheck its sources against the web app's.
 */
type RunBaseForkE2E = (opts: {
  rpc: string;
  tree?: string;
  live?: boolean;
  bb?: string;
  weeklyBuys?: string[];
  log?: (line: string) => void;
  buildBallot?: (r: { scheme: Address; governor: Address; token: Address; scope: bigint; voter: Address; choice: number; client: unknown; testKey: { keyId: number; pk: { x: bigint; y: bigint } } }) => Promise<Hex>;
}) => Promise<Record<string, unknown>>;
const RUNNER = fileURLToPath(new URL("../../../../services/publisher/scripts/base-fork-e2e-lib.ts", import.meta.url));

const RPC = process.env.BASE_FORK_RPC_URL;
const TREE = process.env.CATALOG_TREE ?? fileURLToPath(new URL("../../../../../../../.catalog/build-v2/tree.json", import.meta.url));
const BB = process.env.BB ?? `${process.env.HOME}/.bb/bb`;
const LOG = process.env.BASE_E2E_LOG;
const enabled = Boolean(RPC && existsSync(TREE) && existsSync(BB));

const pub = (f: string) => fileURLToPath(new URL(`../../public/noir/${f}`, import.meta.url));

describe.skipIf(!enabled)("Base end to end on a fork: web ballots, keeper tally, donation and a rotation", () => {
  it("launches, votes with the app's Noir adapter, tallies with the keeper and pays the winning org", async () => {
    const cfg = getChainConfig(8453);
    expect(cfg.votingScheme).toBe("noir");
    const circuit = JSON.parse(readFileSync(pub("ballot.json"), "utf8")) as NoirCompiledCircuit;
    const srsJson = JSON.parse(readFileSync(pub("ballot-srs.json"), "utf8"));
    const srs = async (): Promise<NoirSrs> => parseSrs(srsJson, BALLOT_SRS_POINTS);
    const built: NoirBallotResult["timings"][] = [];
    const lines: string[] = [];
    const log = (line: string) => {
      lines.push(line);
      console.info(line);
      if (LOG) appendFileSync(LOG, `${line}\n`);
    };

    const { runBaseForkE2E } = (await import(/* @vite-ignore */ RUNNER)) as { runBaseForkE2E: RunBaseForkE2E };
    const out = await runBaseForkE2E({
      rpc: RPC!,
      tree: TREE,
      bb: BB,
      live: true,
      log,
      // Two weekly voters, so the tally has a clear winner.
      weeklyBuys: ["0.5", "0.2"],
      buildBallot: async ({ scheme, governor, token, scope, voter, choice, client, testKey }) => {
        const adapter = noirVoteAdapter({
          chainId: 8453,
          prove: true,
          // The record's scheme and pins, plus the TEST key the runner installed (fork only).
          trust: () => {
            const t = noirTrustOf(cfg.deployment);
            return { scheme: t.scheme, keys: { ...t.keys, [testKey.keyId]: testKey.pk } };
          },
          readPoll: (key) => readNoirPoll(client as never, key),
          build: (job) => buildNoirBallot(job, { circuit, srs }),
          onBuilt: ({ timings, proof }) => {
            expect(proof).toEqual({ ok: true, proofBytes: 7616 });
            built.push(timings);
            log(`[e2e] web ballot built: execute ${timings.executeMs} ms, prove ${timings.proveMs} ms, verify ${timings.verifyMs} ms`);
          },
        });
        const call = await adapter.buildCall({ scheme, governor, token, scope, choice, voter });
        expect(call.functionName).toBe("castBallot");
        expect(call.args.slice(0, 3)).toEqual([governor, token, scope]);
        decodeNoirBallot(call.args[3]);
        return call.args[3] as Hex;
      },
    });

    const weekly = out.weekly as { counts: string[] | bigint[]; usdcReceived: bigint };
    expect(weekly.usdcReceived).toBeGreaterThan(0n);
    const live = out.live as { isFinal: boolean; winner: number; expectedWinner: number };
    expect(live.isFinal).toBe(true);
    expect(live.winner).toBe(live.expectedWinner);
    // 2 weekly + 2 rotation ballots, all through the adapter with a verified self-check proof.
    expect(built.length).toBe(4);
    expect((out.proofs as unknown[]).length).toBeGreaterThan(0);
    // A cold public-RPC fork fetches every untouched slot remotely: a full run can exceed an hour.
  }, 7_200_000);
});
