/**
 * The rematch of one Room (spec #175): its votes, the fixed 30 s window and
 * the retry back-off behind one interface. Public Player ids are kept in Room
 * memory only, never in the store; a vote keys on the Player, not the
 * connection, so a reconnect keeps it.
 */
import type { RejectionCode } from "@universum/protocol";
import type { PlayerId } from "@universum/rules";
import type { Scheduler } from "#room/scheduler.ts";

/**
 * The part of a Seat the rematch rules read: its Player, and whether a Bot
 * holds it. A Bot has no vote and nobody waiting for it.
 */
export type RematchSeat = { playerId: PlayerId; bot?: boolean };

/** The two Podium vote intents (ticket #223). */
export type RematchVote = "Rematch" | "WithdrawRematch";

/**
 * What made the Room re-check the agreement: a vote changed (ticket #225), a
 * Guest left the Podium, so a non-voter who is gone no longer blocks, or the
 * fixed window ran out (ticket #226).
 */
export type RematchTrigger = RematchVote | "PodiumLeft" | "RematchExpired";

/** How long the first vote waits for the rest of the table (spec #175, decision 2). */
export const REMATCH_WINDOW_MS = 30_000;

/** A Lobby write that failed when the window ran out is tried again after this, doubling each time… */
export const REMATCH_RETRY_MS = 5_000;
/** …up to this, until the write lands or retention deletes the Room. */
export const REMATCH_RETRY_MAX_MS = 60_000;

/**
 * The one wake-up a first rematch vote armed (spec #175, decision 2). The
 * object itself is the handle a late fire is compared against: a wake-up for a
 * window that was cancelled or replaced returns nothing.
 */
type RematchWindow = { cancel: () => void };

/** When the window a first vote at `firstVoteAt` opened runs out. */
function windowExpiresAt(firstVoteAt: number): number {
  return firstVoteAt + REMATCH_WINDOW_MS;
}

/** Whether the window a first vote at `firstVoteAt` opened has run out at `now`. */
function windowExpired(now: number, firstVoteAt: number): boolean {
  return now >= windowExpiresAt(firstVoteAt);
}

/**
 * How long after a failed return the Room waits for its next try. `retries`
 * counts the failed returns, so the first retry is `REMATCH_RETRY_MS` later.
 */
function rematchRetryDelay(retries: number): number {
  return Math.min(REMATCH_RETRY_MS * 2 ** (retries - 1), REMATCH_RETRY_MAX_MS);
}

/**
 * Whether the Room keeps this Seat when it returns: its Guest agreed, or a
 * Bot holds it (a Bot neither votes nor waits).
 */
const keptByRematch = (seat: RematchSeat, votes: ReadonlySet<PlayerId>): boolean =>
  seat.bot === true || votes.has(seat.playerId);

/** Adds a vote; one already cast is harmless. */
function castVote(votes: ReadonlySet<PlayerId>, playerId: PlayerId): Set<PlayerId> {
  return new Set(votes).add(playerId);
}

/** Takes a vote back; one that was never cast is harmless. */
function withdrawVote(votes: ReadonlySet<PlayerId>, playerId: PlayerId): Set<PlayerId> {
  const next = new Set(votes);
  next.delete(playerId);
  return next;
}

/** The agreed Player ids in Seat order, ignoring a vote whose Player has no Seat any more. */
function votersOf(
  votes: ReadonlySet<PlayerId>,
  seats: readonly { playerId: PlayerId }[],
): PlayerId[] {
  return seats.filter((seat) => votes.has(seat.playerId)).map((seat) => seat.playerId);
}

/**
 * Whether the Room returns to Lobby state (spec #175): at least one vote is
 * cast, and every Guest Seat with a live connection has voted. A dropped
 * Guest's Seat does not block the others and is released; a Bot Seat neither
 * votes nor blocks.
 */
function shouldReturn<S extends RematchSeat>(
  seats: readonly S[],
  votes: ReadonlySet<PlayerId>,
  isConnected: (seat: S) => boolean,
): boolean {
  if (votes.size === 0) return false;
  return seats.every((seat) => keptByRematch(seat, votes) || !isConnected(seat));
}

/**
 * The Seats the Room keeps when it returns to Lobby state: the Guest Seats
 * whose Player voted and every Bot Seat, in join order, unchanged. The others
 * are released back to the Lobby.
 */
function seatsAfterRematch<S extends RematchSeat>(
  seats: readonly S[],
  votes: ReadonlySet<PlayerId>,
): S[] {
  return seats.filter((seat) => keptByRematch(seat, votes));
}

/** The Room-specific adapters `createRematch` reads and calls. */
export type RematchOptions<S extends RematchSeat> = {
  /** Where the fixed window and its retries are armed. */
  scheduler: Pick<Scheduler, "at">;
  /** The Room's clock (epoch ms). */
  now: () => number;
  /** The Room's current Seats, read live. */
  seats: () => readonly S[];
  /** Whether that Seat's Player has a live connection right now. */
  isConnected: (seat: S) => boolean;
  /** Whether a game has ended and the Podium still offers the rematch. */
  isOffered: () => boolean;
  /** Whether the Room is closing (retention or shutdown), so no wake-up may return it. */
  isClosed: () => boolean;
  /**
   * Saves and broadcasts the Room as a Lobby with the kept `seats`; returns
   * whether the write landed. A failed write leaves the Room ended, with its
   * votes and window intact.
   */
  returnToLobby: (seats: S[], cause: RematchTrigger) => boolean;
  /** Tells everyone the Podium's votes after a change that did not return the Room. */
  onVotesChanged: () => void;
};

/** The rematch state of one Room behind one interface. */
export type Rematch = {
  /** Casts a vote; repeated votes are harmless. Refused when no game has ended or the Seat is a Bot's. */
  vote(seat: RematchSeat): RejectionCode | void;
  /** Takes a vote back; repeating it is harmless. Same refusals as `vote`. */
  withdraw(seat: RematchSeat): RejectionCode | void;
  /** The votes cast right now, read-only. */
  votes(): ReadonlySet<PlayerId>;
  /** The agreed Player ids in Seat order, ignoring a vote whose Player has no Seat. */
  voters(): PlayerId[];
  /** A Guest left the Podium: a non-voter who is gone no longer blocks the others. */
  podiumLeft(): void;
  /** A new game starts: drops the old Podium's votes and window. */
  reset(): void;
  /** The Room is going away: drops the pending wake-up. */
  dispose(): void;
};

/**
 * The rematch votes, fixed window and retry back-off of one Room (spec #175,
 * decision 2 and 6). The first vote of an ended Room opens one fixed window
 * and later votes never restart it; an empty vote set cancels it; the window
 * returns the Room to Lobby with the voters' Seats, retrying a failed Lobby
 * write with back-off until it lands, the votes go, or the Room closes. A
 * wake-up that fires early re-arms for the rest of the window, and one for a
 * cancelled or replaced window is ignored.
 */
export function createRematch<S extends RematchSeat>(options: RematchOptions<S>): Rematch {
  const { scheduler, now, seats, isConnected, isOffered, isClosed, returnToLobby, onVotesChanged } =
    options;
  let votes: ReadonlySet<PlayerId> = new Set();
  let pendingWindow: RematchWindow | null = null;

  /** Drops the pending window: the votes are gone, the Room returned to Lobby, or it is going away. */
  function cancelWindow(): void {
    pendingWindow?.cancel();
    pendingWindow = null;
  }

  /**
   * Arms the one wake-up for the window a first vote at `firstVoteAt` opened,
   * replacing any pending one. `retries` is the failed returns so far: after a
   * failed write the next try waits a back-off, not the whole window again.
   */
  function armWindow(firstVoteAt: number, retries = 0): void {
    cancelWindow();
    const next: RematchWindow = { cancel: () => {} };
    pendingWindow = next;
    const at = retries === 0 ? windowExpiresAt(firstVoteAt) : now() + rematchRetryDelay(retries);
    next.cancel = scheduler.at(at, () => expireWindow(next, firstVoteAt, retries));
  }

  /**
   * Keeps the fixed window in step with the votes: the first vote of an ended
   * Room arms one wake-up, later votes never restart it, and an empty vote
   * set cancels it.
   */
  function syncWindow(): void {
    if (votes.size === 0) {
      cancelWindow();
      return;
    }
    if (pendingWindow !== null || !isOffered()) return;
    armWindow(now());
  }

  /**
   * The window ran out: the Room returns to Lobby with the Seats that agreed,
   * releasing the Guests who ignored the Podium (spec #175, story 6). A
   * wake-up for a window that was cancelled or replaced does nothing, and the
   * live state decides, because the Room may have returned, restarted or been
   * disposed in between. A failed Lobby write arms the next try, so a passing
   * store error does not leave the ignoring Guests in the Room.
   */
  function expireWindow(armed: RematchWindow, firstVoteAt: number, retries: number): void {
    if (pendingWindow !== armed) return;
    pendingWindow = null;
    // Retention or shutdown closes the Room asynchronously: a wake-up in that
    // gap must not save it back as a Lobby.
    if (isClosed()) return;
    if (!isOffered() || votes.size === 0) return;
    // A wake-up that fired before the window ended waits for the rest of it.
    if (!windowExpired(now(), firstVoteAt)) {
      armWindow(firstVoteAt);
      return;
    }
    if (!returnRoom("RematchExpired")) armWindow(firstVoteAt, retries + 1);
  }

  /** Returns the Room to Lobby with the kept Seats; a successful return drops the votes and window. */
  function returnRoom(cause: RematchTrigger): boolean {
    if (!returnToLobby(seatsAfterRematch(seats(), votes), cause)) return false;
    // Clear the votes only after `returnToLobby` set `game = null`: `withVotes`
    // relies on `rematchOffered()` being false for the Lobby broadcast.
    votes = new Set();
    cancelWindow();
    return true;
  }

  /**
   * Returns the Room to Lobby state when the connected Guests have all agreed
   * (at least one voting); tells whether it returned. A vote change can
   * complete the agreement, and so can a Guest leaving the Podium: a non-voter
   * who is gone no longer blocks the others. A failed write leaves it ended.
   */
  function returnIfAgreed(cause: RematchTrigger): boolean {
    if (!shouldReturn(seats(), votes, isConnected)) return false;
    return returnRoom(cause);
  }

  /** A vote changed: the Room returns to Lobby if the table agreed, else the votes go out. */
  function afterVoteChange(cause: RematchVote): void {
    syncWindow();
    if (!returnIfAgreed(cause)) onVotesChanged();
  }

  /** Why this Seat cannot vote for a rematch, if it cannot: no game has ended, or it is a Bot's. */
  function voteRefusal(seat: RematchSeat): RejectionCode | null {
    if (!isOffered()) return "REMATCH_NOT_OFFERED";
    // A Bot has no vote; a Guest's Seat keeps its vote while they are away.
    if (seat.bot === true) return "NOT_OFFERED";
    return null;
  }

  function vote(seat: RematchSeat): RejectionCode | void {
    const refusal = voteRefusal(seat);
    if (refusal) return refusal;
    votes = castVote(votes, seat.playerId);
    afterVoteChange("Rematch");
    return undefined;
  }

  function withdraw(seat: RematchSeat): RejectionCode | void {
    const refusal = voteRefusal(seat);
    if (refusal) return refusal;
    votes = withdrawVote(votes, seat.playerId);
    afterVoteChange("WithdrawRematch");
    return undefined;
  }

  /** A Guest left the Podium: a non-voter who is gone no longer blocks the others. */
  function podiumLeft(): void {
    if (isClosed() || !isOffered()) return;
    returnIfAgreed("PodiumLeft");
  }

  return {
    vote,
    withdraw,
    votes: () => votes,
    voters: () => votersOf(votes, seats()),
    podiumLeft,
    reset: () => {
      votes = new Set();
      cancelWindow();
    },
    dispose: cancelWindow,
  };
}
