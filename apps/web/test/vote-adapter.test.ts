import { describe, expect, it, vi } from "vitest";
import { decodeAbiParameters, keccak256, toHex } from "viem";
import { decodeFheBallot, encodePlainBallot, getDeployment } from "@varada/sdk";
import type { Encryptor } from "@/lib/ballot";
import { encodeNoirBallot, NoirKeyMismatch, noirKeygen, noirPollId } from "@varada/sdk/noir";
import { noirVotingSchemeAbi, zamaVotingSchemeAbi } from "@varada/sdk/abis";
import type { NoirBallotJob, NoirBallotResult } from "@/lib/noir/ballot-builder";
import { noirTrustOf, noirVoteAdapter, parseChoice, plainVoteAdapter, schemeContractFor, selectVoteAdapter, toCauseId, zamaVoteAdapter, type BallotRequest, type NoirPollView, type NoirTrust } from "@/lib/vote-adapter";

const req: BallotRequest = {
  scheme: "0x00000000000000000000000000000000000000c1",
  governor: "0x00000000000000000000000000000000000000c2",
  token: "0x00000000000000000000000000000000000000c3",
  scope: 7n,
  choice: 2,
  voter: "0x00000000000000000000000000000000000000a1",
};
const handle = `0x${"11".repeat(32)}` as const;
const inputProof = "0xdeadbeef" as const;

describe("vote adapters", () => {
  it("hashes plain identifiers and passes bytes32 through", () => {
    expect(toCauseId("53-0196605")).toBe(keccak256(toHex("53-0196605")));
    const id = `0x${"ab".repeat(32)}` as const;
    expect(toCauseId(id)).toBe(id);
    expect(toCauseId("  ")).toBeNull();
  });

  it("zama adapter encrypts for (scheme, voter) and builds castBallot on the scheme", async () => {
    const encryptChoice = vi.fn(async () => ({ handle, inputProof }));
    const adapter = zamaVoteAdapter(async () => ({ encryptChoice }) as Encryptor);
    const call = await adapter.buildCall(req);
    expect(encryptChoice).toHaveBeenCalledWith({ contractAddress: req.scheme, userAddress: req.voter, choice: 2 });
    expect(call.functionName).toBe("castBallot");
    expect(call.args.slice(0, 3)).toEqual([req.governor, req.token, 7n]);
    expect(decodeFheBallot(call.args[3])).toEqual({ handle, inputProof });
    expect(adapter.private).toBe(true);
    expect(adapter.placeholder).toBe(false);
  });

  it("rejects out-of-range choices before encrypting", async () => {
    const encryptChoice = vi.fn();
    const adapter = zamaVoteAdapter(async () => ({ encryptChoice }) as unknown as Encryptor);
    await expect(adapter.buildCall({ ...req, choice: 32 })).rejects.toThrow();
    await expect(adapter.buildCall({ ...req, choice: -1 })).rejects.toThrow();
    expect(encryptChoice).not.toHaveBeenCalled();
  });

  it("plaintext adapter is only selected for development builds", async () => {
    const get = async () => ({ encryptChoice: vi.fn() }) as unknown as Encryptor;
    expect(selectVoteAdapter({ devPlainBallots: false }, get).id).toBe("zama-fhe");
    expect(selectVoteAdapter({ devPlainBallots: true }, get)).toBe(plainVoteAdapter);
    const call = await plainVoteAdapter.buildCall(req);
    expect(call.args[3]).toBe(encodePlainBallot(2));
    expect(decodeAbiParameters([{ type: "uint8" }], call.args[3])[0]).toBe(2);
    expect(plainVoteAdapter.private).toBe(false);
  });

  describe("noir adapter (Base)", () => {
    const { pk } = noirKeygen();
    const pollId = noirPollId({ chainId: 8453, scheme: req.scheme, governor: req.governor, token: req.token, scope: req.scope });
    const ct = { ex: pk.x, ey: pk.y, c: 99n }; // any curve point and field element: what castBallot checks
    const view = (over: Partial<NoirPollView> = {}): NoirPollView => ({ pollId, keyId: 3, pk: { ...pk }, optionCount: 4, isOpen: true, ...over });
    /** What the build pins: the scheme and key 3 (the poll's). */
    const trust = (): NoirTrust => ({ scheme: req.scheme, keys: { 3: pk } });
    const built = (): NoirBallotResult => ({ ...ct, bytes: encodeNoirBallot(ct), timings: { executeMs: 3, proveMs: 250, verifyMs: 40 }, proof: { ok: true, proofBytes: 7616 } });

    it("reads the poll, builds the ballot for its pinned key and sends castBallot with the 96 bytes", async () => {
      const readPoll = vi.fn(async () => view());
      const build = vi.fn(async (_job: NoirBallotJob) => built());
      const onBuilt = vi.fn();
      const adapter = noirVoteAdapter({ chainId: 8453, trust, readPoll, build, prove: true, onBuilt });
      const call = await adapter.buildCall(req);
      expect(readPoll).toHaveBeenCalledWith({ scheme: req.scheme, governor: req.governor, token: req.token, scope: 7n });
      expect(build).toHaveBeenCalledWith({ pk, pollId, voter: req.voter, optionCount: 4, choice: 2, prove: true });
      expect(call).toEqual({ functionName: "castBallot", args: [req.governor, req.token, 7n, encodeNoirBallot(ct)] });
      expect((call.args[3].length - 2) / 2).toBe(96);
      expect(onBuilt).toHaveBeenCalledWith({ timings: { executeMs: 3, proveMs: 250, verifyMs: 40 }, proof: { ok: true, proofBytes: 7616 } });
      expect(adapter).toMatchObject({ id: "noir", private: true, placeholder: false });
    });

    it("refuses a closed poll, an option past the poll's count and an unexpected poll id before building", async () => {
      const build = vi.fn(async () => built());
      await expect(noirVoteAdapter({ chainId: 8453, trust, readPoll: async () => view({ isOpen: false }), build, prove: false }).buildCall(req)).rejects.toThrow(/not taking ballots/);
      await expect(noirVoteAdapter({ chainId: 8453, trust, readPoll: async () => view({ optionCount: 2 }), build, prove: false }).buildCall(req)).rejects.toThrow(/between 0 and 1/);
      await expect(noirVoteAdapter({ chainId: 8453, trust, readPoll: async () => view({ pollId: pollId + 1n }), build, prove: false }).buildCall(req)).rejects.toThrow(/poll id/);
      // The poll id binds the chain: the same poll read for chain 1 does not match Base's.
      await expect(noirVoteAdapter({ chainId: 1, trust, readPoll: async () => view(), build, prove: false }).buildCall(req)).rejects.toThrow(/poll id/);
      expect(build).not.toHaveBeenCalled();
    });

    it("refuses a scheme other than the build's before reading anything", async () => {
      const readPoll = vi.fn(async () => view());
      const build = vi.fn(async () => built());
      const other = { ...req, scheme: "0x00000000000000000000000000000000000000c9" as const };
      await expect(noirVoteAdapter({ chainId: 8453, trust, readPoll, build, prove: false }).buildCall(other)).rejects.toThrow(/voting scheme is not the one this site trusts/);
      expect(readPoll).not.toHaveBeenCalled();
      // Same address, other case: accepted, and the poll is read on the build's scheme.
      const upper = { ...req, scheme: req.scheme.toUpperCase().replace("0X", "0x") as `0x${string}` };
      await noirVoteAdapter({ chainId: 8453, trust, readPoll, build, prove: false }).buildCall(upper);
      expect(readPoll).toHaveBeenCalledWith(expect.objectContaining({ scheme: req.scheme }));
    });

    it("refuses a poll key the build does not pin, or one the RPC swapped, before building", async () => {
      const build = vi.fn(async () => built());
      const rpcKey = noirKeygen().pk;
      // A key id registered after this build: tell the voter to update the site.
      await expect(noirVoteAdapter({ chainId: 8453, trust, readPoll: async () => view({ keyId: 4, pk: rpcKey }), build, prove: false }).buildCall(req)).rejects.toThrow(/key 4, which this version of the site does not know yet/);
      // The pinned id with another point: a misbehaving RPC.
      await expect(noirVoteAdapter({ chainId: 8453, trust, readPoll: async () => view({ pk: rpcKey }), build, prove: false }).buildCall(req)).rejects.toThrow(NoirKeyMismatch);
      await expect(noirVoteAdapter({ chainId: 8453, trust, readPoll: async () => view({ pk: { x: pk.x, y: rpcKey.y } }), build, prove: false }).buildCall(req)).rejects.toThrow(/not the one this site trusts/);
      expect(build).not.toHaveBeenCalled();
      // The build's trust is read at ballot time: a deployment without Noir fails then, not at render.
      const noTrust = () => noirTrustOf({ votingScheme: req.scheme, noir: undefined });
      await expect(noirVoteAdapter({ chainId: 8453, trust: noTrust, readPoll: async () => view(), build, prove: false }).buildCall(req)).rejects.toThrow(/no Noir voting scheme/);
    });

    it("trusts the bundled Base record: its scheme and its pinned key 1", () => {
      const d = getDeployment(8453);
      const t = noirTrustOf(d);
      expect(t.scheme).toBe("0x3371fD6226D48FdD7DC7fa51849386e9933861fF");
      expect(t.keys[1]).toEqual({
        x: 0x2256777c4da8e9bc8cc7801092436456dc7cba8f6b4f91204b34d6b2cc8d85ffn,
        y: 0x13a5df3a44f8e1264605a7d3528d540e69e459c4b836477b309b484cc6234815n,
      });
      expect(() => noirTrustOf(getDeployment(1))).toThrow(/no Noir voting scheme/);
    });

    it("never sends bytes castBallot would reject", async () => {
      const bad = { ...built(), bytes: encodeNoirBallot({ ex: 1n, ey: 2n, c: 3n }) }; // (1, 2) is not on Grumpkin
      await expect(noirVoteAdapter({ chainId: 8453, trust, readPoll: async () => view(), build: async () => bad, prove: false }).buildCall(req)).rejects.toThrow();
    });

    it("is selected by the config's scheme; Zama stays the default and the dev mock still wins", () => {
      const get = async () => ({ encryptChoice: vi.fn() }) as unknown as Encryptor;
      const noir = () => noirVoteAdapter({ chainId: 8453, trust, readPoll: async () => view(), build: async () => built(), prove: false });
      expect(selectVoteAdapter({ devPlainBallots: false, votingScheme: "noir" }, get, noir).id).toBe("noir");
      expect(selectVoteAdapter({ devPlainBallots: false, votingScheme: "zama" }, get, noir).id).toBe("zama-fhe");
      expect(selectVoteAdapter({ devPlainBallots: false }, get, noir).id).toBe("zama-fhe");
      expect(selectVoteAdapter({ devPlainBallots: true, votingScheme: "noir" }, get, noir)).toBe(plainVoteAdapter);
      expect(() => selectVoteAdapter({ devPlainBallots: false, votingScheme: "noir" }, get)).toThrow();
      expect(schemeContractFor("noir").abi).toBe(noirVotingSchemeAbi);
      expect(schemeContractFor("zama").abi).toBe(zamaVotingSchemeAbi);
    });
  });

  it("parses a typed option index", () => {
    expect(parseChoice("1", 3)).toBe(1);
    expect(typeof parseChoice("3", 3)).toBe("string");
    expect(typeof parseChoice("", 3)).toBe("string");
    expect(typeof parseChoice("1.5", 3)).toBe("string");
  });
});
