import type { TokenStatus } from "@varada/ui/components/varada/token-card";

/**
 * A weekly token's current-epoch ballot. The governor refuses ballots until `openEpoch` /
 * `prepareBallot` ran for the epoch (no lazy opening), and anyone may send either while the epoch
 * is current and its ballot is not prepared yet (`EpochGovernor._checkPreparable`):
 * - `openable`: not prepared, so anyone can open it now (the keeper only opens active tokens);
 * - `open`: prepared and its poll opened; ballots are accepted from `votingOpensAt`;
 * - `voting`: open, and ballots are accepted now;
 * - `no_ballot`: prepared with too few options, so the poll never opens this epoch.
 * The indexer's `/api/discover` reports the same states (`ballot.state`).
 */
export type BallotState = "openable" | "open" | "voting" | "no_ballot";

export const BALLOT_STATES: readonly BallotState[] = ["openable", "open", "voting", "no_ballot"];

export interface BallotInputs {
  prepared?: boolean;
  /** The poll opened (`poll.opened`, or the epoch row's `opened`). */
  opened?: boolean;
  /** Unix seconds; ballots are refused before it. */
  votingOpensAt?: number | null;
  /** Unix seconds, exclusive: after it the epoch can no longer be opened. */
  end?: number | null;
}

/** State of the current epoch's ballot at `nowSeconds`; null once the epoch has ended. */
export function ballotStateOf(e: BallotInputs, nowSeconds: number): BallotState | null {
  if (e.end != null && nowSeconds >= e.end) return null;
  if (e.opened) return e.votingOpensAt != null && nowSeconds < e.votingOpensAt ? "open" : "voting";
  if (e.prepared) return "no_ballot";
  return "openable";
}

/** The badge for a ballot state on a coin card, row or token page; null when nothing is worth showing. */
export function ballotBadge(state: BallotState | null | undefined): TokenStatus | null {
  switch (state) {
    case "openable":
      return { label: "Ballot ready to open", tone: "rwa", title: "Nobody has opened this epoch's ballot yet. Any holder can open it from the coin's Vote tab, then voting starts." };
    case "open":
      return { label: "Ballot open", tone: "cause", title: "This epoch's ballot is open; voting starts later in the epoch." };
    case "voting":
      return { label: "Voting now", tone: "cause", dot: true, title: "Holders are voting privately on this epoch's charity now." };
    default:
      return null;
  }
}
