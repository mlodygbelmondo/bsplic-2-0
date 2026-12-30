import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const app = { currentState: 'active' };
const listeners = new Set<(state: string) => void>();
let netInfo: (state: { isConnected: boolean; isInternetReachable: boolean }) => void;

vi.mock('react-native', () => ({
  AppState: Object.assign(app, {
    addEventListener(_: string, listener: (state: string) => void) {
      listeners.add(listener);
      return { remove: () => listeners.delete(listener) };
    },
  }),
}));
vi.mock('@react-native-community/netinfo', () => ({
  default: {
    addEventListener(listener: typeof netInfo) {
      netInfo = listener;
    },
  },
}));
vi.mock('@/lib/env', () => ({ env: {} }));
vi.mock('@/lib/toast', () => ({ toast: {} }));
vi.mock('@/lib/query-client', () => ({ queryClient: {}, queryPersister: {} }));
vi.mock('@/lib/storage', () => ({ readJson: vi.fn(), writeJson: vi.fn(), secureKv: { getString: vi.fn() } }));

const initial = { data: { id: 'viewer', balance: 11 }, error: null };
const updated = { data: { id: 'viewer', balance: 42 }, error: null };
type Reply = typeof initial | { data: null; error: Error };
const readProfile = vi.fn<(userId: string) => Promise<Reply>>();
vi.mock('@/lib/supabase', () => ({
  AUTH_STORAGE_KEY: 'test',
  supabase: {
    auth: {
      getSession: async () => ({ data: { session: { user: { id: 'viewer' } } }, error: null }),
      onAuthStateChange: vi.fn(),
    },
    from: (table: string) => ({
      select: () => ({
        eq: (_column: string, id: string) =>
          table === 'profiles' ? { single: () => readProfile(id) } : Promise.resolve({ data: [], error: null }),
      }),
    }),
  },
}));

function setAppState(state: string) {
  app.currentState = state;
  for (const listener of listeners) listener(state);
}

function setOnline(online: boolean) {
  netInfo({ isConnected: online, isInternetReachable: online });
}

async function launch() {
  const { startAuth, useAuthStore, authActions } = await import('./auth-store');
  const balance = () => useAuthStore.getState().profile?.balance;
  readProfile.mockResolvedValueOnce(initial);
  startAuth();
  await vi.advanceTimersByTimeAsync(0);
  expect(balance()).toBe(11);
  readProfile.mockClear();
  return { balance, authActions };
}

describe('profile refresh on resume and reconnect', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    app.currentState = 'active';
    listeners.clear();
  });

  afterEach(() => {
    vi.resetAllMocks();
    vi.useRealTimers();
  });

  it('reads once on reconnect after resuming offline, even if the offline transport fails late', async () => {
    const { balance } = await launch();
    const offline = Promise.withResolvers<Reply>();
    readProfile.mockReturnValue(offline.promise);
    setAppState('background');
    setOnline(false);
    setAppState('active');
    await vi.advanceTimersByTimeAsync(0);
    expect(balance()).toBe(11);

    readProfile.mockResolvedValue(updated);
    setOnline(true);
    offline.resolve({ data: null, error: new Error('Connection lost') });
    await vi.advanceTimersByTimeAsync(65_000);
    expect(balance()).toBe(42);
    expect(readProfile.mock.calls).toEqual([['viewer']]);
  });

  it.each(['success', 'failure'])('ignores a late %s from the previous connection', async (outcome) => {
    const { balance } = await launch();
    const previous = Promise.withResolvers<Reply>();
    readProfile.mockReturnValueOnce(previous.promise).mockResolvedValue(updated);
    setAppState('background');
    setAppState('active');
    await vi.advanceTimersByTimeAsync(0);
    expect(readProfile).toHaveBeenCalledOnce();
    setOnline(false);
    setOnline(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(balance()).toBe(42);
    previous.resolve(outcome === 'success' ? initial : { data: null, error: new Error('Connection lost') });
    await vi.advanceTimersByTimeAsync(0);
    expect(balance()).toBe(42);
    expect(readProfile).toHaveBeenCalledTimes(2);
  });

  it('shares an ongoing reconnect read with resume and keeps a newer local balance', async () => {
    const { balance, authActions } = await launch();
    const reconnect = Promise.withResolvers<Reply>();
    readProfile.mockReturnValue(reconnect.promise);
    setAppState('background');
    setOnline(false);
    setOnline(true);
    setAppState('active');
    await vi.advanceTimersByTimeAsync(0);
    expect(readProfile).toHaveBeenCalledOnce();
    authActions.updateProfileBalance(57);
    reconnect.resolve(updated);
    await vi.advanceTimersByTimeAsync(0);
    expect(balance()).toBe(57);
  });

  it('sends only one profile request when the connection changes before the first read starts', async () => {
    const { balance } = await launch();
    readProfile.mockResolvedValue(updated);
    setAppState('background');
    setAppState('active');
    setOnline(false);
    setOnline(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(balance()).toBe(42);
    expect(readProfile).toHaveBeenCalledOnce();
  });
});
