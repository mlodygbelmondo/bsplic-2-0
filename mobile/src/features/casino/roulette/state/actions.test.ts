import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerRouletteController, repeatRouletteBets, submitRouletteBet, unregisterRouletteController } from './actions';
import { rouletteSession, useRouletteSession } from './sessionStore';
import type { RouletteTableController } from './tableController';
import { rouletteTableStore } from './tableStore';
import { createScreenController } from './useRouletteTableSync';

/**
 * The player's actions through the screen's own controller and bet API; only
 * the server and the connection are fake.
 */
const world = vi.hoisted(() => ({
  offline: false,
  requestIds: 0,
  /** Answers per RPC, first one first; the last one repeats. */
  replies: {} as Record<string, (() => Promise<unknown>)[]>,
  bets: [] as { value: string; requestId: string }[],
  reads: 0,
  toasts: [] as string[],
  /** supabase-js waits for this before it sends anything. */
  sessionRefresh: Promise.resolve(),
}));

vi.mock('react-native', () => ({ AccessibilityInfo: {} }));
vi.mock('expo-crypto', () => ({ randomUUID: () => `request-${(world.requestIds += 1)}` }));
vi.mock('@/lib/focus', () => ({}));
vi.mock('@/lib/realtime', () => ({}));
vi.mock('@/lib/storage', () => ({ kv: { getString: () => undefined, set() {} } }));
vi.mock('@/lib/query-client', () => ({
  PAGE_DATA_QUERY_OPTIONS: {},
  queryClient: { getQueryData: () => undefined, setQueryData() {} },
}));
vi.mock('@/lib/connectivity', () => ({
  OFFLINE_WRITE_MESSAGE: 'Brak połączenia z internetem',
  isOffline: () => world.offline,
}));
vi.mock('@/lib/toast', () => ({
  toast: { error: (text: string) => world.toasts.push(text), success: (text: string) => world.toasts.push(text) },
}));
vi.mock('../../shared/audio', () => ({ casinoHaptics: { betPlaced() {}, error() {} } }));
vi.mock('@/features/auth/auth-store', () => ({
  useAuthStore: { getState: () => ({ user: { id: 'user-1' }, profile: { username: 'LuckyFox', balance: 500 } }) },
  authActions: { refreshProfile: async () => {}, updateProfileBalance() {} },
}));
vi.mock('@/lib/supabase', () => ({
  supabase: {
    auth: { getSession: () => world.sessionRefresh },
    rpc: (name: string, params: { p_bet_value: string; p_request_id: string }) => {
      if (name === 'place_roulette_table_bet') {
        world.bets.push({ value: params.p_bet_value, requestId: params.p_request_id });
      }
      if (name === 'get_roulette_table_snapshot') world.reads += 1;
      const queue = world.replies[name];
      return (queue.length > 1 ? queue.shift()! : queue[0])();
    },
  },
}));

const READ = 'get_roulette_table_snapshot';
const PLACE = 'place_roulette_table_bet';

const table = (currentRound: unknown) => async () => ({
  data: [{ current_round: currentRound, recent_spins: [], recent_wins: [], active_bets: [], round_participants: [] }],
  error: null,
});
const emptyTable = table(null);
const openRound = (id: string) =>
  table({
    id,
    table_key: 'main',
    round_number: 12,
    phase: 'waiting',
    betting_opens_at: new Date(Date.now()).toISOString(),
    betting_closes_at: new Date(Date.now() + 60_000).toISOString(),
    created_at: new Date(Date.now()).toISOString(),
  });
const accepted = (id: string) => async () => ({
  data: [{ id, round_id: 'round-1', bet_type: 'color', bet_value: 'red', stake: 5, payout: 0, is_win: null, created_at: 'x' }],
  error: null,
});
const lost = async () => ({ data: null, error: { message: 'TypeError: Network request failed', code: '' } });

function held() {
  let release!: () => void;
  const until = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { after: (reply: () => Promise<unknown>) => async () => (await until, reply()), release };
}

const flush = () => vi.advanceTimersByTimeAsync(0);
const lastRoundBet = (id: string, betValue: string) => ({
  id,
  round_id: 'round-0',
  bet_type: 'color' as const,
  bet_value: betValue,
  stake: 5,
  payout: 0,
  is_win: false,
  created_at: 'x',
  settled_at: 'x',
});

let controller: RouletteTableController;

/** Opens the table the way the screen does. */
async function openTable(read: () => Promise<unknown>) {
  world.replies[READ] = [read];
  controller = createScreenController();
  registerRouletteController(controller);
  controller.setActive(true);
  await flush();
  world.reads = 0;
}

/** The connection drops or returns; `useRouletteTableSync` passes it on to the controller. */
function setOffline(offline: boolean) {
  world.offline = offline;
  controller.setActive(!offline);
}

const pick = (value: string) => {
  rouletteSession.setBetType('straight');
  rouletteSession.setBetValue(value);
};
const bettingLocked = () => {
  const { isLoading, roundIsStale } = rouletteTableStore.getState();
  return isLoading || roundIsStale;
};

describe('roulette bets', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    Object.assign(world, { offline: false, requestIds: 0, replies: { [PLACE]: [accepted('bet-1')] }, bets: [], toasts: [], sessionRefresh: Promise.resolve() });
  });

  afterEach(() => {
    unregisterRouletteController(controller);
    controller.dispose();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  describe('before the table was read', () => {
    it.each([
      ['fails', lost],
      ['brings no table', async () => ({ data: null, error: null })],
      ['brings no rows', async () => ({ data: [], error: null })],
      ['brings something else', async () => ({ data: { success: true }, error: null })],
      ['brings a round it cannot read', table({ id: 'round-1' })],
    ])('sends no bet when the first read %s, and opens betting after the repeated read', async (_, reply) => {
      await openTable(reply);
      pick('17');

      await submitRouletteBet();
      expect(world.bets).toEqual([]);
      expect(bettingLocked()).toBe(true);
      expect(world.toasts).toEqual(['Stół ruletki jest teraz synchronizowany. Spróbuj ponownie za chwilę.']);

      world.replies[READ] = [openRound('round-1')];
      await vi.advanceTimersByTimeAsync(5_000);
      expect(world.reads).toBe(1);
      expect(bettingLocked()).toBe(false);
      // The refused bet is not sent on its own.
      expect(world.bets).toEqual([]);

      await submitRouletteBet();
      expect(world.bets).toEqual([{ value: '17', requestId: 'request-1' }]);
    });

    it('takes the first bet on an empty table: it opens the round', async () => {
      await openTable(emptyTable);
      expect(bettingLocked()).toBe(false);
      pick('17');

      await submitRouletteBet();

      expect(world.bets).toEqual([{ value: '17', requestId: 'request-1' }]);
      expect(world.toasts).toEqual(['Zakład przyjęty do wspólnej rundy!']);
    });
  });

  describe('when the connection changes', () => {
    it('does not send the remaining repeated bets after losing it, nor once it is back', async () => {
      await openTable(openRound('round-1'));
      useRouletteSession.setState({
        lastSettled: {
          roundId: 'round-0',
          bets: [lastRoundBet('old-1', 'red'), lastRoundBet('old-2', 'black')],
          winningNumber: 0,
          winningColor: 'green',
        },
      });
      const read = held();
      world.replies[READ] = [read.after(openRound('round-1')), openRound('round-2')];

      const repeating = repeatRouletteBets();
      await flush();
      expect(world.bets.map((bet) => bet.value)).toEqual(['red']);

      setOffline(true);
      setOffline(false);
      await flush();
      // The table is fresh and open again before the first bet's own read ends.
      expect(rouletteTableStore.getState()).toMatchObject({ currentRound: { id: 'round-2' }, roundIsStale: false });
      read.release();
      await repeating;
      await vi.advanceTimersByTimeAsync(30_000);

      expect(world.bets.map((bet) => bet.value)).toEqual(['red']);
      expect(world.toasts).toEqual(['Przyjęto 1 z 2 zakładów. Pozostałych nie wysłano.']);
      expect(useRouletteSession.getState().isRepeating).toBe(false);
    });

    it('sends nothing in the moment before the table learns it is offline', async () => {
      await openTable(openRound('round-1'));
      pick('17');
      world.offline = true;

      await submitRouletteBet();

      expect(world.bets).toEqual([]);
      expect(world.toasts).toEqual(['Brak połączenia z internetem']);
    });

    it('does not send a bet held up by a session refresh once the connection was lost and is back', async () => {
      await openTable(openRound('round-1'));
      pick('17');
      let refreshed!: () => void;
      world.sessionRefresh = new Promise((resolve) => {
        refreshed = resolve;
      });

      const placing = submitRouletteBet();
      setOffline(true);
      setOffline(false);
      await flush();
      refreshed();
      await placing;

      expect(world.bets).toEqual([]);
      expect(world.toasts).toEqual(['Stół ruletki jest teraz synchronizowany. Spróbuj ponownie za chwilę.']);
    });

    it.each([
      ['is gone', false],
      ['was lost and is back', true],
    ])('does not repeat a bet with a lost answer when the connection %s', async (_, back) => {
      await openTable(openRound('round-1'));
      pick('17');
      const answer = held();
      world.replies[PLACE] = [answer.after(lost), accepted('bet-1')];

      const placing = submitRouletteBet();
      await flush();
      setOffline(true);
      if (back) setOffline(false);
      await flush();
      answer.release();
      await placing;

      expect(world.bets).toEqual([{ value: '17', requestId: 'request-1' }]);
      expect(world.toasts).toEqual([
        'Nie udało się potwierdzić zakładu. Sprawdź swoje zakłady, zanim postawisz go ponownie.',
      ]);
    });

    it('repeats a bet with a lost answer once, under the same id, while the connection holds', async () => {
      await openTable(openRound('round-1'));
      pick('17');
      world.replies[PLACE] = [lost, accepted('bet-1')];

      await submitRouletteBet();

      expect(world.bets).toEqual([
        { value: '17', requestId: 'request-1' },
        { value: '17', requestId: 'request-1' },
      ]);
      expect(world.toasts).toEqual(['Zakład przyjęty do wspólnej rundy!']);
    });
  });

  it('sends no further repeated bets once the player left the table', async () => {
    await openTable(openRound('round-1'));
    useRouletteSession.setState({
      lastSettled: {
        roundId: 'round-0',
        bets: [lastRoundBet('old-1', 'red'), lastRoundBet('old-2', 'black')],
        winningNumber: 0,
        winningColor: 'green',
      },
    });
    const answer = held();
    world.replies[PLACE] = [answer.after(accepted('bet-1'))];

    const repeating = repeatRouletteBets();
    await flush();
    controller.dispose();
    answer.release();
    await repeating;

    expect(world.bets.map((bet) => bet.value)).toEqual(['red']);
  });
});
