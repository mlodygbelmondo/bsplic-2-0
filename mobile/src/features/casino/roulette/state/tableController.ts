import type { StoreApi } from 'zustand';

import type { RouletteBetRecord, RouletteBetType } from '@/types/database';
import { getErrorMessage } from '@/lib/errors';

import type { PlaceRouletteBetParams, RouletteTableSnapshot } from '../api/roulette';
import { getRouletteCountdownTargetMs, getRouletteNextSyncDelayMs, ROULETTE_SYNC_FALLBACK_MS } from '../lib/roulette';
import { upsertLocalRoundParticipant } from '../lib/rouletteGame';
import type { RouletteTableState } from './tableStore';

/**
 * Sync engine of the shared roulette table: a framework-free port of the web
 * `useRouletteTable` hook (snapshot de-duplication, fresh reads after writes,
 * adaptive polling, client-side round advance, resume on foreground). The
 * screen drives it with `setActive` (focused, app in the foreground and online)
 * and realtime events; React components read the store it writes.
 */

export interface RouletteTableApi {
  getSnapshot: () => Promise<RouletteTableSnapshot>;
  /** Asks `canSend` before every request it sends. */
  placeBet: (params: PlaceRouletteBetParams, canSend: () => boolean) => Promise<RouletteBetRecord>;
  advance: () => Promise<void>;
}

export interface RouletteIdentity {
  userId: string;
  username: string;
  avatarUrl: string | null;
}

interface Timers {
  setTimeout: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (id: ReturnType<typeof setTimeout>) => void;
}

export interface RouletteTableControllerDeps {
  store: StoreApi<RouletteTableState>;
  api: RouletteTableApi;
  identity: () => RouletteIdentity;
  refreshProfile: () => Promise<void>;
  /** Read right before a write: `setActive` follows a lost connection a moment later. */
  isOffline: () => boolean;
  /** After the server accepted a bet (optimistic balance). */
  onBetAccepted?: (bet: RouletteBetRecord) => void;
  /** Every applied snapshot (history cache writes); its live round may already be old. */
  onSnapshot?: (snapshot: RouletteTableSnapshot) => void;
  now?: () => number;
  timers?: Timers;
  warn?: (message: string, error: unknown) => void;
}

export interface PlaceBetInput {
  betType: RouletteBetType;
  betValue: string;
  stake: number;
}

export interface RouletteTableController {
  setActive: (active: boolean) => void;
  syncSnapshot: (withSpinner?: boolean) => Promise<void>;
  syncFreshSnapshot: () => Promise<void>;
  syncRoundState: () => Promise<void>;
  /**
   * Whether the table may still be written to: read, online and not paused since
   * this call. Several bets placed together share one guard, so a pause ends them all.
   */
  writeGuard: () => () => boolean;
  /** Rejects with `BetNotSentError` when the guard closed before the bet was sent. */
  placeBet: (input: PlaceBetInput, canSend?: () => boolean) => Promise<RouletteBetRecord>;
  dispose: () => void;
}

const ADVANCE_ERROR_LOG_INTERVAL_MS = 30_000;

const defaultTimers: Timers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (id) => clearTimeout(id),
};

/** Keeps the previous reference when the data did not change, so subscribers skip a render. */
function keepIfEqual<T>(previous: T, next: T): T {
  if (previous === next) return previous;
  return JSON.stringify(previous) === JSON.stringify(next) ? previous : next;
}

export function createRouletteTableController({
  store,
  api,
  identity,
  refreshProfile,
  isOffline,
  onBetAccepted,
  onSnapshot,
  now = Date.now,
  timers = defaultTimers,
  warn = (message, error) => console.warn(message, error),
}: RouletteTableControllerDeps): RouletteTableController {
  let disposed = false;
  /** Null until the first `setActive`. */
  let active: boolean | null = null;
  /** Counts pauses and resumes; work started before the latest one no longer drives the round. */
  let epoch = 0;
  let nextSyncTimer: ReturnType<typeof setTimeout> | null = null;
  let snapshotPromise: Promise<void> | null = null;
  let roundStatePromise: Promise<void> | null = null;
  let roundStateRerunRequested = false;
  let lastAdvanceErrorLoggedAt = Number.NEGATIVE_INFINITY;
  let lastSettledRoundId: string | null = null;
  let unsubscribeStore: (() => void) | null = null;

  const setState = (patch: Partial<RouletteTableState>) => {
    if (!disposed) store.setState(patch);
  };

  const writeGuard = () => {
    const openedIn = epoch;
    return () => openedIn === epoch && active === true && !store.getState().roundIsStale && !isOffline();
  };

  const syncSnapshot = (withSpinner = false): Promise<void> => {
    if (snapshotPromise) {
      return snapshotPromise;
    }

    if (withSpinner) {
      setState({ isRefreshing: true });
    }

    const startedIn = epoch;

    const promise = (async () => {
      const snapshot = await api.getSnapshot();
      // An answer from before or during a pause still brings past results, but its
      // round may be over; and it never replaces a newer read.
      const roundIsFresh = startedIn === epoch && active !== false;
      if (disposed || (!roundIsFresh && !store.getState().roundIsStale)) return;
      onSnapshot?.(snapshot);

      const previous = store.getState();
      setState({
        recentSpins: keepIfEqual(previous.recentSpins, snapshot.recentSpins),
        recentWins: keepIfEqual(previous.recentWins, snapshot.recentWins),
        lastSettledBets: keepIfEqual(previous.lastSettledBets, snapshot.lastSettledBets),
        ...(roundIsFresh && {
          currentRound: keepIfEqual(previous.currentRound, snapshot.currentRound),
          activeBets: keepIfEqual(previous.activeBets, snapshot.activeBets),
          roundParticipants: keepIfEqual(previous.roundParticipants, snapshot.roundParticipants),
          roundIsStale: false,
        }),
      });

      const { userId } = identity();
      const newestUserSettledWin = snapshot.recentWins.find((win) => win.user_id === userId) ?? null;
      if (newestUserSettledWin?.round_id && newestUserSettledWin.round_id !== lastSettledRoundId) {
        lastSettledRoundId = newestUserSettledWin.round_id;
        await refreshProfile();
      }

      setState({ tableMessage: null });
    })()
      .catch((error: unknown) => {
        if (startedIn !== epoch) return;
        setState({
          tableMessage: getErrorMessage(error, 'Nie udało się zsynchronizować stołu ruletki.'),
        });
      })
      .finally(() => {
        setState({ isLoading: false, isRefreshing: false });
        if (snapshotPromise === promise) snapshotPromise = null;
      });

    snapshotPromise = promise;
    return promise;
  };

  const syncFreshSnapshot = async () => {
    const pendingSnapshot = snapshotPromise;
    await syncSnapshot();

    // A write must not reuse a snapshot that started before that write. If a
    // request was already in flight, follow it with one guaranteed-fresh read.
    if (pendingSnapshot) {
      await syncSnapshot();
    }
  };

  const syncRoundState = (): Promise<void> => {
    if (roundStatePromise) {
      roundStateRerunRequested = true;
      return roundStatePromise;
    }

    const startedIn = epoch;
    const canWrite = writeGuard();
    const promise = (async () => {
      const attemptedAdvanceKeys = new Set<string>();

      do {
        roundStateRerunRequested = false;
        let didAdvanceRound = false;
        // Read the table before acting on its round.
        const readFirst = store.getState().roundIsStale;
        if (readFirst) await syncSnapshot();
        if (startedIn !== epoch) return;
        const { currentRound: round } = store.getState();

        if (round && canWrite()) {
          const targetMs = getRouletteCountdownTargetMs(round);
          const advanceKey = `${round.id}:${round.phase}`;
          if (targetMs !== null && now() >= targetMs && !attemptedAdvanceKeys.has(advanceKey)) {
            attemptedAdvanceKeys.add(advanceKey);
            // The phase is overdue: nudge the shared round forward ourselves
            // instead of waiting for the backup cron tick.
            try {
              await api.advance();
              didAdvanceRound = true;
            } catch (error) {
              const at = now();
              if (at - lastAdvanceErrorLoggedAt >= ADVANCE_ERROR_LOG_INTERVAL_MS) {
                warn('Roulette round advance failed; retrying shortly.', error);
                lastAdvanceErrorLoggedAt = at;
              }
            }
          }
        }

        if (startedIn !== epoch) return;
        if (didAdvanceRound) {
          await syncFreshSnapshot();
        } else if (!readFirst) {
          await syncSnapshot();
        }
      } while (roundStateRerunRequested && !disposed && startedIn === epoch);
    })().finally(() => {
      if (roundStatePromise === promise) {
        roundStatePromise = null;
      }
    });

    roundStatePromise = promise;
    return promise;
  };

  const clearNextSync = () => {
    if (nextSyncTimer !== null) {
      timers.clearTimeout(nextSyncTimer);
      nextSyncTimer = null;
    }
  };

  const nextSyncDelayMs = () => {
    const { currentRound, roundIsStale } = store.getState();
    // Betting waits for the first good read, so do not idle after a failed one.
    if (roundIsStale) return ROULETTE_SYNC_FALLBACK_MS;
    return getRouletteNextSyncDelayMs(currentRound, now());
  };

  const scheduleNextSync = (delayMs = nextSyncDelayMs()) => {
    clearNextSync();
    if (disposed || !active) {
      return;
    }

    nextSyncTimer = timers.setTimeout(() => {
      nextSyncTimer = null;
      const startedIn = epoch;
      void syncRoundState().finally(() => {
        // A snapshot can legitimately return the same round (including
        // null) or fail transiently. Keep polling in both cases.
        if (startedIn === epoch) scheduleNextSync();
      });
    }, delayMs);
  };

  /**
   * The stored round is old from here on: it leaves the screen until the next fresh
   * read, and requests still on their way (they may hang) are not waited for.
   */
  const expireRound = () => {
    epoch += 1;
    snapshotPromise = null;
    roundStatePromise = null;
    setState({ currentRound: null, activeBets: [], roundParticipants: [], roundIsStale: true });
  };

  const setActive = (nextActive: boolean) => {
    if (disposed || nextActive === active) return;
    const opening = active === null;
    active = nextActive;

    if (!active) {
      clearNextSync();
      expireRound();
      return;
    }

    // The poll delay follows the live round: re-arm whenever it changes or becomes known.
    unsubscribeStore ??= store.subscribe((state, previous) => {
      if (state.currentRound !== previous.currentRound || state.roundIsStale !== previous.roundIsStale) {
        scheduleNextSync();
      }
    });

    if (opening) {
      void syncSnapshot(true);
      scheduleNextSync();
      return;
    }

    expireRound();
    scheduleNextSync(0);
  };

  const placeBet = async ({ betType, betValue, stake }: PlaceBetInput, canSend = writeGuard()) => {
    setState({ isPlacingBet: true });

    try {
      const { userId, username, avatarUrl } = identity();
      const acceptedBet = await api.placeBet({ userId, betType, betValue, stake }, canSend);

      const { activeBets, roundParticipants, roundIsStale } = store.getState();
      // Paused meanwhile: the round is hidden, and the next fresh read brings the bet.
      if (!disposed && !roundIsStale) {
        setState({
          activeBets: [acceptedBet, ...activeBets],
          roundParticipants: upsertLocalRoundParticipant(roundParticipants, {
            userId,
            username,
            avatarUrl,
            acceptedBet,
          }),
        });
      }
      onBetAccepted?.(acceptedBet);
      await refreshProfile();
      await syncFreshSnapshot();
      return acceptedBet;
    } finally {
      setState({ isPlacingBet: false });
    }
  };

  const dispose = () => {
    disposed = true;
    active = false;
    clearNextSync();
    unsubscribeStore?.();
    unsubscribeStore = null;
  };

  return { setActive, syncSnapshot, syncFreshSnapshot, syncRoundState, writeGuard, placeBet, dispose };
}
