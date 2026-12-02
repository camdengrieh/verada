/**
 * Noir tally prover (docs/design/noir-voting-scheme.md, section 9.3): the keeper's replacement for
 * the Zama public decryption on chains whose voting scheme is `NoirVotingScheme` (Base).
 *
 * For a closed poll it reads the poll's parameters, rebuilds the recorded ballots from the
 * scheme's `BallotCast` + `BallotCiphertext` logs and checks them against the on-chain hash chain,
 * decrypts them with the decryptor secret, splits them into the circuit's batches of 32, executes
 * the tally circuit (noir_js), proves it with the native `bb` binary (`bb prove -t evm`, the
 * version the deployed verifier was generated with) and returns the next submission:
 * `submitBatch` for a full intermediate batch, then `submitTally` / `submitOutcome`.
 *
 * One call proves one batch: the keeper re-reads the poll (`tallyCursor`) before each step, so a
 * poll of many batches advances across steps and runs, and a restart resumes from the last
 * checkpoint on chain. Nothing here sends a transaction.
 *
 * The secret key only lives in memory. Nothing logged or thrown here carries it, a decrypted
 * choice, or a count (an outcome poll must reveal nothing but its winner).
 */
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { noirVotingSchemeAbi } from "@varada/sdk/abis";
import {
  BB_VERSION,
  GRUMPKIN_ORDER,
  NOIR_BATCH_SIZE,
  NOIR_MAX_OPTIONS,
  NOIR_TALLY_PUBLIC_INPUTS,
  NOIR_TALLY_VK_HASH,
  isOnCurve,
  planNoirTally,
  publicKeyOf,
  type GrumpkinPoint,
  type NoirCompiledCircuit,
  type NoirTallyParams,
  type NoirTallyPlan,
  type RecordedBallot,
  type TallyBatchOutput,
  type TallyCircuitInputs,
} from "@varada/sdk/noir";
import { bytesToHex, encodeAbiParameters, getAddress, keccak256, type Address, type Hex, type PublicClient } from "viem";
import type { KeeperAction } from "./chain.js";

const run = promisify(execFile);

// ------------------------------------------------------------------ decryptor key

/** A decryptor secret and the public key it belongs to (`keys(keyId)` on the scheme). */
export interface NoirDecryptorKey {
  sk: bigint;
  pk: GrumpkinPoint;
  /** Scheme key id, when the secret names one (informational: keys are matched by `pk`). */
  keyId?: number;
}

/** The decryptor secret could not be parsed or does not match its public key. Never names values. */
export class NoirKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NoirKeyError";
  }
}

const SK_FIELDS = ["sk", "secretKey", "secret", "privateKey"] as const;

const scalar = (v: unknown, what: string): bigint => {
  if (typeof v === "bigint") return v;
  if (typeof v === "number" && Number.isSafeInteger(v)) return BigInt(v);
  if (typeof v === "string" && /^(0x[0-9a-fA-F]{1,64}|[0-9]{1,78})$/.test(v.trim())) return BigInt(v.trim());
  throw new NoirKeyError(`${what} is not a hex or decimal integer`);
};

function oneKey(o: unknown, i: number): NoirDecryptorKey {
  const where = `key ${i}`;
  if (typeof o === "string" || typeof o === "bigint" || typeof o === "number") return keyOf(scalar(o, `${where} sk`), undefined, undefined, where);
  if (!o || typeof o !== "object") throw new NoirKeyError(`${where} is not an object`);
  const rec = o as Record<string, unknown>;
  const field = SK_FIELDS.find((f) => rec[f] !== undefined);
  if (!field) throw new NoirKeyError(`${where} has no sk`);
  const sk = scalar(rec[field], `${where} sk`);
  let pk: GrumpkinPoint | undefined;
  const p = rec.pk ?? rec.publicKey;
  if (p !== undefined) {
    if (!p || typeof p !== "object") throw new NoirKeyError(`${where} pk is not {x, y}`);
    const pp = p as Record<string, unknown>;
    pk = { x: scalar(pp.x, `${where} pk.x`), y: scalar(pp.y, `${where} pk.y`) };
  }
  const keyId = rec.keyId === undefined ? undefined : Number(scalar(rec.keyId, `${where} keyId`));
  return keyOf(sk, pk, keyId, where);
}

function keyOf(sk: bigint, pk: GrumpkinPoint | undefined, keyId: number | undefined, where: string): NoirDecryptorKey {
  if (sk <= 0n || sk >= GRUMPKIN_ORDER) throw new NoirKeyError(`${where} sk is out of range`);
  const derived = publicKeyOf(sk);
  if (pk && (pk.x !== derived.x || pk.y !== derived.y)) throw new NoirKeyError(`${where} pk is not sk * G`);
  if (!isOnCurve(derived)) throw new NoirKeyError(`${where} derives an invalid point`);
  return keyId === undefined ? { sk, pk: derived } : { sk, pk: derived, keyId };
}

/**
 * Parses the decryptor secret (`NOIR_DECRYPTOR_KEY`, Secrets Manager field `noirDecryptorKey`).
 * Accepted shapes, all JSON:
 *
 *   {"sk":"0x…","pk":{"x":"0x…","y":"0x…"}}            one key (the keygen file, `scripts/noir-keygen.ts`)
 *   {"keys":[{"sk":"0x…","keyId":1}, …]}                several keys (a rotation keeps the old one)
 *   [{"sk":"0x…"}, …]                                   the same as a bare array
 *   "0x…"                                               just the scalar (JSON string, or unquoted)
 *   0x…,0x…                                             several bare scalars, comma-separated (what
 *                                                       `noir-key secret-json --append` writes during a
 *                                                       rotation overlap)
 *
 * `sk` may also be called `secretKey`, `secret` or `privateKey`; every scalar is hex (`0x`) or a
 * decimal string. `pk` (or `publicKey`) and `keyId` are optional; when `pk` is given it must equal
 * `sk * G`. Other fields (`chainId`, `scheme`, `custody`, `createdAt`, notes) are ignored. Errors
 * never echo the input.
 */
export function parseNoirDecryptorKeys(raw: string): NoirDecryptorKey[] {
  const text = raw.trim();
  if (text === "") throw new NoirKeyError("empty decryptor key");
  let value: unknown;
  if (/^(0x[0-9a-fA-F]+|[0-9]+)$/.test(text)) value = text;
  else if (/^(0x[0-9a-fA-F]+|[0-9]+)(\s*,\s*(0x[0-9a-fA-F]+|[0-9]+))+$/.test(text)) value = text.split(",").map((x) => x.trim());
  else {
    try {
      value = JSON.parse(text);
    } catch {
      throw new NoirKeyError("decryptor key is not JSON or a scalar");
    }
  }
  const list = Array.isArray(value) ? value : value && typeof value === "object" && Array.isArray((value as { keys?: unknown }).keys) ? (value as { keys: unknown[] }).keys : [value];
  if (list.length === 0) throw new NoirKeyError("decryptor key list is empty");
  return list.map((o, i) => oneKey(o, i));
}

/** The JSON a fresh key is stored as (what `parseNoirDecryptorKeys` reads first). */
export function formatNoirDecryptorKey(k: { sk: bigint; pk: GrumpkinPoint }, extra: Record<string, unknown> = {}): string {
  const hex = (v: bigint) => `0x${v.toString(16).padStart(64, "0")}`;
  return JSON.stringify({ ...extra, sk: hex(k.sk), pk: { x: hex(k.pk.x), y: hex(k.pk.y) } }, null, 2);
}

// ------------------------------------------------------------------ poll reads

export interface NoirPollRef {
  scheme: Address;
  governor: Address;
  token: Address;
  scope: bigint;
}

/** Everything the tally of one poll depends on, read from the scheme. */
export interface NoirPollState extends NoirTallyParams {
  keyId: number;
  opened: boolean;
  isClosed: boolean;
  isFinal: boolean;
  ballots: number;
  processed: number;
  chainIn: bigint;
  stateIn: bigint;
  chainHead: bigint;
}

export interface NoirPollReader {
  poll(ref: NoirPollRef): Promise<NoirPollState>;
}

/** The scheme's storage does not have the layout this keeper was built for. */
export class NoirLayoutMismatch extends Error {
  constructor(detail: string) {
    super(`NoirVotingScheme storage layout mismatch: ${detail}`);
    this.name = "NoirLayoutMismatch";
  }
}

/**
 * Storage slot of `NoirVotingScheme._polls` (after `Ownable._owner`, `Ownable2Step._pendingOwner`,
 * `isGovernor`, `minCountedWeightOf`, `keys`, `keyCount|defaultKeyId`, `keyIdOf`;
 * `forge inspect NoirVotingScheme storageLayout`).
 */
export const NOIR_POLLS_SLOT = 7n;

/** Slot of `_polls[governor][token][scope]` (its first word). */
export function noirPollSlot(governor: Address, token: Address, scope: bigint, base = NOIR_POLLS_SLOT): bigint {
  const word = (types: { type: string }[], values: unknown[]) => BigInt(keccak256(encodeAbiParameters(types, values)));
  const g = word([{ type: "address" }, { type: "uint256" }], [getAddress(governor), base]);
  const t = word([{ type: "address" }, { type: "uint256" }], [getAddress(token), g]);
  return word([{ type: "uint256" }, { type: "uint256" }], [scope, t]);
}

/** The packed head of a `Poll` (slots 0 and 1), as `noirPollSlot` addresses it. */
export interface NoirPollHead {
  optionCount: number;
  opened: boolean;
  closed: boolean;
  isFinal: boolean;
  outcomeOnly: boolean;
  winner: number;
  keyId: number;
  ballotCount: number;
  counted: number;
  processed: number;
  minBallots: number;
  minCounted: bigint;
  minWeight: bigint;
}

/**
 * Decodes the first two words of a `Poll`: slot 0 packs `optionCount, opened, closed, isFinal,
 * outcomeOnly, winner` (one byte each), then `keyId, ballotCount, counted, processed, minBallots`
 * (uint32 each); `minCounted` (uint64) does not fit and opens slot 1, followed by `minWeight`.
 * None of these is exposed by a view, and the circuit's public inputs need `minCounted`,
 * `minWeight` and `minBallots` exactly as the poll stored them.
 */
export function decodeNoirPollHead(slot0: bigint, slot1: bigint): NoirPollHead {
  const bits = (w: bigint, offset: number, width: number) => (w >> BigInt(offset * 8)) & ((1n << BigInt(width * 8)) - 1n);
  return {
    optionCount: Number(bits(slot0, 0, 1)),
    opened: bits(slot0, 1, 1) !== 0n,
    closed: bits(slot0, 2, 1) !== 0n,
    isFinal: bits(slot0, 3, 1) !== 0n,
    outcomeOnly: bits(slot0, 4, 1) !== 0n,
    winner: Number(bits(slot0, 5, 1)),
    keyId: Number(bits(slot0, 6, 4)),
    ballotCount: Number(bits(slot0, 10, 4)),
    counted: Number(bits(slot0, 14, 4)),
    processed: Number(bits(slot0, 18, 4)),
    minBallots: Number(bits(slot0, 22, 4)),
    minCounted: bits(slot1, 0, 8),
    minWeight: bits(slot1, 8, 8),
  };
}

export type NoirReadClient = Pick<PublicClient, "readContract" | "getStorageAt">;

/**
 * Reads a poll: the views (`tallyCursor`, `pollId`, `keys`, `optionCountOf`, `isClosed`) and the
 * packed storage head for the hidden parameters. The storage decode is checked field by field
 * against the views, so a scheme with another layout fails loudly instead of being proven with
 * wrong parameters.
 */
export function createNoirPollReader(client: NoirReadClient, opts: { pollsSlot?: bigint } = {}): NoirPollReader {
  return {
    async poll(ref) {
      const base = { address: ref.scheme, abi: noirVotingSchemeAbi } as const;
      const args = [ref.governor, ref.token, ref.scope] as const;
      const slot = noirPollSlot(ref.governor, ref.token, ref.scope, opts.pollsSlot);
      const at = (s: bigint) => client.getStorageAt({ address: ref.scheme, slot: `0x${s.toString(16).padStart(64, "0")}` as Hex });
      const [cursor, pollId, optionCount, isClosed, s0, s1] = await Promise.all([
        client.readContract({ ...base, functionName: "tallyCursor", args }),
        client.readContract({ ...base, functionName: "pollId", args }),
        client.readContract({ ...base, functionName: "optionCountOf", args }),
        client.readContract({ ...base, functionName: "isClosed", args }),
        at(slot),
        at(slot + 1n),
      ]);
      const [keyId, ballots, processed, chainIn, stateIn, chainHead] = cursor as readonly [number, number, number, bigint, bigint, bigint];
      const head = decodeNoirPollHead(BigInt(s0 ?? "0x0"), BigInt(s1 ?? "0x0"));
      const checks: [string, unknown, unknown][] = [
        ["keyId", head.keyId, Number(keyId)],
        ["ballotCount", head.ballotCount, Number(ballots)],
        ["processed", head.processed, Number(processed)],
        ["optionCount", head.optionCount, Number(optionCount)],
        ["closed", head.closed, isClosed],
      ];
      for (const [name, got, want] of checks) if (got !== want) throw new NoirLayoutMismatch(`${name} decoded ${String(got)}, view says ${String(want)}`);
      if (!head.opened) throw new Error("poll is not open");
      const [x, y] = (await client.readContract({ ...base, functionName: "keys", args: [Number(keyId)] })) as readonly [bigint, bigint];
      const pk = { x, y };
      if (!isOnCurve(pk)) throw new Error(`scheme has no key ${keyId}`);
      return {
        pollId: pollId as bigint,
        pk,
        optionCount: head.optionCount,
        outcome: head.outcomeOnly,
        minCounted: head.minCounted,
        minWeight: head.minWeight,
        minBallots: head.minBallots,
        keyId: head.keyId,
        opened: head.opened,
        isClosed: head.closed,
        isFinal: head.isFinal,
        ballots: Number(ballots),
        processed: Number(processed),
        chainIn,
        stateIn,
        chainHead,
      };
    },
  };
}

// ------------------------------------------------------------------ ballot logs

export interface NoirBallotSource {
  /**
   * The poll's recorded ballots, index 0 first. `refresh` drops anything cached for the poll and
   * reads its logs again from the start (after the ballots failed to rebuild the chain head).
   */
  ballots(ref: NoirPollRef, opts?: { refresh?: boolean }): Promise<RecordedBallot[]>;
}

export type NoirLogClient = Pick<PublicClient, "getBlockNumber" | "getContractEvents">;

const pollKeyOf = (governor: string, token: string, scope: bigint) => `${governor.toLowerCase()}:${token.toLowerCase()}:${scope}`;

interface CastLog {
  transactionHash: Hex | null;
  logIndex: number | null;
  args: { governor?: Address; token?: Address; scope?: bigint; voter?: Address; weight?: bigint };
}
interface CipherLog {
  transactionHash: Hex | null;
  logIndex: number | null;
  args: { governor?: Address; token?: Address; scope?: bigint; index?: bigint; ex?: bigint; ey?: bigint; c?: bigint };
}

/**
 * Ballots from the scheme's logs over RPC. One incremental scan of the scheme's `BallotCast` and
 * `BallotCiphertext` events (every poll at once, `chunk` blocks per request, from `fromBlock`, the
 * scheme's deploy block) is kept in memory and extended each call, so a poll's ballots cost no
 * extra requests. A `BallotCiphertext` is paired with the `BallotCast` right before it in the same
 * transaction (the scheme emits both in `castBallot`). A refresh re-reads one poll's logs with its
 * indexed topics.
 *
 * The incremental scan stops `confirmations` blocks below the head, so the cache that every later
 * call builds on never holds logs of blocks that may still be reorged out (a cached log is never
 * read again). A refresh reads up to the head: it replaces one poll's entry, and its ballots are
 * only used once they rebuild the scheme's on-chain chain head, so a ballot cast in the last few
 * blocks is still found the first time a poll is tallied.
 */
export function createRpcBallotSource(
  client: NoirLogClient,
  scheme: Address,
  opts: { fromBlock?: bigint; chunk?: bigint; confirmations?: bigint } = {},
): NoirBallotSource {
  const chunk = opts.chunk ?? 10_000n;
  const start = opts.fromBlock ?? 0n;
  const confirmations = opts.confirmations ?? 0n;
  if (confirmations < 0n) throw new RangeError("confirmations must be non-negative");
  const polls = new Map<string, Map<number, RecordedBallot>>();
  let next = start;
  let scanning: Promise<void> | undefined;

  const ingest = (casts: readonly CastLog[], ciphers: readonly CipherLog[], into?: Map<string, Map<number, RecordedBallot>>) => {
    const target = into ?? polls;
    const castAt = new Map(casts.map((c) => [`${c.transactionHash}:${c.logIndex}`, c]));
    for (const ct of ciphers) {
      const a = ct.args;
      const cast = castAt.get(`${ct.transactionHash}:${(ct.logIndex ?? 0) - 1}`);
      if (!cast) throw new Error(`BallotCiphertext ${String(a.index)} has no BallotCast before it`);
      if (a.governor === undefined || a.token === undefined || a.scope === undefined || a.index === undefined || a.ex === undefined || a.ey === undefined || a.c === undefined) {
        throw new Error("BallotCiphertext log is missing fields");
      }
      const ca = cast.args;
      if (ca.voter === undefined || ca.weight === undefined || ca.scope !== a.scope || ca.governor?.toLowerCase() !== a.governor.toLowerCase() || ca.token?.toLowerCase() !== a.token.toLowerCase()) {
        throw new Error("BallotCast and BallotCiphertext of a transaction disagree");
      }
      const key = pollKeyOf(a.governor, a.token, a.scope);
      let m = target.get(key);
      if (!m) target.set(key, (m = new Map()));
      m.set(Number(a.index), { voter: getAddress(ca.voter), weight: ca.weight, ex: a.ex, ey: a.ey, c: a.c });
    }
  };

  const read = async (fromBlock: bigint, toBlock: bigint, args?: { governor: Address; token: Address; scope: bigint }) => {
    const filter = { address: scheme, abi: noirVotingSchemeAbi, fromBlock, toBlock, strict: true, ...(args ? { args } : {}) } as const;
    const [casts, ciphers] = await Promise.all([
      client.getContractEvents({ ...filter, eventName: "BallotCast" } as never) as Promise<CastLog[]>,
      client.getContractEvents({ ...filter, eventName: "BallotCiphertext" } as never) as Promise<CipherLog[]>,
    ]);
    return { casts, ciphers };
  };

  const scan = async () => {
    const latest = (await client.getBlockNumber()) - confirmations;
    while (next <= latest) {
      const to = next + chunk - 1n < latest ? next + chunk - 1n : latest;
      const { casts, ciphers } = await read(next, to);
      ingest(casts, ciphers);
      next = to + 1n;
    }
  };

  const ordered = (m: Map<number, RecordedBallot> | undefined): RecordedBallot[] => {
    if (!m) return [];
    const out: RecordedBallot[] = [];
    for (let i = 0; i < m.size; i++) {
      const b = m.get(i);
      if (!b) throw new Error(`ballot index ${i} missing from the logs`);
      out.push(b);
    }
    return out;
  };

  return {
    async ballots(ref, o = {}) {
      const key = pollKeyOf(ref.governor, ref.token, ref.scope);
      if (o.refresh) {
        const latest = await client.getBlockNumber();
        const fresh = new Map<string, Map<number, RecordedBallot>>();
        for (let lo = start; lo <= latest; lo += chunk) {
          const hi = lo + chunk - 1n < latest ? lo + chunk - 1n : latest;
          const { casts, ciphers } = await read(lo, hi, { governor: ref.governor, token: ref.token, scope: ref.scope });
          ingest(casts, ciphers, fresh);
        }
        polls.set(key, fresh.get(key) ?? new Map());
        return ordered(polls.get(key));
      }
      // One scan at a time; concurrent callers share it.
      scanning ??= scan().finally(() => {
        scanning = undefined;
      });
      await scanning;
      return ordered(polls.get(key));
    },
  };
}

// ------------------------------------------------------------------ proving

export interface NoirProof {
  proof: Hex;
  publicInputs: Hex[];
}

/** Executes the tally circuit and proves a witness. */
export interface NoirProvingBackend {
  /** Checks the toolchain once (bb version, VK hash); throws when it is not the pinned one. */
  init?(): Promise<{ bbVersion: string; vkHash: Hex }>;
  execute(inputs: TallyCircuitInputs): Promise<{ witness: Uint8Array; output: TallyBatchOutput }>;
  prove(witness: Uint8Array): Promise<NoirProof>;
}

/** The toolchain is not the one the deployed verifier was built for. */
export class NoirToolchainMismatch extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NoirToolchainMismatch";
  }
}

export interface NativeBackendOptions {
  /** Native `bb` (default `$BB`, else `bb` on the PATH). Must be `BB_VERSION`. */
  bb?: string;
  /** Compiled tally circuit JSON (default: the one shipped with `@varada/sdk`). */
  circuitPath?: string;
  /** Kills a `bb` call after this long (default 10 minutes). */
  timeoutMs?: number;
  /** Expected VK hash (default `NOIR_TALLY_VK_HASH`, the deployed verifier's). */
  vkHash?: Hex;
  /** Expected `bb --version` (default `BB_VERSION`). */
  bbVersion?: string;
}

/** Path of the tally circuit shipped with `@varada/sdk` (`@varada/sdk/noir/circuits/tally.json`). */
export function sdkTallyCircuitPath(): string {
  return createRequire(import.meta.url).resolve("@varada/sdk/noir/circuits/tally.json");
}

type NoirJs = typeof import("@noir-lang/noir_js");
let noirJs: Promise<NoirJs> | undefined;
/** noir_js from the publisher's own dependencies (the SDK's is an optional peer, not installed in the image). */
const loadNoirJs = () => {
  noirJs ??= import("@noir-lang/noir_js").catch((err: unknown) => {
    noirJs = undefined;
    throw err;
  });
  return noirJs;
};

const words = (buf: Uint8Array): Hex[] => {
  const out: Hex[] = [];
  for (let i = 0; i < buf.length; i += 32) out.push(bytesToHex(buf.subarray(i, i + 32)));
  return out;
};

/**
 * The only variables `bb` is started with: what a process needs to run and find its files (`PATH`,
 * `HOME`, where bb caches the CRS in `~/.bb-crs`, temp dirs, locale), the proxy settings of its
 * first CRS download and its thread count override. Never the keeper's secrets (`KEEPER_PRIVATE_KEY`, `NOIR_DECRYPTOR_KEY`, RPC
 * URLs with keys): bb has no use for them, and a child process should not hold them.
 */
export const BB_ENV_KEYS = [
  "PATH",
  "HOME",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "NO_PROXY",
  "no_proxy",
  // Barretenberg's thread count override, should a task need to cap it.
  "HARDWARE_CONCURRENCY",
] as const;

/** {@link BB_ENV_KEYS} picked from `env` (unset ones left out). */
export function bbEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const k of BB_ENV_KEYS) if (env[k] !== undefined) out[k] = env[k];
  return out;
}

/**
 * noir_js for the witness and the native `bb` for the proof (UltraHonk, ZK, keccak transcript:
 * `bb prove -t evm`). `init` checks `bb --version` and that the circuit's VK hash equals the
 * deployed verifier's, then keeps the VK for every later proof. The witness (it holds the secret
 * key and every choice) is written with mode 0600 into a private temp directory that is removed
 * after each proof.
 */
export function createNativeBackend(opts: NativeBackendOptions = {}): NoirProvingBackend {
  const bb = opts.bb ?? process.env.BB ?? "bb";
  const timeout = opts.timeoutMs ?? 10 * 60_000;
  const circuitPath = opts.circuitPath ?? sdkTallyCircuitPath();
  let circuit: Promise<NoirCompiledCircuit> | undefined;
  let ready: Promise<{ bbVersion: string; vkHash: Hex; vk: Buffer }> | undefined;
  const loadCircuit = () => (circuit ??= readFile(circuitPath, "utf8").then((t) => JSON.parse(t) as NoirCompiledCircuit));

  const withDir = async <T>(fn: (dir: string) => Promise<T>): Promise<T> => {
    const dir = await mkdtemp(join(tmpdir(), "varada-noir-"));
    try {
      return await fn(dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
  // A minimal environment: the keeper's secrets stay in this process.
  const bbRun = (args: string[]) => run(bb, args, { maxBuffer: 64 << 20, timeout, killSignal: "SIGKILL", env: bbEnv() });

  const init = () =>
    (ready ??= (async () => {
      const { stdout } = await bbRun(["--version"]);
      const version = stdout.trim().replace(/^v/, "");
      const want = opts.bbVersion ?? BB_VERSION;
      if (version !== want) throw new NoirToolchainMismatch(`bb is ${version}, the deployed verifier needs ${want}`);
      return withDir(async (dir) => {
        await bbRun(["write_vk", "-b", circuitPath, "-o", dir, "-t", "evm"]);
        const vkHash = bytesToHex(await readFile(join(dir, "vk_hash")));
        const expected = (opts.vkHash ?? NOIR_TALLY_VK_HASH).toLowerCase();
        if (vkHash.toLowerCase() !== expected) throw new NoirToolchainMismatch(`tally circuit VK hash ${vkHash} is not the deployed verifier's ${expected}`);
        return { bbVersion: version, vkHash, vk: await readFile(join(dir, "vk")) };
      });
    })().catch((err: unknown) => {
      ready = undefined;
      throw err;
    }));

  return {
    async init() {
      const r = await init();
      return { bbVersion: r.bbVersion, vkHash: r.vkHash };
    },
    async execute(inputs) {
      const [{ Noir }, c] = await Promise.all([loadNoirJs(), loadCircuit()]);
      const noir = new Noir(c as ConstructorParameters<NoirJs["Noir"]>[0]);
      const { witness, returnValue } = await noir.execute(inputs as Parameters<InstanceType<NoirJs["Noir"]>["execute"]>[0]);
      const [chainOut, stateOut, counts, winner] = returnValue as [string, string, string[], string];
      if (!Array.isArray(counts) || counts.length !== NOIR_MAX_OPTIONS) throw new Error("unexpected tally circuit return shape");
      return { witness, output: { chainOut: BigInt(chainOut), stateOut: BigInt(stateOut), countsOut: counts.map((v) => BigInt(v)), winner: Number(BigInt(winner)) } };
    },
    async prove(witness) {
      const { vk } = await init();
      return withDir(async (dir) => {
        const w = join(dir, "witness.gz");
        const k = join(dir, "vk");
        await writeFile(w, witness, { mode: 0o600 });
        await writeFile(k, vk);
        await bbRun(["prove", "-b", circuitPath, "-w", w, "-k", k, "-o", dir, "-t", "evm"]);
        const proof = await readFile(join(dir, "proof"));
        const pi = words(await readFile(join(dir, "public_inputs")));
        if (pi.length !== NOIR_TALLY_PUBLIC_INPUTS) throw new Error(`bb wrote ${pi.length} public inputs, expected ${NOIR_TALLY_PUBLIC_INPUTS}`);
        return { proof: bytesToHex(proof), publicInputs: pi };
      });
    },
  };
}

// ------------------------------------------------------------------ the prover

export type NoirSubmitAction = Extract<KeeperAction, { kind: "submitBatch" | "submitTally" | "submitOutcome" }>;

export interface NoirSubmission {
  action: NoirSubmitAction;
  /** 0-based index of the proven batch and the poll's batch count. */
  batch: number;
  batches: number;
  /** Ballots in the poll, and in this batch. */
  ballots: number;
  batchBallots: number;
  executeMs: number;
  proveMs: number;
}

export interface NoirTallyPlanSummary {
  next: NoirSubmitAction["kind"];
  batches: number;
  remainingBatches: number;
  ballots: number;
  keyId: number;
}

export interface NoirTallyProver {
  /** Checks the toolchain (and that a key is loaded); throws when proving cannot work. */
  init(): Promise<{ bbVersion?: string; vkHash?: Hex; keys: number }>;
  /** Proves the next batch of a closed poll and returns its submission. */
  next(poll: NoirPollRef & { outcome: boolean }): Promise<NoirSubmission>;
  /** Everything but proving (dry run): read, rebuild, check the chain, decrypt and batch. */
  plan(poll: NoirPollRef & { outcome: boolean }): Promise<NoirTallyPlanSummary>;
}

/** No loaded secret matches the poll's pinned key. */
export class NoirKeyUnavailable extends Error {
  constructor(readonly keyId: number) {
    super(`no decryptor secret for the poll's key ${keyId}`);
    this.name = "NoirKeyUnavailable";
  }
}

/**
 * A prover for a keeper whose decryptor secret could not be loaded: `init`, `plan` and `next` all
 * throw a {@link NoirKeyError} with `reason` (which must not carry the secret). Proving steps fail
 * and back off, and the job logs `noir tally prover not ready` every run, while every step that
 * needs no proof (ballot preparation, closing polls, finalizing epochs without ballots or with a
 * final tally, settling and donating, rotation steps, upkeep) still runs.
 */
export function createUnavailableNoirProver(reason: string): NoirTallyProver {
  const fail = async (): Promise<never> => {
    throw new NoirKeyError(`decryptor key unavailable: ${reason}`);
  };
  return { init: fail, plan: fail, next: fail };
}

export interface NoirTallyProverDeps {
  reader: NoirPollReader;
  ballots: NoirBallotSource;
  keys: readonly NoirDecryptorKey[];
  backend: NoirProvingBackend;
  /** Wall clock in ms (tests). */
  now?: () => number;
}

const sameOutput = (a: TallyBatchOutput, b: TallyBatchOutput) =>
  a.chainOut === b.chainOut && a.stateOut === b.stateOut && a.winner === b.winner && a.countsOut.length === b.countsOut.length && a.countsOut.every((v, i) => v === b.countsOut[i]);

export function createNoirTallyProver(deps: NoirTallyProverDeps): NoirTallyProver {
  const now = deps.now ?? Date.now;
  if (deps.keys.length === 0) throw new NoirKeyError("no decryptor key loaded");

  /**
   * The last plan of each poll (decrypting every ballot is the slow part, in pure TS): reused for
   * the poll's next batch while the chain still matches it (same head and count, and the batch at
   * the new cursor starts from the cursor's chain value and state). Dropped once the poll is final.
   */
  const plans = new Map<string, NoirTallyPlan>();
  const MAX_PLANS = 64;
  const pollKey = (r: NoirPollRef) => `${r.scheme}:${r.governor}:${r.token}:${r.scope}`.toLowerCase();

  const prepare = async (poll: NoirPollRef & { outcome: boolean }): Promise<{ st: NoirPollState; plan: NoirTallyPlan }> => {
    const st = await deps.reader.poll(poll);
    const pk = pollKey(poll);
    if (st.isFinal) plans.delete(pk);
    if (!st.isClosed) throw new Error("poll is not closed");
    if (st.isFinal) throw new Error("poll tally is already final");
    if (st.outcome !== poll.outcome) throw new Error(st.outcome ? "poll was closed for its outcome, not a tally" : "poll was closed for a tally, not its outcome");
    const key = deps.keys.find((k) => k.pk.x === st.pk.x && k.pk.y === st.pk.y);
    if (!key) throw new NoirKeyUnavailable(st.keyId);
    const cached = plans.get(pk);
    if (cached && cached.chainHead === st.chainHead && cached.choices.length === st.ballots) {
      const i = cached.batches.findIndex((b) => b.start === st.processed);
      const b = cached.batches[i];
      if (b && b.chainIn === st.chainIn && b.stateIn === st.stateIn) return { st, plan: { ...cached, batches: cached.batches.slice(i) } };
    }
    const plan = (ballots: RecordedBallot[]) =>
      planNoirTally({
        params: st,
        sk: key.sk,
        ballots,
        processed: st.processed,
        expect: { chainIn: st.chainIn, stateIn: st.stateIn, chainHead: st.chainHead, ballots: st.ballots },
        batchSize: NOIR_BATCH_SIZE,
      });
    let built: NoirTallyPlan;
    try {
      built = plan(await deps.ballots.ballots(poll));
    } catch {
      // Missing or reorged logs: read the poll's logs again before giving up.
      built = plan(await deps.ballots.ballots(poll, { refresh: true }));
    }
    if (plans.size >= MAX_PLANS) plans.delete(plans.keys().next().value!);
    plans.set(pk, built);
    return { st, plan: built };
  };

  const nextKind = (plan: NoirTallyPlan): NoirSubmitAction["kind"] => {
    const b = plan.batches[0]!;
    if (!b.finalize) return "submitBatch";
    return plan.final.kind === "tally" ? "submitTally" : "submitOutcome";
  };

  return {
    async init() {
      const r = deps.backend.init ? await deps.backend.init() : {};
      return { ...r, keys: deps.keys.length };
    },
    async plan(poll) {
      const { st, plan } = await prepare(poll);
      if (plan.batches.length === 0) throw new Error("no batch left to prove");
      return { next: nextKind(plan), batches: Math.ceil(st.ballots / NOIR_BATCH_SIZE), remainingBatches: plan.batches.length, ballots: st.ballots, keyId: st.keyId };
    },
    async next(poll) {
      const { st, plan } = await prepare(poll);
      const batch = plan.batches[0];
      if (!batch) throw new Error("no batch left to prove");
      const t0 = now();
      const { witness, output } = await deps.backend.execute(batch.inputs);
      const t1 = now();
      if (!sameOutput(output, batch.output)) throw new Error("tally circuit output differs from the planned batch");
      const proof = await deps.backend.prove(witness);
      const t2 = now();
      if (proof.publicInputs.length !== batch.publicInputs.length || proof.publicInputs.some((v, i) => v.toLowerCase() !== batch.publicInputs[i]!.toLowerCase())) {
        throw new Error("proof public inputs differ from what the scheme will check");
      }
      const { scheme, governor, token, scope } = poll;
      let action: NoirSubmitAction;
      if (!batch.finalize) action = { kind: "submitBatch", scheme, governor, token, scope, stateOut: output.stateOut, proof: proof.proof };
      else if (plan.final.kind === "tally") {
        const counts = output.countsOut.slice(0, st.optionCount);
        action = { kind: "submitTally", scheme, governor, token, scope, cleartexts: encodeAbiParameters([{ type: "uint64[]" }], [counts]), proof: proof.proof };
      } else {
        action = { kind: "submitOutcome", scheme, governor, token, scope, cleartexts: encodeAbiParameters([{ type: "uint256" }], [BigInt(output.winner)]), proof: proof.proof };
      }
      return {
        action,
        batch: batch.index,
        batches: Math.ceil(st.ballots / NOIR_BATCH_SIZE),
        ballots: st.ballots,
        batchBallots: batch.ballots.length,
        executeMs: t1 - t0,
        proveMs: t2 - t1,
      };
    },
  };
}
