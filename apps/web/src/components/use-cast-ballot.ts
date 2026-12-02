"use client";

import { useCallback, useMemo, useRef, useState } from "react";
import { useAccount } from "wagmi";
import type { Address } from "viem";
import { getDeployment, type HoldScanTarget } from "@varada/sdk";
import { appChainOf } from "@/lib/app-chain";
import { useAppConfig, useDeps, usePrivateRpc } from "@/components/providers";
import { useTx, errorText, type TxOptions } from "@/components/use-tx";
import { createAccountClient } from "@/lib/account-reads";
import { zamaRelayerUrlFor } from "@/lib/config";
import { lazyEncryptor, type Encryptor } from "@/lib/ballot";
import { readNoirPoll } from "@varada/sdk/noir";
import { workerBallotBuilder } from "@/lib/noir/ballot-client";
import { runHoldScanStep } from "@/lib/hold-scan";
import type { DataDeps } from "@/lib/data";
import { noirTrustOf, noirVoteAdapter, schemeContractFor, selectVoteAdapter, type VoteAdapter } from "@/lib/vote-adapter";

// One encryptor per data layer, so the FHE key fetched for the first ballot is reused afterwards
// (Zama only; a Noir chain never creates one).
const encryptors = new WeakMap<DataDeps, () => Promise<Encryptor>>();

export interface CastBallotArgs {
  governor: Address;
  token: Address;
  scope: bigint;
  choice: number;
  /** The poll's scheme; defaults to `votingSchemeAddress`. */
  scheme?: Address;
  /** The poll's hold window: a scan too long for one ballot is run ahead first. */
  holdScan?: HoldScanTarget;
}

export type BallotPhase = "idle" | "scanning" | "encrypting" | "signing" | "sent" | "error";

/** The step that failed, matching VoteFlowDialog: 0 encrypt, 1 wallet signature, 2 submit. */
export type FailedStep = 0 | 1 | 2;

/**
 * Encrypt (or, in development, encode) a choice and send `castBallot` from the voter's wallet. The
 * transaction raises a "vote" toast; pass `txOptions` to say which poll it is for.
 */
export function useCastBallot(txOptions: TxOptions = {}): {
  adapter: VoteAdapter;
  phase: BallotPhase;
  /** Hold-scan chunks while `phase` is `scanning`. */
  scan?: { done: number; total: number };
  error?: string;
  /** Which step failed when `phase` is "error". */
  failedStep: FailedStep;
  tx: ReturnType<typeof useTx>;
  cast(args: CastBallotArgs): Promise<void>;
  /** Back to idle (e.g. when the vote dialog closes). */
  reset(): void;
} {
  const config = useAppConfig();
  const deps = useDeps();
  const rpc = usePrivateRpc();
  const { address } = useAccount();
  // The connected account as of the latest render (a `cast` in flight sees switches through it).
  const liveAddress = useRef(address);
  liveAddress.current = address;
  const tx = useTx({ kind: "vote", confetti: "vote", ...txOptions });
  const [phase, setPhase] = useState<BallotPhase>("idle");
  const [error, setError] = useState<string>();
  const [failedStep, setFailedStep] = useState<FailedStep>(1);
  const step = useRef<FailedStep>(0);
  const [scan, setScan] = useState<{ done: number; total: number }>();
  // Scan chunks get their own toasts, not the vote toast and confetti.
  const scanTx = useTx({
    kind: "transaction",
    description: "Reading your hold history ahead of the ballot",
    titles: { pending: "Hold history scan…", success: "Hold history scanned", error: "Hold history scan failed" },
  });

  const adapter = useMemo(() => {
    let get = encryptors.get(deps);
    if (!get) {
      get = lazyEncryptor(() => ({ chainId: config.chainId, publicClient: deps.chain(), relayerUrl: zamaRelayerUrlFor(config) }));
      encryptors.set(deps, get);
    }
    return selectVoteAdapter(config, get, () =>
      noirVoteAdapter({
        chainId: config.chainId,
        prove: config.noirBallotProof,
        // The scheme and decryptor keys bundled with this build (contracts/deployments through the
        // SDK), never the RPC's: a fork keeps the production chain's record.
        trust: () => noirTrustOf(getDeployment(appChainOf(config.chainId).baseId)),
        // The poll id and pinned key, under the voter's isolation key: account reads never go direct.
        readPoll: (key) => {
          if (!address) throw new Error("Connect a wallet to vote");
          return readNoirPoll(createAccountClient(rpc, address), key);
        },
        build: workerBallotBuilder,
        onBuilt: ({ timings, proof }) =>
          console.info(
            `Noir ballot built: execute ${timings.executeMs} ms` +
              (timings.proveMs !== undefined ? `, prove ${timings.proveMs} ms, verify ${timings.verifyMs} ms` : "") +
              (proof && !proof.ok ? ` (self-check proof skipped: ${proof.error})` : ""),
          ),
      }),
    );
  }, [config, deps, rpc, address]);

  async function cast(args: CastBallotArgs) {
    setError(undefined);
    tx.reset();
    const scheme = args.scheme ?? config.votingSchemeAddress;
    step.current = 0;
    if (!address) return fail("Connect a wallet to vote");
    if (!scheme) return fail("votingSchemeAddress is not configured (config.json)");
    try {
      if (args.holdScan) {
        setPhase("scanning");
        setScan(undefined);
        // Reads keyed to the voter go through the private RPC, like the weight reads.
        await runHoldScanStep({
          client: createAccountClient(rpc, address),
          governor: args.governor,
          token: args.token,
          voter: address,
          target: args.holdScan,
          chainId: config.chainId,
          write: (c) => scanTx.send(c as never),
          onChunk: (done, total) => setScan({ done, total }),
        });
      }
      setPhase("encrypting");
      const voter = address;
      const call = await adapter.buildCall({ ...args, scheme, voter });
      step.current = 1;
      // The ballot is bound to `voter`: refuse to hand it to another account the wallet switched to
      // while it was being built, and make the wallet send it from `voter` (or fail) either way.
      if (!liveAddress.current || liveAddress.current.toLowerCase() !== voter.toLowerCase()) {
        return fail(`Your wallet switched accounts while the ballot was being prepared. Switch back to ${voter} or vote again.`);
      }
      setPhase("signing");
      await tx.send({ ...schemeContractFor(config.votingScheme), address: scheme, ...call, account: voter, chainId: config.chainId } as never);
      setPhase("sent");
    } catch (e) {
      fail(errorText(e));
    }
  }

  function fail(message: string) {
    setError(message);
    setFailedStep(step.current);
    setPhase("error");
  }

  const { reset: resetTx } = tx;
  const reset = useCallback(() => {
    setError(undefined);
    setPhase("idle");
    resetTx();
  }, [resetTx]);

  return { adapter, phase, scan, error, failedStep, tx, cast, reset };
}
