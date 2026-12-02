import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Address } from "viem";
import { getDeployment } from "@varada/sdk";
import { encodeNoirBallot, noirKeygen, noirPollId } from "@varada/sdk/noir";
import type { NoirBallotJob, NoirBallotResult } from "@/lib/noir/ballot-builder";

const BASE = getDeployment(8453);
const SCHEME = BASE.votingScheme;
const GOVERNOR = "0x00000000000000000000000000000000000000c2" as Address;
const TOKEN = "0x00000000000000000000000000000000000000c3" as Address;
const VOTER = "0x00000000000000000000000000000000000000a1" as Address;
const OTHER = "0x00000000000000000000000000000000000000a2" as Address;

const account = vi.hoisted(() => ({ address: undefined as Address | undefined }));
const send = vi.hoisted(() => vi.fn(async (_args: unknown) => "0x01"));
const readPoll = vi.hoisted(() => vi.fn());
const build = vi.hoisted(() => vi.fn());

vi.mock("wagmi", () => ({ useAccount: () => ({ address: account.address }) }));
vi.mock("@/components/providers", () => {
  const config = { chainId: 8453, votingScheme: "noir", votingSchemeAddress: "0x3371fD6226D48FdD7DC7fa51849386e9933861fF", devPlainBallots: false, noirBallotProof: false, privateRpc: { network: "nym", rpcUrls: [] } };
  const deps = { chain: () => ({}) };
  const rpc = {};
  return { useAppConfig: () => config, useDeps: () => deps, usePrivateRpc: () => rpc };
});
vi.mock("@/components/use-tx", () => ({
  useTx: () => ({ send, reset: () => {} }),
  errorText: (e: unknown) => (e instanceof Error ? e.message : String(e)),
}));
vi.mock("@/lib/account-reads", () => ({ createAccountClient: () => ({}) }));
vi.mock("@/lib/noir/ballot-client", () => ({ workerBallotBuilder: (job: NoirBallotJob) => build(job) }));
vi.mock("@varada/sdk/noir", async (orig) => ({ ...(await orig<typeof import("@varada/sdk/noir")>()), readNoirPoll: (...a: unknown[]) => readPoll(...a) }));

import { useCastBallot } from "@/components/use-cast-ballot";

const pin = BASE.noir!.keys[1]!;
const scope = 7n;
const pollId = noirPollId({ chainId: 8453, scheme: SCHEME, governor: GOVERNOR, token: TOKEN, scope });
const ct = { ex: pin.x, ey: pin.y, c: 99n };
const built = (): NoirBallotResult => ({ ...ct, bytes: encodeNoirBallot(ct), timings: { executeMs: 1 } });
const args = { governor: GOVERNOR, token: TOKEN, scope, choice: 1 };

beforeEach(() => {
  account.address = VOTER;
  send.mockClear();
  build.mockReset();
  build.mockImplementation(async () => built());
  readPoll.mockReset();
  readPoll.mockImplementation(async () => ({ pollId, keyId: 1, pk: { ...pin }, optionCount: 4, isOpen: true }));
});

describe("useCastBallot (Noir, Base)", () => {
  it("encrypts to the build's pinned key and sends castBallot from the voter's account", async () => {
    const { result } = renderHook(() => useCastBallot());
    await act(() => result.current.cast(args));
    expect(result.current.error).toBeUndefined();
    expect(result.current.phase).toBe("sent");
    expect(build).toHaveBeenCalledWith(expect.objectContaining({ pk: pin, pollId, voter: VOTER, choice: 1 }));
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0]).toMatchObject({ address: SCHEME, functionName: "castBallot", account: VOTER, chainId: 8453 });
  });

  it("fails loudly when the wallet switches accounts while the ballot is built", async () => {
    let release!: () => void;
    build.mockImplementation(() => new Promise<NoirBallotResult>((resolve) => (release = () => resolve(built()))));
    const { result, rerender } = renderHook(() => useCastBallot());
    let done!: Promise<void>;
    act(() => {
      done = result.current.cast(args);
    });
    await waitFor(() => expect(build).toHaveBeenCalled());
    account.address = OTHER;
    rerender();
    await act(async () => {
      release();
      await done;
    });
    expect(send).not.toHaveBeenCalled();
    expect(result.current.phase).toBe("error");
    expect(result.current.failedStep).toBe(1);
    expect(result.current.error).toMatch(/switched accounts/);
    expect(result.current.error).toContain(VOTER);
  });

  it("refuses a poll whose scheme (from reads) is not the build's, and a key the RPC swapped", async () => {
    const { result } = renderHook(() => useCastBallot());
    await act(() => result.current.cast({ ...args, scheme: "0x00000000000000000000000000000000000000c9" }));
    expect(result.current.error).toMatch(/voting scheme is not the one this site trusts/);
    expect(readPoll).not.toHaveBeenCalled();

    readPoll.mockImplementation(async () => ({ pollId, keyId: 1, pk: noirKeygen().pk, optionCount: 4, isOpen: true }));
    await act(() => result.current.cast(args));
    expect(result.current.error).toMatch(/not the one this site trusts/);

    readPoll.mockImplementation(async () => ({ pollId, keyId: 2, pk: noirKeygen().pk, optionCount: 4, isOpen: true }));
    await act(() => result.current.cast(args));
    expect(result.current.error).toMatch(/key 2, which this version of the site does not know yet\. Reload or update the site/);
    expect(build).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});
