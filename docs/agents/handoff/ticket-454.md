# Ticket #454 (deepen the rematch module) — extension points and gotchas

Branch `agent/issue-454-deepen-the-rematch-module-own-the-votes-the-fixed`,
from `main` at `e50c250e`. The rematch votes, fixed window and retry back-off
now live behind one state machine in `apps/server/src/room/rematch.ts`;
`GameRoom` supplies only adapters over its live state.

## What landed

- **Module** (`apps/server/src/room/rematch.ts`):
  `createRematch({ scheduler, now, seats, isConnected, isOffered, isClosed, returnToLobby, onVotesChanged })`
  returns `{ vote(seat), withdraw(seat), votes(), voters(), podiumLeft(), reset(), dispose() }`.
  `vote`/`withdraw` return `RejectionCode | void` and own `voteRefusal`
  (`REMATCH_NOT_OFFERED` while no game has ended, `NOT_OFFERED` for a Bot).
  `votes()` is the read-only `Set<PlayerId>`; `voters()` is the Seat-ordered
  Player ids (`votersOf`), ignoring a vote whose Player has no Seat.
  `returnToLobby(seats, cause)` receives the filtered Seats
  (`seatsAfterRematch`: voters and Bot Seats in join order) and the
  `RematchTrigger` for the failed-write log; returning true clears the votes
  and cancels the window inside the module.
- **State machine**: the first vote of an ended Room arms one 30 s window
  (`REMATCH_WINDOW_MS`); later votes never restart it; an empty vote set
  cancels it; an early wake-up re-arms for the rest of the window; a stale
  wake-up (handle identity) and a wake-up while `isClosed()` or not
  `isOffered()` do nothing. Expiry calls `returnToLobby(..., "RematchExpired")`;
  a failed return arms the next try with `rematchRetryDelay` (`REMATCH_RETRY_MS`
  5 s, doubling, capped at `REMATCH_RETRY_MAX_MS` 60 s). A failed agreed
  return from `vote`/`withdraw` or `podiumLeft` leaves the pending window in
  place; only `vote`/`withdraw` call `onVotesChanged()` when the Room did not
  return. The pure helpers (`castVote`, `withdrawVote`, `votersOf`,
  `shouldReturn`, `seatsAfterRematch`, `windowExpiresAt`, `windowExpired`,
  `rematchRetryDelay`) are unexported; the three constants stay exported for
  the tests.
- **Room** (`apps/server/src/room/game-room.ts`): `#rematch` is created in
  `onCreate` (after the subclass's injected fields are set) and exposed by the
  private `rematchState` getter. `voteRematch`/`withdrawRematchVote` delegate to
  `vote`/`withdraw`; `withVotes` uses `voters()`; `onLeave` on the Podium calls
  `podiumLeft()`; `startGame` calls `reset()`; `onDispose` calls `dispose()`
  through `?.`. The adapters are `this.scheduler`, `() => this.now()`,
  `() => this.seats`, `isSeatConnected`, `this.game !== null && this.endedAt !== null`,
  `#closing || #shuttingDown`, and the Room's `returnToLobby(seats, cause)`
  (save the Lobby snapshot, cancel retention, clear `game`/`endedAt`, reopen
  the guard's accounting, hold absent kept Seats, broadcast the Lobby).
- **Tests**: `apps/server/src/room/rematch.test.ts` drives `createRematch`
  through `ManualScheduler` and stubbed adapters (27 tests: votes and
  refusals, the all-agreed rule, the window and the retry back-off).
  `apps/server/test/rematch.test.ts` drives the same votes through
  `GameRoom.voteRematch`/`withdrawRematchVote`.

## Gotchas

- **Create the module in `onCreate`, not as a field initializer.**
  `createGameServer` subclasses `GameRoom` with `override scheduler = ...`; a
  base-class field initializer would capture `systemScheduler` before the
  subclass field runs.
- **`isOffered` is `game !== null && endedAt !== null`, not `rematchOffered()`.**
  `rematchOffered()` also covers the ending push before `endedAt` is recorded;
  votes are still empty at that point.
- **The module owns clearing the votes and window.** `returnToLobby` gets the
  kept Seats and must not filter them or touch the module's votes; a failed
  write returns false and leaves both the votes and the window (or its retry)
  intact.
- **`podiumLeft()` checks `isClosed()` itself.** `onLeave` calls it without a
  `#closing` guard; the module ignores it during closing or shutdown.
- **No wire, stored-state or glossary change.** Rematch, Rematch vote and
  Rematch window already had glossary entries; the stored shape is untouched.
