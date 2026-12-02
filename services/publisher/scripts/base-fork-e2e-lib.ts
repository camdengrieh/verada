/**
 * End to end of the Base keeper against the DEPLOYED Base contracts on a local anvil fork (never a
 * live chain): it refuses to run unless the RPC is anvil serving chain 8453. Run by
 * `scripts/base-fork-e2e.ts` (CLI) and by the web app's fork suite
 * (apps/web/test/fork/base-e2e.fork.test.ts), which builds every ballot with the app's own
 * `noirVoteAdapter` through the `buildBallot` seam.
 *
 * 1. A throwaway TEST decryptor key is generated and installed as the scheme's default key, the
 *    owner impersonated on the fork only (the real key is never read).
 * 2. A weekly token is launched through the factory and three holders buy it through the Universal
 *    Router before the launch snapshot.
 * 3. One real keeper round (`createTallyKeeperJob`, the production job: viem chain, Noir prover with
 *    native bb, upkeep) prepares the epoch's ballot from the catalogue (entries and proofs from the
 *    published build's tree.json, standing in for the indexer).
 * 4. The holders cast ballots built with @varada/sdk/noir (one also through the ballot circuit).
 * 5. After the epoch ends, keeper rounds close it, prove and submit the tally, finalize, settle and
 *    distribute; the winning cause's org must receive the donation.
 * With --live: a live token's rotation round is also voted on and the keeper proves its outcome.
 *
 * Prints proving times and gas per keeper transaction.
 */
import { readFileSync } from "node:fs";
import {
  ALL_CATEGORIES_MASK,
  ALL_REGIONS_MASK,
  causeIdOfOrg,
  getDeployment,
  swapEnvironmentOf,
  buildSwapCalldata,
  varadaPoolKey,
  poolIdOf,
  rotationPollScope,
} from "@varada/sdk";
import {
  causeRegistryAbi,
  epochGovernorAbi,
  noirVotingSchemeAbi,
  rotationGovernorAbi,
  varadaFactoryAbi,
  donationDistributorAbi,
} from "@varada/sdk/abis";
import { encryptBallot, noirKeygen, readNoirPoll } from "@varada/sdk/noir";
import {
  createPublicClient,
  createTestClient,
  createWalletClient,
  erc20Abi,
  getAddress,
  http,
  keccak256,
  parseEther,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { readConfig } from "../src/env.js";
import { createTallyKeeperJob } from "../src/jobs/tally-keeper.js";
import { formatNoirDecryptorKey } from "../src/keeper/noir.js";

/** One ballot to build: the poll (scheme, governor, token, scope), the voter and the option. */
export interface E2EBallotRequest {
  scheme: Address;
  governor: Address;
  token: Address;
  scope: bigint;
  voter: Address;
  choice: number;
  /** The fork client (for the poll reads). */
  client: PublicClient;
  /**
   * The TEST key the run installed as the scheme's default (fork only): a ballot builder that pins
   * keys (the web app's Noir adapter) adds it next to the record's pinned keys.
   */
  testKey: { keyId: number; pk: { x: bigint; y: bigint } };
}

export interface BaseForkE2EOptions {
  /** The anvil fork of Base. */
  rpc: string;
  /** The published catalogue build's tree.json (stands in for the indexer's catalogue routes). */
  tree?: string;
  /** Also run a live token's rotation round. */
  live?: boolean;
  /** Native bb binary for the keeper's prover (BB_PATH). */
  bb?: string;
  /** Builds the `castBallot` bytes; default @varada/sdk/noir (the first weekly ballot through the ballot circuit). */
  buildBallot?: (r: E2EBallotRequest) => Promise<Hex>;
  /** ETH each weekly voter buys with (one voter per entry; default 0.5, 0.3, 0.2). */
  weeklyBuys?: string[];
  log?: (line: string) => void;
}

export async function runBaseForkE2E(opts: BaseForkE2EOptions): Promise<Record<string, unknown>> {
  const RPC = opts.rpc;
  const TREE = opts.tree ?? new URL("../../../../../../.catalog/build-v2/tree.json", import.meta.url).pathname;
  const LIVE = opts.live ?? false;
  const OWNER = getAddress("0x86Ee4f0aB954D101B408Ac8791402679d9E2ffDE");
  const d = getDeployment(8453);
  const SCHEME = d.votingScheme;
  const EG = d.epochGovernor;
  const env = swapEnvironmentOf(8453);

  const transport = http(RPC, { timeout: 1_800_000 });
  const pub = createPublicClient({ chain: base, transport }) as PublicClient;
  const test = createTestClient({ chain: base, mode: "anvil", transport });
  const wallet = createWalletClient({ chain: base, transport });

  const out: Record<string, unknown> = {};
  const emit = opts.log ?? ((line: string) => console.log(line));
  const note = (msg: string, data?: Record<string, unknown>) =>
    emit(`[e2e] ${msg}${data ? ` ${JSON.stringify(data, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}` : ""}`);
  const allMined: { round: string; tx: string; gasUsed: bigint }[] = [];
  const mined = (round: string, txs: { tx: string; gasUsed: bigint }[]) => allMined.push(...txs.map((t) => ({ round, ...t })));
  const ballots: { kind: string; voter: Address; choice: number; tx: Hex; gasUsed: bigint; buildMs: number }[] = [];

  async function receiptOf(hash: Hex) {
    const deadline = Date.now() + 1_800_000;
    for (;;) {
      const r = await pub.getTransactionReceipt({ hash }).catch(() => null);
      if (r) return r;
      if (Date.now() > deadline) throw new Error(`no receipt for ${hash}`);
      await new Promise((ok) => setTimeout(ok, 1_000));
    }
  }
  async function as(account: Address, call: () => Promise<Hex>): Promise<{ gasUsed: bigint; hash: Hex }> {
    await test.impersonateAccount({ address: account });
    // Top up for gas, never lower: the live round funds its whale buys beforehand.
    if ((await pub.getBalance({ address: account })) < parseEther("10")) await test.setBalance({ address: account, value: parseEther("10") });
    const hash = await call();
    // A forked anvil fetches untouched state from the remote RPC, which can take minutes. Poll the
    // receipt itself: anvil can return the hash before the automined block exists, and with no
    // later block `waitForTransactionReceipt` (which rechecks on new blocks) would never see it.
    const r = await receiptOf(hash);
    await test.stopImpersonatingAccount({ address: account });
    if (r.status !== "success") throw new Error(`tx ${hash} reverted`);
    return { gasUsed: r.gasUsed, hash };
  }
  const write = (account: Address, address: Address, abi: unknown, functionName: string, args: readonly unknown[], value?: bigint) =>
    // Explicit gas: estimates on a fork can undershoot cold state (a fresh holder's first checkpoint).
    as(account, () => wallet.writeContract({ account, address, abi, functionName, args, value, gas: 15_000_000n, chain: base } as never));
  const read = <T>(address: Address, abi: unknown, functionName: string, args: readonly unknown[] = []) =>
    pub.readContract({ address, abi, functionName, args } as never) as Promise<T>;

  async function warpTo(t: bigint) {
    const now = (await pub.getBlock()).timestamp;
    if (t > now) await test.setNextBlockTimestamp({ timestamp: t });
    await test.mine({ blocks: 1 });
  }

  // ---- catalogue entries from the published build (the indexer's /api/catalog/entries)
  function catalogSource() {
    const dump = JSON.parse(readFileSync(TREE, "utf8")) as { tree: Hex[]; values: { value: [number, number, Hex]; treeIndex: number }[] };
    const at = new Map<string, { orgId: Hex; treeIndex: number }>();
    for (const v of dump.values) at.set(`${Number(v.value[0])}:${Number(v.value[1])}`, { orgId: v.value[2], treeIndex: v.treeIndex });
    const proof = (i: number) => {
      const p: Hex[] = [];
      while (i > 0) {
        p.push(dump.tree[i % 2 === 1 ? i + 1 : i - 1]!);
        i = Math.floor((i - 1) / 2);
      }
      return p;
    };
    return {
      root: dump.tree[0]!,
      async catalogEntries(want: { bucket: number; index: number }[]) {
        return {
          root: dump.tree[0]!,
          items: want.map((w) => {
            const e = at.get(`${w.bucket}:${w.index}`);
            if (!e) throw new Error(`no catalogue entry ${w.bucket}:${w.index}`);
            return { bucket: w.bucket, index: w.index, orgId: e.orgId, proof: proof(e.treeIndex) };
          }),
        };
      },
    };
  }

  async function main() {
    // ---- safety: an anvil fork of Base, never a live chain
    const client = String(await pub.request({ method: "web3_clientVersion" } as never));
    const chainId = await pub.getChainId();
    if (!/anvil/i.test(client) || chainId !== 8453) throw new Error(`refusing: ${RPC} is ${client} on chain ${chainId}, not an anvil fork of Base`);
    const forkBlock = await pub.getBlockNumber();
    note("fork", { client, chainId, forkBlock });

    // ---- 1. TEST decryptor key as the default key
    const key = noirKeygen();
    const keyCount = await read<number>(SCHEME, noirVotingSchemeAbi, "keyCount");
    await write(OWNER, SCHEME, noirVotingSchemeAbi, "addKey", [key.pk.x, key.pk.y, keccak256(toHex("varada base fork e2e TEST key"))]);
    await write(OWNER, SCHEME, noirVotingSchemeAbi, "setDefaultKey", [keyCount + 1]);
    note("test key installed as default", { keyId: keyCount + 1 });
    const testKey = { keyId: keyCount + 1, pk: key.pk };

    // ---- keeper (the production job) over the fork, from a fresh key
    const tokens: Address[] = [];
    const catalog = catalogSource();
    const logs: { level: string; msg: string; data?: Record<string, unknown> }[] = [];
    const keeperKey = generatePrivateKey();
    const keeperAddr = privateKeyToAccount(keeperKey).address;
    await test.setBalance({ address: keeperAddr, value: parseEther("1") });
    const cfg = readConfig({
      CHAIN_ID: "8453",
      KEEPER_ENABLED: "true",
      KEEPER_RPC_URL: RPC,
      KEEPER_PRIVATE_KEY: keeperKey,
      NOIR_DECRYPTOR_KEY: formatNoirDecryptorKey(key, { chainId: 8453, note: "fork TEST key" }),
      KEEPER_LOG_FROM_BLOCK: forkBlock.toString(),
      KEEPER_LOG_CHUNK: "5000",
      // The keeper finalizes every unfinalized epoch in its lookback, oldest first, including the
      // new token's pre-launch epochs: the cap must cover them plus the run's real steps, or the
      // voted epoch is never reached (a 300-epoch lookback under a 40-tx cap stalled the tally).
      KEEPER_MAX_TX_PER_RUN: "120",
      // Wide enough to keep following the voted epoch through the donation rounds (8 x 6 h = 64
      // epochs of 45 minutes), no wider.
      KEEPER_LOOKBACK_EPOCHS: "72",
      KEEPER_IDLE_EPOCHS: "0",
      KEEPER_RPC_TIMEOUT_SECONDS: "1800",
      KEEPER_RECEIPT_TIMEOUT_SECONDS: "1800",
      ...(opts.bb ? { BB_PATH: opts.bb } : {}),
    });
    const job = createTallyKeeperJob({
      keeper: cfg.keeper,
      chainId: 8453,
      indexer: {
        listTokens: async () => ({ items: tokens.map((address) => ({ address })) as never, rejected: 0 }),
        catalogEntries: (at, root) => {
          if (root && root.toLowerCase() !== catalog.root.toLowerCase()) throw new Error("unknown catalogue root");
          return catalog.catalogEntries(at);
        },
        agentPicks: async () => null,
      },
      log: (level, msg, data) => {
        logs.push({ level, msg, data });
        if (level !== "info" || /mined|proven|dry run|ready|failed|run$/.test(msg)) note(`keeper ${level}: ${msg}`, data);
      },
    });
    if (!job) throw new Error("keeper job not scheduled");
    const keeperRound = async (label: string) => {
      const from = logs.length;
      await job.run();
      const mined = logs.slice(from).filter((l) => l.msg === "keeper tx mined").map((l) => ({ tx: l.data!.tx as string, gasUsed: l.data!.gasUsed as bigint }));
      note(`round ${label}`, { txs: mined.map((m) => `${m.tx}:${m.gasUsed}`) });
      return mined;
    };

    // ---- 2. launch at the start of an epoch, buy before the launch snapshot
    const current = await read<bigint>(EG, epochGovernorAbi, "currentEpoch");
    const epoch = current + 1n;
    await warpTo((await read<bigint>(EG, epochGovernorAbi, "epochStart", [epoch])) + 5n);
    const creator = getAddress(privateKeyToAccount(keccak256(toHex("fork e2e creator"))).address);
    const label = `forkkeeper${Date.now().toString(36)}`;
    const params = {
      name: "Fork Keeper",
      symbol: "FKEEP",
      metadataURI: "",
      salt: keccak256(toHex(label)),
      baseFeeBps: 300,
      sniperFeeStartBps: 0,
      sniperDecaySeconds: 0,
      startTick: -69_000,
      quoteAsset: env.weth,
      label,
      logoRef: `0x${"00".repeat(32)}`,
      categoryMask: ALL_CATEGORIES_MASK,
      regionMask: ALL_REGIONS_MASK,
      donationAsset: 0,
    };
    const token = await read<Address>(d.factory, varadaFactoryAbi, "predictTokenAddress", [creator, params]);
    const launch = await write(creator, d.factory, varadaFactoryAbi, "deployToken", [params]);
    tokens.push(token);
    note("launched weekly token", { token, epoch, gasUsed: launch.gasUsed });

    const buys = opts.weeklyBuys ?? ["0.5", "0.3", "0.2"];
    const voters = buys.map((_b, i) => getAddress(privateKeyToAccount(keccak256(toHex(`fork e2e voter ${i + 1}`))).address));
    const buy = async (who: Address, eth: bigint, tk: Address = token, hook: Address = d.hook) => {
      const key4 = varadaPoolKey(tk, env.weth, hook);
      const tokenIsC0 = key4.currency0.toLowerCase() === tk.toLowerCase();
      const tx = buildSwapCalldata({
        route: {
          currencyIn: zeroAddress,
          currencyOut: tk,
          steps: [
            { kind: "wrap", currencyIn: zeroAddress, currencyOut: env.weth },
            { kind: "pool", key: key4, poolId: poolIdOf(key4), venue: "v4", zeroForOne: !tokenIsC0, currencyIn: env.weth, currencyOut: tk },
          ],
        },
        mode: "exactIn",
        amountIn: eth,
        amountOut: 1n,
        deadline: Number((await pub.getBlock()).timestamp) + 3600,
        env,
      });
      return as(who, () => wallet.sendTransaction({ account: who, to: tx.to, data: tx.data, value: tx.value, gas: 3_000_000n, chain: base }));
    };
    for (const [i, v] of voters.entries()) {
      const r = await buy(v, parseEther(buys[i]!));
      note("bought", { voter: v, balance: await read<bigint>(token, erc20Abi, "balanceOf", [v]), gasUsed: r.gasUsed });
    }

    // ---- 3. keeper prepares the ballot (and syncs references)
    mined("prepare", await keeperRound("prepare"));
    const prepared = await read<boolean>(EG, epochGovernorAbi, "isPrepared", [token, epoch]);
    if (!prepared) throw new Error("ballot not prepared by the keeper");
    const ballotLogs = await pub.getContractEvents({ address: EG, abi: epochGovernorAbi, eventName: "BallotPrepared", args: { token, epoch }, fromBlock: forkBlock, strict: true } as never);
    const orgIds = (ballotLogs[0] as unknown as { args: { orgIds: Hex[] } }).args.orgIds;
    note("ballot prepared", { options: orgIds.length });

    // ---- 4. ballots
    await warpTo(await read<bigint>(EG, epochGovernorAbi, "votingOpensAt", [epoch]));
    const poll = await readNoirPoll(pub as never, { scheme: SCHEME, governor: EG, token, scope: epoch });
    if (poll.pk.x !== key.pk.x) throw new Error("poll did not pin the TEST key");
    const choices = [1, 1, 0, 1, 0].slice(0, voters.length).map((c) => c % poll.optionCount);
    const expected = new Array<bigint>(poll.optionCount).fill(0n);
    const { buildBallotWithCircuit } = await import("@varada/sdk/noir/prover");
    const { readNoirCircuit } = await import("@varada/sdk/noir/native");
    const ballotCircuit = await readNoirCircuit("ballot");
    for (const [i, v] of voters.entries()) {
      const weight = await read<bigint>(EG, epochGovernorAbi, "weightOf", [token, epoch, v]);
      const params = { pk: poll.pk, pollId: poll.pollId, voter: v, optionCount: poll.optionCount, choice: choices[i]! };
      const t0 = Date.now();
      const bytes = opts.buildBallot
        ? await opts.buildBallot({ scheme: SCHEME, governor: EG, token, scope: epoch, voter: v, choice: choices[i]!, client: pub, testKey })
        : (i === 0 ? await buildBallotWithCircuit(ballotCircuit, params) : encryptBallot(params)).bytes;
      const buildMs = Date.now() - t0;
      const r = await write(v, SCHEME, noirVotingSchemeAbi, "castBallot", [EG, token, epoch, bytes]);
      expected[choices[i]!]! += weight;
      ballots.push({ kind: "weekly", voter: v, choice: choices[i]!, tx: r.hash, gasUsed: r.gasUsed, buildMs });
      note("ballot cast", { voter: v, weight, tx: r.hash, gasUsed: r.gasUsed, buildMs, builtWith: opts.buildBallot ? "buildBallot" : i === 0 ? "ballot circuit" : "ts" });
    }

    // ---- 5. after the epoch: close, prove, submit, finalize, settle, distribute
    await warpTo((await read<bigint>(EG, epochGovernorAbi, "epochStart", [epoch + 1n])) + 1n);
    mined("tally", await keeperRound("tally"));
    const [isFinal, counts] = await read<readonly [boolean, readonly bigint[]]>(SCHEME, noirVotingSchemeAbi, "tallyOf", [EG, token, epoch]);
    if (!isFinal || counts.some((c, i) => c !== expected[i])) throw new Error(`tally ${counts} is not ${expected}`);
    const winner = await read<Hex>(EG, epochGovernorAbi, "winningCause", [token, epoch]);
    const best = expected.reduce((b, c, i) => (c > expected[b]! ? i : b), 0);
    if (winner.toLowerCase() !== causeIdOfOrg(orgIds[best]!).toLowerCase()) throw new Error("wrong winning cause");
    note("tally final and epoch finalized", { counts: [...counts], winner });

    // Donation: settle (once fees are in or the settle grace passed) and distribute.
    const [, org] = await read<readonly [Hex, Address]>(d.causeRegistry, causeRegistryAbi, "orgOf", [winner]);
    const usdc = env.usdc;
    const before = await read<bigint>(usdc, erc20Abi, "balanceOf", [org]);
    // The route references may lag the market (fees held on SlippageTooHigh): the keeper's syncs
    // close the gap over hours, and settle waits for the conversion or the settle grace.
    for (let i = 0; i < 8; i++) {
      const donated = await read<boolean>(d.donationDistributor, donationDistributorAbi, "distributed", [token, epoch]);
      if (donated) break;
      const now = (await pub.getBlock()).timestamp;
      await warpTo(now + 6n * 3_600n);
      mined(`donate ${i}`, await keeperRound(`donate ${i}`));
    }
    const after = await read<bigint>(usdc, erc20Abi, "balanceOf", [org]).catch(() => 0n);
    note("donation", { org, orgCode: Boolean((await pub.getCode({ address: org }))?.length), usdcReceived: after - before });
    out.weekly = { token, epoch, counts: [...counts], winner, org, usdcReceived: after - before };

    if (LIVE) await liveRound(keeperRound, tokens, creator, buy, testKey);

    out.keeperTxs = allMined;
    out.ballots = ballots;
    const proofs = logs.filter((l) => l.msg === "noir tally batch proven").map((l) => l.data);
    out.proofs = proofs;
    note("summary", out);
    if ((after - before) <= 0n) throw new Error("the winning org received nothing");
  }

  async function liveRound(
    keeperRound: (label: string) => Promise<{ tx: string; gasUsed: bigint }[]>,
    tokens: Address[],
    creator: Address,
    buy: (who: Address, eth: bigint, token: Address, hook: Address) => Promise<{ gasUsed: bigint }>,
    testKey: E2EBallotRequest["testKey"],
  ) {
    const live = getDeployment(8453).live!;
    const rg = live.rotationGovernor;
    const label = `forklive${Date.now().toString(36)}`;
    const defaultCause = await read<Hex>(EG, epochGovernorAbi, "defaultCause");
    const params = {
      name: "Fork Live",
      symbol: "FLIVE",
      metadataURI: "",
      salt: keccak256(toHex(label)),
      baseFeeBps: 300,
      sniperFeeStartBps: 0,
      sniperDecaySeconds: 0,
      startTick: -69_000,
      quoteAsset: env.weth,
      label,
      logoRef: `0x${"00".repeat(32)}`,
      categoryMask: ALL_CATEGORIES_MASK,
      regionMask: ALL_REGIONS_MASK,
      donationAsset: 0,
    };
    const token = await read<Address>(d.factory, varadaFactoryAbi, "predictTokenAddress", [creator, params]);
    // RotationPeriod.OneHour, push the donation on every swap.
    await write(creator, d.factory, varadaFactoryAbi, "deployLiveToken", [params, { initialCause: defaultCause, rotationPeriod: 0, donationThreshold: 0n }]);
    tokens.push(token);
    // Counted rotation ballots need 10M whole tokens (minCountedWeight of the rotation governor).
    const voters = [1, 2].map((i) => getAddress(privateKeyToAccount(keccak256(toHex(`fork e2e live voter ${i}`))).address));
    for (const [i, v] of voters.entries()) {
      await test.setBalance({ address: v, value: parseEther("100000") });
      const r = await buy(v, parseEther(i === 0 ? "30000" : "15000"), token, live.liveHook);
      note("bought live", { voter: v, wholeTokens: (await read<bigint>(token, erc20Abi, "balanceOf", [v])) / 10n ** 18n, gasUsed: r.gasUsed });
    }
    // The next rotation's round snapshots at the start of the current one, and a voter's weight is
    // its lowest checkpoint over the hold window `[snapshot - max(rotation, MIN_HOLD_LOOKBACK),
    // snapshot]`: start a fresh rotation a full lookback after the buys (a poll of the token's
    // first day carries no weight), then the keeper prepares the round for the one after it.
    const lookback = await read<bigint>(rg, rotationGovernorAbi, "MIN_HOLD_LOOKBACK");
    const now = (await pub.getBlock()).timestamp;
    await warpTo(now + lookback + 3_700n);
    mined("live prepare", await keeperRound("live prepare"));
    const current = await read<bigint>(rg, rotationGovernorAbi, "currentRotation", [token]);
    const target = current + 1n;
    const scope = rotationPollScope(target);
    const [status, , voteEnd, , , , options] = await read<readonly [number, number, number, number, Hex, bigint, readonly Hex[]]>(rg, rotationGovernorAbi, "roundOf", [token, target]);
    if (status !== 1) throw new Error(`round ${target} not opened by the keeper (status ${status})`);
    const poll = await readNoirPoll(pub as never, { scheme: SCHEME, governor: rg, token, scope });
    const choices = [1 % options.length, 0];
    for (const [i, v] of voters.entries()) {
      const t0 = Date.now();
      const bytes = opts.buildBallot
        ? await opts.buildBallot({ scheme: SCHEME, governor: rg, token, scope, voter: v, choice: choices[i]!, client: pub, testKey })
        : encryptBallot({ pk: poll.pk, pollId: poll.pollId, voter: v, optionCount: poll.optionCount, choice: choices[i]! }).bytes;
      const buildMs = Date.now() - t0;
      const r = await write(v, SCHEME, noirVotingSchemeAbi, "castBallot", [rg, token, scope, bytes]);
      ballots.push({ kind: "rotation", voter: v, choice: choices[i]!, tx: r.hash, gasUsed: r.gasUsed, buildMs });
      note("live ballot cast", { voter: v, choice: choices[i], tx: r.hash, gasUsed: r.gasUsed, buildMs });
    }
    await warpTo(BigInt(voteEnd) + 1n);
    mined("live outcome", await keeperRound("live outcome"));
    const [isFinal, winner] = await read<readonly [boolean, number]>(SCHEME, noirVotingSchemeAbi, "outcomeOf", [rg, token, scope]);
    const [after] = await read<readonly [number]>(rg, rotationGovernorAbi, "roundOf", [token, target]);
    note("rotation outcome", { target, isFinal, winner, roundStatus: after });
    out.live = { token, target, isFinal, winner, roundStatus: after, expectedWinner: choices[0] };
    if (!isFinal || winner !== choices[0]) throw new Error("rotation outcome is not the whale's choice");
  }

  await main();
  return out;
}
