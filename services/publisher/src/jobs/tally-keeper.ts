import { readFileSync } from "node:fs";
import { createDonationReader, getDeployment, isSupportedChainId, votingSchemeOf, type DonationReader, type VotingSchemeKind } from "@varada/sdk";
import type { Hex, PublicClient } from "viem";
import type { KeeperConfig } from "../env.js";
import type { IndexerClient } from "../indexer-client.js";
import { createBallotPreparer, createRoundPreparer, type BallotReader, type RoundReader } from "../keeper/ballot.js";
import type { ChainReader, ChainWriter, FactoryLogReader, RotationReader } from "../keeper/chain.js";
import { createZamaDecryptor, type PublicDecryptor } from "../keeper/decrypt.js";
import { createDonationPlanner } from "../keeper/donate.js";
import { Backoff } from "../keeper/backoff.js";
import { createKeeper, type KeeperDeps } from "../keeper/keeper.js";
import { createTokenSource } from "../keeper/tokens.js";
import {
  createNativeBackend,
  createNoirPollReader,
  createNoirTallyProver,
  createRpcBallotSource,
  createUnavailableNoirProver,
  NoirKeyError,
  parseNoirDecryptorKeys,
  type NoirDecryptorKey,
  type NoirTallyProver,
} from "../keeper/noir.js";
import { createUpkeep, type UpkeepPlanner } from "../keeper/upkeep.js";
import { createViemChain } from "../keeper/viem-chain.js";
import type { Job, Log } from "./types.js";

/**
 * Tally keeper: prepares current-epoch ballots that need rotation draws (entries and proofs
 * from the indexer's catalogue), closes ended epochs and takeover polls, tallies them (Ethereum: relays
 * the Zama public decryption to `ZamaVotingScheme.submitTally`; Base: proves the `NoirVotingScheme`
 * tally with the native prover, `submitBatch` then `submitTally`), finalizes epochs, records takeover tallies and
 * executes successful takeovers. With `ROTATION_GOVERNOR_ADDRESS` it also drives live tokens'
 * rotation rounds (prepare, close, submit the decrypted winner, finalize). Scheduled only with
 * `KEEPER_ENABLED=true` and all of {@link REQUIRED_KEEPER_ENV} set. See README "Tally keeper".
 */
export interface TallyKeeperDeps {
  keeper: KeeperConfig;
  chainId: number;
  indexer?: Pick<IndexerClient, "listTokens" | "catalogEntries" | "agentPicks"> &
    Partial<Pick<IndexerClient, "epochOrgIds" | "activeTokens" | "indexedAt">>;
  log: Log;
  /** Test seams: replace the viem chain or the Zama decryptor. */
  chain?: {
    reader: ChainReader;
    writer: ChainWriter;
    ballots?: BallotReader;
    rotation?: RotationReader;
    rounds?: RoundReader;
    factoryLogs?: FactoryLogReader;
    /** Settle and distribute reads; used only with FEE_VAULT_ADDRESS and DONATION_DISTRIBUTOR_ADDRESS. */
    donation?: DonationReader;
    /** The RPC client (chain id check, Noir and upkeep reads); absent in tests with fakes. */
    publicClient?: PublicClient;
  };
  decryptor?: PublicDecryptor;
  /** Test seams: replace the Noir prover or the upkeep planner. */
  noirProver?: NoirTallyProver;
  upkeep?: UpkeepPlanner;
}

/** The scheme kind the keeper tallies on `chainId`: VOTING_SCHEME_KIND, else the deployment record. */
export function schemeKindOf(k: KeeperConfig, chainId: number): VotingSchemeKind {
  if (k.votingSchemeKind) return k.votingSchemeKind;
  return isSupportedChainId(chainId) ? votingSchemeOf(getDeployment(chainId)) : "zama";
}

/** The Noir decryptor secret's JSON, from NOIR_DECRYPTOR_KEY or (development) NOIR_DECRYPTOR_KEY_FILE. */
function noirKeyText(k: KeeperConfig): string | undefined {
  if (k.noir.decryptorKey) return k.noir.decryptorKey;
  if (k.noir.decryptorKeyFile) return readFileSync(k.noir.decryptorKeyFile, "utf8");
  return undefined;
}

export const REQUIRED_KEEPER_ENV = [
  "KEEPER_PRIVATE_KEY",
  "ETH_RPC_URL",
  "EPOCH_GOVERNOR_ADDRESS",
  "VOTING_SCHEME_ADDRESS",
  "TAKEOVER_GOVERNOR_ADDRESS",
] as const;

/**
 * Names of the required keeper variables that are not set. A Noir keeper (`kind`) also needs the
 * decryptor secret; on Base the RPC is named BASE_RPC_URL (KEEPER_RPC_URL and ETH_RPC_URL also work).
 */
export function missingKeeperEnv(k: KeeperConfig, opts: { chainId?: number; kind?: VotingSchemeKind } = {}): string[] {
  const present: Record<(typeof REQUIRED_KEEPER_ENV)[number], boolean> = {
    KEEPER_PRIVATE_KEY: Boolean(k.privateKey),
    ETH_RPC_URL: k.rpcUrls.length > 0,
    EPOCH_GOVERNOR_ADDRESS: Boolean(k.epochGovernor),
    VOTING_SCHEME_ADDRESS: Boolean(k.votingScheme),
    TAKEOVER_GOVERNOR_ADDRESS: Boolean(k.takeoverGovernor),
  };
  const out: string[] = REQUIRED_KEEPER_ENV.filter((n) => !present[n]).map((n) => (n === "ETH_RPC_URL" && opts.chainId === 8453 ? "BASE_RPC_URL" : n));
  if (opts.kind === "noir" && !k.noir.decryptorKey && !k.noir.decryptorKeyFile) out.push("NOIR_DECRYPTOR_KEY");
  return out;
}

export function createTallyKeeperJob(deps: TallyKeeperDeps): Job | null {
  const k = deps.keeper;
  if (!k.enabled) {
    if (k.privateKey && k.rpcUrls.length > 0) deps.log("info", "tally keeper configured but KEEPER_ENABLED is not true; not scheduled");
    return null;
  }
  const kind = schemeKindOf(k, deps.chainId);
  const missing = missingKeeperEnv(k, { chainId: deps.chainId, kind: deps.noirProver ? undefined : kind });
  if (missing.length > 0) {
    deps.log("warn", "KEEPER_ENABLED but required variables are not set; tally keeper not scheduled", { missing });
    return null;
  }
  const epochGovernor = k.epochGovernor!;
  const takeoverGovernor = k.takeoverGovernor!;
  /** The scheme whose polls this keeper tallies (Zama on Ethereum, Noir on Base). */
  const tallyScheme = k.votingScheme!;
  const zamaScheme = kind === "zama" ? tallyScheme : undefined;

  let chain = deps.chain;
  let decryptor = deps.decryptor;
  let noirProver = deps.noirProver;
  // A decryptor secret that does not parse only turns proving off: the keeper still prepares
  // ballots, closes polls, finalizes what needs no proof, settles and donates, drives rotation
  // rounds and runs upkeep.
  let noirKeys: NoirDecryptorKey[] | undefined;
  let noirKeyFailure: string | undefined;
  if (kind === "noir" && !noirProver) {
    try {
      noirKeys = parseNoirDecryptorKeys(noirKeyText(k) ?? "");
    } catch (err) {
      // NoirKeyError never carries the secret; anything else (a missing key file) is named, not quoted.
      noirKeyFailure = err instanceof NoirKeyError ? err.message : `${err instanceof Error ? err.name : "error"}${(err as { code?: unknown } | null)?.code ? ` ${String((err as { code: unknown }).code)}` : ""}`;
      deps.log("error", "noir decryptor key unusable: tallies are not proven until it is fixed; every other keeper step still runs", { error: noirKeyFailure });
    }
  }
  try {
    if (!chain || (kind === "zama" && !decryptor) || (kind === "noir" && !noirProver)) {
      const viemChain = createViemChain({
        chainId: deps.chainId,
        rpcUrls: k.rpcUrls,
        privateKey: k.privateKey!,
        epochGovernor,
        takeoverGovernor,
        rotationGovernor: k.rotationGovernor,
        // A scan from block 0 would take millions of requests, so the fallback needs a start block.
        factory: k.factoryDeployBlock !== undefined ? k.factory : undefined,
        // Tokens (and their ballots) postdate the factory, so ballot log lookups start there.
        fromBlock: k.factoryDeployBlock,
        // Finalize calldata: the indexer's copy of the ballot first (checked against the commitment),
        // so a voted epoch still finalizes when the RPC no longer serves its logs.
        ballotSource: deps.indexer?.epochOrgIds ? (token, epoch) => deps.indexer!.epochOrgIds!(token, epoch) : undefined,
        // The factory's locker holds the LP positions whose uncollected fees mark a token active.
        lockerFactory: k.factory,
        feeVault: k.feeVault,
        donationDistributor: k.donationDistributor,
        noirScheme: kind === "noir" ? tallyScheme : undefined,
        rpcTimeoutMs: k.rpcTimeoutMs,
        receiptTimeoutMs: k.receiptTimeoutMs,
      });
      const donation =
        k.feeVault && k.donationDistributor
          ? createDonationReader(viemChain.publicClient as never, { epochGovernor, feeVault: k.feeVault, distributor: k.donationDistributor })
          : undefined;
      chain ??= { ...viemChain, donation };
      const client = chain.publicClient ?? viemChain.publicClient;
      if (kind === "zama") {
        decryptor ??= createZamaDecryptor({
          chainId: deps.chainId,
          publicClient: viemChain.publicClient,
          rpcUrl: k.rpcUrls[0]!,
          relayerUrl: k.zamaRelayerUrl,
          apiKey: k.zamaRelayerApiKey,
        });
      } else {
        // The secret is parsed once and kept in memory only; parse errors never carry its value.
        noirProver ??= noirKeys
          ? createNoirTallyProver({
              reader: createNoirPollReader(client),
              ballots: createRpcBallotSource(client, tallyScheme, { fromBlock: k.logFromBlock, chunk: k.logChunk, confirmations: k.logConfirmations }),
              keys: noirKeys,
              backend: createNativeBackend({ bb: k.noir.bb, circuitPath: k.noir.circuitPath, timeoutMs: k.noir.proveTimeoutMs }),
            })
          : createUnavailableNoirProver(noirKeyFailure ?? "not loaded");
      }
    }
  } catch (err) {
    deps.log("error", "tally keeper not scheduled", { error: err instanceof Error ? `${err.name}: ${err.message}`.slice(0, 200) : "unknown" });
    return null;
  }
  if (kind === "noir" && k.logFromBlock === undefined) {
    deps.log("warn", "Noir keeper without KEEPER_LOG_FROM_BLOCK or FACTORY_DEPLOY_BLOCK scans ballot logs from block 0");
  }
  if (kind === "zama" && deps.chainId === 1 && !k.zamaRelayerApiKey && !deps.decryptor) {
    deps.log("warn", "ZAMA_RELAYER_API_KEY not set; the mainnet Zama relayer requires one for public decryption");
  }
  if (k.factory && k.factoryDeployBlock === undefined) {
    deps.log("warn", "FACTORY_ADDRESS set without FACTORY_DEPLOY_BLOCK; factory-log token fallback disabled");
  }
  if (!deps.indexer && !chain.factoryLogs) {
    deps.log("warn", "tally keeper has no token source (INDEXER_URL, or FACTORY_ADDRESS with FACTORY_DEPLOY_BLOCK)");
  }

  const donationReader = k.feeVault && k.donationDistributor ? chain.donation : undefined;
  if (!donationReader) {
    deps.log("warn", "FEE_VAULT_ADDRESS or DONATION_DISTRIBUTOR_ADDRESS not set; finalized epochs are not settled or donated by this keeper");
  }
  const donation = donationReader ? createDonationPlanner({ reader: donationReader, zamaScheme: tallyScheme, log: deps.log }) : undefined;

  let upkeep = deps.upkeep;
  const refs = k.referenceSync && k.feeConsolidator && k.quoteRegistry;
  const live = k.liveUpkeep && k.liveHook;
  if (!upkeep && chain.publicClient && (refs || live)) {
    upkeep = createUpkeep({
      client: chain.publicClient,
      log: deps.log,
      consolidator: refs ? k.feeConsolidator : undefined,
      quoteRegistry: refs ? k.quoteRegistry : undefined,
      referencePolicy: { minIntervalSeconds: BigInt(k.referenceMinIntervalSeconds), maxAgeSeconds: BigInt(k.referenceMaxAgeSeconds), anchorIntervalSeconds: 86_400n },
      liveHook: live ? k.liveHook : undefined,
      liveVault: live ? k.liveVault : undefined,
      fromBlock: k.logFromBlock,
      logChunk: k.logChunk,
    });
  }

  const indexer = deps.indexer;
  if (!indexer) deps.log("warn", "tally keeper has no INDEXER_URL; ballots that need rotation draws are left to other keepers");
  const sources = indexer
    ? {
        // The ballot's own version: rotation rounds keep the epoch-start one after a mid-week version.
        entries: { entries: (at: { bucket: number; index: number }[], catalog?: { root: Hex }) => indexer.catalogEntries(at, catalog?.root) },
        picks: { picks: (label: string, epoch: bigint, region: string) => indexer.agentPicks(label, epoch, region) },
      }
    : undefined;
  const ballots = sources && chain.ballots ? createBallotPreparer({ reader: chain.ballots, ...sources }) : undefined;

  let rotation: KeeperDeps["rotation"];
  if (k.rotationGovernor) {
    if (chain.rotation) {
      rotation = {
        governor: k.rotationGovernor,
        reader: chain.rotation,
        // Without the indexer's catalogue, rounds are still closed and finalized, not prepared.
        rounds: sources && chain.rounds ? createRoundPreparer({ reader: chain.rounds, ...sources }) : undefined,
        lookbackRounds: k.lookbackRounds,
      };
    } else {
      deps.log("warn", "ROTATION_GOVERNOR_ADDRESS set but the chain has no rotation reader; rotation rounds not kept");
    }
  }

  const keeper = createKeeper({
    reader: chain.reader,
    writer: chain.writer,
    decryptor,
    ballots,
    tokens: createTokenSource({ indexer: deps.indexer, factoryLogs: chain.factoryLogs, factoryDeployBlock: k.factoryDeployBlock, log: deps.log }),
    epochGovernor,
    takeoverGovernor,
    rotation,
    zamaScheme,
    noir: kind === "noir" && noirProver ? { scheme: tallyScheme, prover: noirProver } : undefined,
    upkeep,
    dryRun: k.dryRun,
    maxTxPerRun: k.maxTxPerRun,
    lookbackEpochs: k.lookbackEpochs,
    intervalSeconds: Math.round(k.intervalMs / 1000),
    // A failed step is retried after the run interval at the soonest (at most 5 minutes), so a short
    // epoch cycle is not stalled by the default 5 minute base, and at the latest after
    // KEEPER_BACKOFF_MAX_SECONDS (default 5 intervals, 10 min to 6 h), so a few transient failures
    // cannot push a poll past tallyGrace.
    backoff: new Backoff({ baseMs: Math.min(5 * 60_000, k.intervalMs, k.backoffMaxMs), maxMs: k.backoffMaxMs }),
    activity: indexer?.activeTokens
      ? { activeTokens: (e, t) => indexer.activeTokens!(e, t), indexedAt: indexer.indexedAt ? () => indexer.indexedAt!() : undefined }
      : undefined,
    idleEpochs: k.idleEpochs,
    maxIndexerLagSeconds: k.maxIndexerLagSeconds,
    donation,
    log: deps.log,
  });
  deps.log("info", "tally keeper ready", {
    keeper: chain.writer.account,
    chainId: deps.chainId,
    dryRun: k.dryRun,
    maxTxPerRun: k.maxTxPerRun,
    lookbackEpochs: k.lookbackEpochs,
    intervalSeconds: Math.round(k.intervalMs / 1000),
    backoffMaxSeconds: Math.round(k.backoffMaxMs / 1000),
    idleEpochs: k.idleEpochs,
    rotationRounds: rotation ? (rotation.rounds ? "prepare, close, finalize" : "close, finalize") : "off",
    donations: donation ? "settle, distribute" : "off",
    votingScheme: kind,
    tallyScheme,
    references: refs ? "sync" : "off",
    liveUpkeep: live ? (k.liveVault ? "retry held fees, flush" : "retry held fees") : "off",
    deploymentDefaults: k.deploymentDefaults,
  });

  /** Checked before the first run (and again until it passes): the RPC's chain and the Noir toolchain. */
  let chainOk = !chain.publicClient;
  let proverOk = kind !== "noir" || !noirProver;
  return {
    name: "tally-keeper",
    intervalMs: k.intervalMs,
    async run() {
      if (!chainOk) {
        const id = await chain.publicClient!.getChainId();
        if (id !== deps.chainId) {
          deps.log("error", "keeper RPC serves another chain; not running", { chainId: deps.chainId, rpcChainId: id });
          return;
        }
        chainOk = true;
      }
      if (!proverOk) {
        try {
          const r = await noirProver!.init();
          proverOk = true;
          deps.log("info", "noir tally prover ready", { ...r });
        } catch (err) {
          // Proving steps fail (and back off) until this passes; every other step still runs.
          deps.log("error", "noir tally prover not ready", { error: err instanceof Error ? `${err.name}: ${err.message}`.slice(0, 300) : "unknown" });
        }
      }
      const summary = await keeper.run();
      deps.log("info", "tally keeper run", { ...summary });
    },
  };
}
