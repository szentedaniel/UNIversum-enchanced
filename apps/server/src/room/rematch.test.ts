import { describe, expect, it } from "vitest";
import { ManualScheduler } from "../../test/helpers.ts";
import {
  createRematch,
  REMATCH_RETRY_MAX_MS,
  REMATCH_RETRY_MS,
  REMATCH_WINDOW_MS,
  type RematchSeat,
  type RematchTrigger,
} from "#room/rematch.ts";

const seats: RematchSeat[] = [{ playerId: "p1" }, { playerId: "p2" }, { playerId: "p3" }];

type HarnessOptions = {
  seats?: readonly RematchSeat[];
  connected?: readonly string[];
  offered?: boolean;
  closed?: boolean;
  saved?: boolean;
};

type Attempt = { seats: RematchSeat[]; cause: RematchTrigger; at: number; ok: boolean };

/** A rematch over a fake clock and scheduler, with the Room's adapters stubbed. */
function startRematch(options: HarnessOptions = {}) {
  const scheduler = new ManualScheduler(0);
  let current: RematchSeat[] = [...(options.seats ?? seats)];
  const connected = new Set(options.connected ?? current.map((seat) => seat.playerId));
  let offered = options.offered ?? true;
  let closed = options.closed ?? false;
  let saveSucceeds = options.saved ?? true;
  const attempts: Attempt[] = [];
  const changes: number[] = [];

  const rematch = createRematch({
    scheduler,
    now: () => scheduler.now(),
    seats: () => current,
    isConnected: (seat) => connected.has(seat.playerId),
    isOffered: () => offered,
    isClosed: () => closed,
    returnToLobby: (kept, cause) => {
      const ok = saveSucceeds;
      attempts.push({ seats: kept, cause, at: scheduler.now(), ok });
      return ok;
    },
    onVotesChanged: () => void changes.push(scheduler.now()),
  });

  return {
    rematch,
    scheduler,
    attempts,
    changes,
    setSeats: (next: readonly RematchSeat[]) => {
      current = [...next];
    },
    connect: (playerId: string) => connected.add(playerId),
    disconnect: (playerId: string) => connected.delete(playerId),
    setOffered: (value: boolean) => {
      offered = value;
    },
    setClosed: (value: boolean) => {
      closed = value;
    },
    setSaveSucceeds: (value: boolean) => {
      saveSucceeds = value;
    },
  };
}

describe("the rematch votes", () => {
  it("keeps a cast vote without changing the set it came from", () => {
    const { rematch } = startRematch();
    const before = rematch.votes();

    expect(rematch.vote({ playerId: "p1" })).toBeUndefined();
    expect(rematch.votes()).toEqual(new Set(["p1"]));
    expect(before).toEqual(new Set());
    // Casting again is harmless.
    expect(rematch.vote({ playerId: "p1" })).toBeUndefined();
    expect(rematch.votes()).toEqual(new Set(["p1"]));
  });

  it("takes a vote back, and withdrawing one that was never cast changes nothing", () => {
    const { rematch } = startRematch();
    rematch.vote({ playerId: "p1" });
    rematch.vote({ playerId: "p2" });
    const before = rematch.votes();

    expect(rematch.withdraw({ playerId: "p2" })).toBeUndefined();
    expect(rematch.votes()).toEqual(new Set(["p1"]));
    expect(before).toEqual(new Set(["p1", "p2"]));
    expect(rematch.withdraw({ playerId: "p3" })).toBeUndefined();
    expect(rematch.votes()).toEqual(new Set(["p1"]));
  });

  it("lists the agreed Player ids in Seat order, not vote order", () => {
    const { rematch } = startRematch();
    rematch.vote({ playerId: "p3" });
    rematch.vote({ playerId: "p1" });

    expect(rematch.voters()).toEqual(["p1", "p3"]);
  });

  it("ignores a vote whose Player no longer has a Seat", () => {
    const { rematch, setSeats } = startRematch();
    rematch.vote({ playerId: "p1" });
    rematch.vote({ playerId: "p2" });
    rematch.vote({ playerId: "gone" });

    setSeats([{ playerId: "p1" }, { playerId: "p3" }]);

    expect(rematch.voters()).toEqual(["p1"]);
  });

  it("lists nothing when nobody has voted", () => {
    const { rematch } = startRematch();

    expect(rematch.voters()).toEqual([]);
    expect(rematch.votes()).toEqual(new Set());
  });

  it("refuses a vote while no game has ended", () => {
    const { rematch, scheduler, attempts, changes } = startRematch({ offered: false });

    expect(rematch.vote({ playerId: "p1" })).toBe("REMATCH_NOT_OFFERED");
    expect(rematch.withdraw({ playerId: "p1" })).toBe("REMATCH_NOT_OFFERED");
    expect(rematch.votes()).toEqual(new Set());
    expect(changes).toEqual([]);
    scheduler.advanceTo(REMATCH_WINDOW_MS * 2);
    expect(attempts).toEqual([]);
  });

  it("refuses a Bot's vote", () => {
    const { rematch, attempts, changes } = startRematch();

    expect(rematch.vote({ playerId: "bot", bot: true })).toBe("NOT_OFFERED");
    expect(rematch.withdraw({ playerId: "bot", bot: true })).toBe("NOT_OFFERED");
    expect(rematch.votes()).toEqual(new Set());
    expect(changes).toEqual([]);
    expect(attempts).toEqual([]);
  });
});

describe("the all-agreed rule", () => {
  it("returns only once at least one vote is cast", () => {
    const { rematch, attempts } = startRematch({ connected: [] });

    rematch.podiumLeft();

    expect(attempts).toEqual([]);
  });

  it("waits for every connected Guest and returns once the last one agrees", () => {
    const { rematch, attempts, changes } = startRematch();

    rematch.vote({ playerId: "p1" });
    expect(attempts).toEqual([]);
    expect(changes).toHaveLength(1);

    rematch.vote({ playerId: "p2" });
    expect(attempts).toEqual([]);
    expect(changes).toHaveLength(2);

    rematch.vote({ playerId: "p3" });
    expect(attempts).toEqual([
      {
        seats: [{ playerId: "p1" }, { playerId: "p2" }, { playerId: "p3" }],
        cause: "Rematch",
        at: 0,
        ok: true,
      },
    ]);
    expect(changes).toHaveLength(2);
    expect(rematch.votes()).toEqual(new Set());
    expect(rematch.voters()).toEqual([]);
  });

  it("does not wait for a dropped Guest, whether they voted or not", () => {
    const dropped = startRematch({ connected: ["p1"] });
    dropped.rematch.vote({ playerId: "p1" });
    expect(dropped.attempts).toEqual([
      { seats: [{ playerId: "p1" }], cause: "Rematch", at: 0, ok: true },
    ]);

    const votedThenDropped = startRematch({ connected: ["p1"] });
    votedThenDropped.rematch.vote({ playerId: "p2" });
    expect(votedThenDropped.attempts).toEqual([]);
    votedThenDropped.rematch.vote({ playerId: "p1" });
    expect(votedThenDropped.attempts).toEqual([
      {
        seats: [{ playerId: "p1" }, { playerId: "p2" }],
        cause: "Rematch",
        at: 0,
        ok: true,
      },
    ]);
  });

  it("neither expects nor lets a Bot vote", () => {
    const bot: RematchSeat = { playerId: "bot", bot: true };
    const { rematch, attempts } = startRematch({
      seats: [{ playerId: "p1" }, bot],
      connected: ["p1", "bot"],
    });

    expect(rematch.vote(bot)).toBe("NOT_OFFERED");
    expect(rematch.withdraw(bot)).toBe("NOT_OFFERED");
    expect(attempts).toEqual([]);

    rematch.vote({ playerId: "p1" });
    expect(attempts).toEqual([
      {
        seats: [{ playerId: "p1" }, { playerId: "bot", bot: true }],
        cause: "Rematch",
        at: 0,
        ok: true,
      },
    ]);
  });

  it("returns once the Guest who had not voted drops from the Podium", () => {
    const { rematch, attempts, changes, disconnect } = startRematch();
    rematch.vote({ playerId: "p1" });

    disconnect("p2");
    rematch.podiumLeft();
    expect(attempts).toEqual([]);

    disconnect("p3");
    rematch.podiumLeft();
    expect(attempts).toEqual([
      { seats: [{ playerId: "p1" }], cause: "PodiumLeft", at: 0, ok: true },
    ]);
    expect(changes).toHaveLength(1);
  });

  it("returns only while the Room offers a rematch and is not closing", () => {
    const { rematch, attempts, disconnect, setOffered, setClosed } = startRematch({
      seats: [{ playerId: "p1" }, { playerId: "p2" }],
    });
    rematch.vote({ playerId: "p1" });
    disconnect("p2");

    setClosed(true);
    rematch.podiumLeft();
    expect(attempts).toEqual([]);
    setClosed(false);

    setOffered(false);
    rematch.podiumLeft();
    expect(attempts).toEqual([]);
    setOffered(true);

    rematch.podiumLeft();
    expect(attempts).toEqual([
      { seats: [{ playerId: "p1" }], cause: "PodiumLeft", at: 0, ok: true },
    ]);
  });

  it("keeps the voters and the Bots in join order, unchanged", () => {
    const seated: (RematchSeat & { name: string })[] = [
      { playerId: "p1", name: "one" },
      { playerId: "p2", name: "two" },
      { playerId: "bot", name: "bot", bot: true },
      { playerId: "p3", name: "three" },
    ];
    const { rematch, attempts } = startRematch({
      seats: seated,
      connected: ["p1", "bot", "p3"],
    });

    rematch.vote({ playerId: "p3" });
    expect(attempts).toEqual([]);
    rematch.vote({ playerId: "p1" });

    expect(attempts).toEqual([
      {
        seats: [
          { playerId: "p1", name: "one" },
          { playerId: "bot", name: "bot", bot: true },
          { playerId: "p3", name: "three" },
        ],
        cause: "Rematch",
        at: 0,
        ok: true,
      },
    ]);
  });
});

describe("the rematch window", () => {
  it("lasts 30 s from the first vote and then returns with the voters' Seats", () => {
    const { rematch, scheduler, attempts } = startRematch({
      seats: [{ playerId: "p1" }, { playerId: "p2" }],
    });
    rematch.vote({ playerId: "p1" });

    expect(REMATCH_WINDOW_MS).toBe(30_000);
    scheduler.advanceTo(REMATCH_WINDOW_MS - 1);
    expect(attempts).toEqual([]);

    scheduler.advanceTo(REMATCH_WINDOW_MS);
    expect(attempts).toEqual([
      { seats: [{ playerId: "p1" }], cause: "RematchExpired", at: 30_000, ok: true },
    ]);
    expect(rematch.votes()).toEqual(new Set());
    scheduler.advanceTo(REMATCH_WINDOW_MS * 2);
    expect(attempts).toHaveLength(1);
  });

  it("does not restart on a later vote", () => {
    const { rematch, scheduler, attempts } = startRematch();
    rematch.vote({ playerId: "p1" });
    scheduler.advanceTo(20_000);
    rematch.vote({ playerId: "p2" });

    scheduler.advanceTo(REMATCH_WINDOW_MS - 1);
    expect(attempts).toEqual([]);

    scheduler.advanceTo(REMATCH_WINDOW_MS);
    expect(attempts).toEqual([
      {
        seats: [{ playerId: "p1" }, { playerId: "p2" }],
        cause: "RematchExpired",
        at: 30_000,
        ok: true,
      },
    ]);
  });

  it("cancels when the votes empty, and a later vote opens a fresh window", () => {
    const { rematch, scheduler, attempts, changes } = startRematch();
    rematch.vote({ playerId: "p1" });
    scheduler.advanceTo(10_000);
    rematch.withdraw({ playerId: "p1" });

    scheduler.advanceTo(REMATCH_WINDOW_MS);
    expect(attempts).toEqual([]);

    rematch.vote({ playerId: "p2" });
    scheduler.advanceTo(30_000 + REMATCH_WINDOW_MS - 1);
    expect(attempts).toEqual([]);

    scheduler.advanceTo(30_000 + REMATCH_WINDOW_MS);
    expect(attempts).toEqual([
      { seats: [{ playerId: "p2" }], cause: "RematchExpired", at: 60_000, ok: true },
    ]);
    expect(changes).toEqual([0, 10_000, 30_000]);
  });

  it("re-arms when its wake-up fires early", () => {
    const { rematch, scheduler, attempts } = startRematch({
      seats: [{ playerId: "p1" }, { playerId: "p2" }],
    });
    rematch.vote({ playerId: "p1" });
    scheduler.advanceTo(REMATCH_WINDOW_MS - 1);
    scheduler.fireEarly(REMATCH_WINDOW_MS);
    expect(attempts).toEqual([]);

    scheduler.advanceTo(REMATCH_WINDOW_MS);
    expect(attempts).toEqual([
      { seats: [{ playerId: "p1" }], cause: "RematchExpired", at: 30_000, ok: true },
    ]);
  });

  it("ignores a stale wake-up from a replaced window", () => {
    const { rematch, scheduler, attempts } = startRematch();
    rematch.vote({ playerId: "p1" });
    const staleWakeUp = scheduler.lastTaskAt(REMATCH_WINDOW_MS);

    scheduler.advanceTo(10_000);
    rematch.withdraw({ playerId: "p1" });
    scheduler.advanceTo(20_000);
    rematch.vote({ playerId: "p2" });

    staleWakeUp();
    expect(attempts).toEqual([]);

    scheduler.advanceTo(20_000 + REMATCH_WINDOW_MS - 1);
    expect(attempts).toEqual([]);

    scheduler.advanceTo(20_000 + REMATCH_WINDOW_MS);
    expect(attempts).toEqual([
      { seats: [{ playerId: "p2" }], cause: "RematchExpired", at: 50_000, ok: true },
    ]);
  });

  it("does nothing when the wake-up fires while the Room is closing", () => {
    const { rematch, scheduler, attempts, setClosed } = startRematch({
      seats: [{ playerId: "p1" }, { playerId: "p2" }],
    });
    rematch.vote({ playerId: "p1" });
    setClosed(true);
    scheduler.advanceTo(REMATCH_WINDOW_MS);
    expect(attempts).toEqual([]);
    expect(rematch.votes()).toEqual(new Set(["p1"]));

    // The dropped window is not revived.
    setClosed(false);
    scheduler.advanceTo(REMATCH_WINDOW_MS * 2);
    expect(attempts).toEqual([]);
  });

  it("does nothing when the Podium is no longer offered", () => {
    const { rematch, scheduler, attempts, setOffered } = startRematch({
      seats: [{ playerId: "p1" }, { playerId: "p2" }],
    });
    rematch.vote({ playerId: "p1" });
    setOffered(false);
    scheduler.advanceTo(REMATCH_WINDOW_MS * 2);

    expect(attempts).toEqual([]);
  });

  it("drops the window on reset and dispose", () => {
    const first = startRematch({ seats: [{ playerId: "p1" }, { playerId: "p2" }] });
    first.rematch.vote({ playerId: "p1" });
    first.rematch.reset();
    expect(first.rematch.votes()).toEqual(new Set());
    first.scheduler.advanceTo(REMATCH_WINDOW_MS * 2);
    expect(first.attempts).toEqual([]);

    const second = startRematch({ seats: [{ playerId: "p1" }, { playerId: "p2" }] });
    second.rematch.vote({ playerId: "p1" });
    second.rematch.dispose();
    second.scheduler.advanceTo(REMATCH_WINDOW_MS * 2);
    expect(second.attempts).toEqual([]);
  });
});

describe("the retry back-off", () => {
  it("retries a failed return after 5 s, doubling up to a minute", () => {
    const { rematch, scheduler, attempts, setSaveSucceeds } = startRematch({
      seats: [{ playerId: "p1" }, { playerId: "p2" }],
    });
    expect(REMATCH_RETRY_MS).toBe(5_000);
    expect(REMATCH_RETRY_MAX_MS).toBe(60_000);
    setSaveSucceeds(false);
    rematch.vote({ playerId: "p1" });

    scheduler.advanceTo(REMATCH_WINDOW_MS);
    let at = REMATCH_WINDOW_MS;
    for (const delay of [
      REMATCH_RETRY_MS,
      2 * REMATCH_RETRY_MS,
      4 * REMATCH_RETRY_MS,
      8 * REMATCH_RETRY_MS,
      REMATCH_RETRY_MAX_MS,
      REMATCH_RETRY_MAX_MS,
    ]) {
      at += delay;
      scheduler.advanceTo(at);
    }
    expect(attempts.map(({ at: time }) => time)).toEqual([
      30_000, 35_000, 45_000, 65_000, 105_000, 165_000, 225_000,
    ]);
    expect(attempts.every(({ ok }) => !ok)).toBe(true);
    expect(attempts.every(({ cause }) => cause === "RematchExpired")).toBe(true);
    expect(rematch.votes()).toEqual(new Set(["p1"]));

    setSaveSucceeds(true);
    scheduler.advanceTo(225_000 + REMATCH_RETRY_MAX_MS);
    expect(attempts).toHaveLength(8);
    expect(attempts.at(-1)).toEqual({
      seats: [{ playerId: "p1" }],
      cause: "RematchExpired",
      at: 285_000,
      ok: true,
    });
    expect(rematch.votes()).toEqual(new Set());
  });

  it("cancels the retry when the last vote is withdrawn", () => {
    const { rematch, scheduler, attempts, setSaveSucceeds } = startRematch({
      seats: [{ playerId: "p1" }, { playerId: "p2" }],
    });
    setSaveSucceeds(false);
    rematch.vote({ playerId: "p1" });
    scheduler.advanceTo(REMATCH_WINDOW_MS);
    expect(attempts).toHaveLength(1);

    rematch.withdraw({ playerId: "p1" });
    scheduler.advanceTo(REMATCH_WINDOW_MS + REMATCH_RETRY_MS * 4);
    expect(attempts).toHaveLength(1);
  });

  it("keeps a pending retry when a vote change leaves votes cast", () => {
    const { rematch, scheduler, attempts, setSaveSucceeds } = startRematch();
    setSaveSucceeds(false);
    rematch.vote({ playerId: "p1" });
    rematch.vote({ playerId: "p2" });
    scheduler.advanceTo(REMATCH_WINDOW_MS);
    expect(attempts).toHaveLength(1);

    rematch.withdraw({ playerId: "p1" });
    scheduler.advanceTo(REMATCH_WINDOW_MS + REMATCH_RETRY_MS);
    expect(attempts).toHaveLength(2);
  });

  it("broadcasts a vote whose agreed return failed, and the pending window still retries", () => {
    const { rematch, scheduler, attempts, changes, setSaveSucceeds } = startRematch({
      seats: [{ playerId: "p1" }, { playerId: "p2" }],
    });
    setSaveSucceeds(false);
    rematch.vote({ playerId: "p1" });
    scheduler.advanceTo(10_000);
    rematch.vote({ playerId: "p2" });

    expect(attempts).toEqual([
      {
        seats: [{ playerId: "p1" }, { playerId: "p2" }],
        cause: "Rematch",
        at: 10_000,
        ok: false,
      },
    ]);
    expect(changes).toEqual([0, 10_000]);

    setSaveSucceeds(true);
    scheduler.advanceTo(REMATCH_WINDOW_MS);
    expect(attempts.at(-1)).toEqual({
      seats: [{ playerId: "p1" }, { playerId: "p2" }],
      cause: "RematchExpired",
      at: 30_000,
      ok: true,
    });
    expect(rematch.votes()).toEqual(new Set());
  });

  it("a failed Podium leave keeps the votes and broadcasts nothing", () => {
    const { rematch, attempts, changes, disconnect, setSaveSucceeds } = startRematch({
      seats: [{ playerId: "p1" }, { playerId: "p2" }],
    });
    rematch.vote({ playerId: "p1" });
    disconnect("p2");
    setSaveSucceeds(false);
    rematch.podiumLeft();

    expect(attempts).toEqual([
      { seats: [{ playerId: "p1" }], cause: "PodiumLeft", at: 0, ok: false },
    ]);
    expect(changes).toEqual([0]);
    expect(rematch.votes()).toEqual(new Set(["p1"]));
  });
});
