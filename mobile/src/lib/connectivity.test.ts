import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Runs the real NetInfo state machine and the maintenance checks over a fake
 * phone: the test sets the link, the app state and how each host answers.
 */
const phone = vi.hoisted(() => ({
  link: true,
  /** Google's `generate_204`, NetInfo's probe. `silent` = no answer at all. */
  probe: 'answers' as 'answers' | 'refuses' | 'silent',
  /** Our own host. */
  server: 'answers' as 'answers' | 'refuses' | 'silent',
  serverReply: { status: 200, body: '' },
  /** The reply was already on its way: aborting the request does not stop it. */
  lateReplies: false,
  responseMs: 100,
  serverRequests: 0,
  notifyLink: (_state: unknown) => {},
  appState: { currentState: 'active' },
  appStateListeners: new Set<(state: string) => void>(),
}));

const linkState = () => ({ type: phone.link ? 'wifi' : 'none', isConnected: phone.link, details: null });

vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  AppState: Object.assign(phone.appState, {
    addEventListener: (_event: string, listener: (state: string) => void) => {
      phone.appStateListeners.add(listener);
      return { remove: () => phone.appStateListeners.delete(listener) };
    },
  }),
  NativeModules: {
    RNCNetInfo: { configure() {}, addListener() {}, removeListeners() {}, getCurrentState: async () => linkState() },
  },
  NativeEventEmitter: class {
    addListener(_event: string, handler: (state: unknown) => void) {
      phone.notifyLink = handler;
      return { remove() {} };
    }
  },
}));
vi.mock('./toast', () => ({ toast: {} }));
vi.mock('./env', () => ({ env: { webUrl: 'https://bsplic.test' } }));
vi.mock('./storage', () => ({ kv: { set() {} } }));

function fakeFetch(input: string, init?: RequestInit): Promise<Response> {
  const own = input.startsWith('https://bsplic.test/');
  if (own) phone.serverRequests += 1;
  const { serverReply, lateReplies } = phone;
  const answer = phone.link ? (own ? phone.server : phone.probe) : 'refuses';
  return new Promise((resolve, reject) => {
    if (!lateReplies) init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    if (answer === 'silent') return;
    setTimeout(() => {
      if (answer === 'refuses') reject(new Error('Network request failed'));
      else resolve(own ? new Response(serverReply.body, serverReply) : new Response(null, { status: 204 }));
    }, phone.responseMs);
  });
}

function setLink(link: boolean) {
  phone.link = link;
  phone.notifyLink(linkState());
}

function setAppState(state: string) {
  phone.appState.currentState = state;
  for (const listener of phone.appStateListeners) listener(state);
}

const maintenance = (on: boolean) => ({ status: 200, body: JSON.stringify({ maintenanceMode: on }) });
const seconds = (count: number) => vi.advanceTimersByTimeAsync(count * 1000);

/** Starts the app; the maintenance checks run as `MaintenanceGate` runs them. */
async function launch() {
  const { isOffline, subscribeOffline } = await import('./connectivity');
  const { useMaintenanceStore, watchMaintenanceMode } = await import('@/features/shell/maintenance-store');
  const changes: string[] = [];
  subscribeOffline((offline) => changes.push(offline ? 'offline' : 'online'));
  const stopWatching = watchMaintenanceMode();
  await seconds(1);
  phone.serverRequests = 0;
  return { isOffline, changes, stopWatching, watchMaintenanceMode, maintenancePage: () => useMaintenanceStore.getState().active };
}

describe('offline state', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetModules();
    // A fresh NetInfo per test: its state is a module singleton. The TypeScript entry is the one
    // Metro loads, and vitest transforms it, so the `react-native` mock applies inside it.
    vi.doMock('@react-native-community/netinfo', () =>
      vi.importActual('../../node_modules/@react-native-community/netinfo/src/index.ts'),
    );
    Object.assign(phone, {
      link: true,
      probe: 'answers',
      server: 'answers',
      serverReply: maintenance(false),
      lateReplies: false,
      responseMs: 100,
    });
    phone.appState.currentState = 'active';
    phone.appStateListeners.clear();
    vi.stubGlobal('fetch', fakeFetch);
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each(['answers', 'refuses', 'silent'] as const)(
    'comes back online after a reconnect with a single request to our server (probe: %s)',
    async (probe) => {
      const { isOffline, maintenancePage } = await launch();
      setLink(false);
      await seconds(5);
      expect(isOffline()).toBe(true);

      phone.probe = probe;
      phone.serverReply = maintenance(true);
      setLink(true);
      await seconds(0.5);

      expect(isOffline()).toBe(false);
      // The same reply turns the maintenance page on; the app is not usable in between.
      expect(maintenancePage()).toBe(true);
      // Long enough for a silent probe to time out, short of the next regular maintenance check.
      await seconds(20);
      expect(phone.serverRequests).toBe(1);
    },
  );

  it.each([
    ['a login page', { status: 200, body: '<html>Zaloguj się do Wi-Fi</html>' }],
    ['JSON without the flag', { status: 200, body: '{"status":"ok"}' }],
    ['a flag of the wrong type', { status: 200, body: '{"maintenanceMode":"false"}' }],
    ['JSON null', { status: 200, body: 'null' }],
    ['our body with an error status', { status: 511, body: '{"maintenanceMode":false}' }],
  ])('stays offline when the network answers for our server with %s', async (_, reply) => {
    const { isOffline, changes } = await launch();
    setLink(false);
    await seconds(5);

    phone.probe = 'refuses';
    phone.serverReply = reply;
    setLink(true);
    await seconds(60);

    expect(changes).toEqual(['offline']);

    // After signing in to the network.
    phone.serverReply = maintenance(false);
    await seconds(6);
    expect(isOffline()).toBe(false);
  });

  it('stays online when the probe fails while our server answers, without extra polling', async () => {
    const { changes } = await launch();

    phone.probe = 'refuses';
    await seconds(600);

    expect(changes).toEqual([]);
    // 20 regular maintenance checks in 10 minutes, plus one when the probe first failed.
    expect(phone.serverRequests).toBeLessThanOrEqual(21);
  });

  it('goes offline on a connected network without internet, and back once our server answers', async () => {
    const { isOffline } = await launch();

    phone.probe = 'refuses';
    await seconds(120);
    expect(isOffline()).toBe(false);

    phone.server = 'refuses';
    await seconds(31);
    expect(isOffline()).toBe(true);

    phone.server = 'answers';
    await seconds(6);
    expect(isOffline()).toBe(false);
  });

  it('is offline as soon as the link drops', async () => {
    const { isOffline } = await launch();

    setLink(false);
    expect(isOffline()).toBe(true);

    await seconds(60);
    expect(isOffline()).toBe(true);
  });

  it('ignores replies that arrive after the link was lost again', async () => {
    const { isOffline } = await launch();
    phone.probe = 'refuses';
    phone.lateReplies = true;
    phone.responseMs = 3_000;
    setLink(false);
    await seconds(5);
    setLink(true);
    await seconds(1);
    // Our server has the request; the link goes and comes back without internet before the reply.
    setLink(false);
    phone.probe = 'silent';
    phone.server = 'silent';
    setLink(true);

    await seconds(10);

    expect(isOffline()).toBe(true);
  });

  it('does not trust a probe answered after the link was lost for the next link', async () => {
    const { isOffline } = await launch();
    phone.responseMs = 1_000;
    // NetInfo probes again 60 s after its first answer; the reply is due in a moment.
    await seconds(59.5);
    setLink(false);
    await seconds(5);
    expect(isOffline()).toBe(true);

    phone.probe = 'silent';
    phone.server = 'silent';
    setLink(true);
    await seconds(1);
    expect(isOffline()).toBe(true);

    phone.server = 'answers';
    await seconds(15);
    expect(isOffline()).toBe(false);
  });

  it('asks again after a reconnect when a maintenance check from before still hangs', async () => {
    phone.serverReply = maintenance(true);
    const { maintenancePage } = await launch();
    expect(maintenancePage()).toBe(true);
    phone.server = 'silent';
    // The regular check at 30 s gets no answer.
    await seconds(30);

    setLink(false);
    phone.server = 'answers';
    phone.serverReply = maintenance(false);
    setLink(true);
    await seconds(1);

    expect(maintenancePage()).toBe(false);
  });

  it('replaces a pending offline poll when the system confirms the new connection immediately', async () => {
    let report!: (value: { isConnected: boolean; isInternetReachable: boolean }) => void;
    vi.doMock('@react-native-community/netinfo', () => ({
      default: { addEventListener(listener: typeof report) { report = listener; } },
    }));
    phone.serverReply = maintenance(true);
    const { maintenancePage } = await launch();
    expect(maintenancePage()).toBe(true);
    report({ isConnected: false, isInternetReachable: false });
    phone.responseMs = 5_000;
    phone.lateReplies = true;
    await seconds(30);
    expect(phone.serverRequests).toBe(1);

    phone.serverReply = maintenance(false);
    phone.responseMs = 100;
    report({ isConnected: true, isInternetReachable: true });
    await seconds(0.5);
    expect(maintenancePage()).toBe(false);
    expect(phone.serverRequests).toBe(2);
    await seconds(6);
    expect(maintenancePage()).toBe(false);
  });

  it('sends nothing to our server from the background and one request on return', async () => {
    const { isOffline, stopWatching, watchMaintenanceMode } = await launch();
    phone.probe = 'refuses';
    phone.server = 'refuses';
    await seconds(90);
    expect(isOffline()).toBe(true);

    // The gate stops watching in the background; offline retries must stop too.
    setAppState('background');
    stopWatching();
    phone.serverRequests = 0;
    await seconds(600);
    setLink(false);
    setLink(true);
    await seconds(60);
    expect(phone.serverRequests).toBe(0);

    phone.server = 'answers';
    setAppState('active');
    watchMaintenanceMode();
    await seconds(1);

    expect(isOffline()).toBe(false);
    expect(phone.serverRequests).toBe(1);
  });

  it('asks afresh on return to the app when a check from before still hangs', async () => {
    const { stopWatching, watchMaintenanceMode, maintenancePage } = await launch();
    phone.server = 'silent';
    // The regular check at 30 s gets no answer.
    await seconds(30);
    setAppState('background');
    stopWatching();
    await seconds(2);

    phone.server = 'answers';
    phone.serverReply = maintenance(true);
    setAppState('active');
    watchMaintenanceMode();
    await seconds(1);

    expect(maintenancePage()).toBe(true);
  });

  it.each([
    ['true', 'false', false],
    ['false', 'true', true],
  ])('does not let a cancelled maintenance check answer %s after a newer %s', async (older, _newer, page) => {
    phone.serverReply = maintenance(older === 'true');
    const { maintenancePage } = await launch();
    phone.lateReplies = true;
    phone.responseMs = 5_000;
    // The regular check at 30 s is still waiting when the link drops.
    await seconds(30);
    setLink(false);
    await seconds(0.5);

    phone.responseMs = 100;
    phone.serverReply = maintenance(page);
    setLink(true);
    await seconds(1);
    expect(maintenancePage()).toBe(page);

    await seconds(10);
    expect(maintenancePage()).toBe(page);
  });
});
