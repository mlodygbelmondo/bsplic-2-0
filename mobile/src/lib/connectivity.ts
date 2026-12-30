import NetInfo from '@react-native-community/netinfo';
import { AppState } from 'react-native';
import { create } from 'zustand';

import { env } from './env';
import { toast } from './toast';

const useConnectivityStore = create<{ offline: boolean }>(() => ({ offline: false }));

function setOffline(offline: boolean) {
  if (offline !== useConnectivityStore.getState().offline) useConnectivityStore.setState({ offline });
}

/** The maintenance flag, on our own host. */
export const SERVER_STATUS_URL = `${env.webUrl}/api/maintenance`;
const SERVER_TIMEOUT_MS = 8_000;
const SERVER_RETRY_MS = 5_000;

/** The parts of a `Response` its readers need; the body can be read more than once. */
interface ServerReply {
  ok: boolean;
  json: () => Promise<unknown>;
}

let serverRequest: { reply: Promise<ServerReply>; cancel: () => void } | null = null;
let serverCheckTimer: ReturnType<typeof setTimeout> | undefined;
/** The device has a link but NetInfo's probe does not confirm it: our server's answer decides. */
let serverDecides = false;
/** NetInfo's "reachable" comes from a probe answered after the link was lost. */
let probeOutdated = false;

/**
 * Reads the maintenance status. Everyone asking at the same time shares one
 * request: `MaintenanceGate` (on launch, on return to the app, every 30 s and on
 * reconnect) and the connection check below, which also learns from every reply.
 */
export function fetchServerStatus(): Promise<ServerReply> {
  if (serverRequest) return serverRequest.reply;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), SERVER_TIMEOUT_MS);
  // An answer already on its way may still arrive after a cancel; nobody may read it over a newer one.
  const cancelled = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener('abort', () => reject(new Error('Server status check cancelled')));
  });
  const answer = fetch(SERVER_STATUS_URL, {
    cache: 'no-store',
    headers: { Accept: 'application/json' },
    signal: controller.signal,
  }).then(async (response): Promise<ServerReply> => {
    const body = await response.text();
    return { ok: response.ok, json: async () => JSON.parse(body) };
  });
  const reply = Promise.race([answer, cancelled]);
  const request = { reply, cancel: () => controller.abort() };
  serverRequest = request;

  void reply
    .then(isOurStatus)
    .catch(() => false)
    .then((answered) => {
      clearTimeout(timeout);
      // Cancelled: it says nothing about the current link.
      if (serverRequest !== request || !serverDecides) return;
      clearTimeout(serverCheckTimer);
      // Still the shared request here, so a reconnect listener reads this reply instead of asking again.
      setOffline(!answered);
      if (!answered) checkServer(SERVER_RETRY_MS);
    })
    .finally(() => {
      if (serverRequest === request) serverRequest = null;
    });
  return reply;
}

/** A Wi-Fi login page may answer any request with a success; only our own status counts. */
async function isOurStatus(reply: ServerReply): Promise<boolean> {
  if (!reply.ok) return false;
  const status = (await reply.json()) as { maintenanceMode?: unknown } | null;
  return typeof status?.maintenanceMode === 'boolean';
}

/** In the background nothing is sent: `MaintenanceGate` asks as soon as the app returns. */
function checkServer(delayMs = 0) {
  clearTimeout(serverCheckTimer);
  serverCheckTimer = setTimeout(() => {
    if (AppState.currentState !== 'background') void fetchServerStatus();
  }, delayMs);
}

function cancelServerCheck() {
  clearTimeout(serverCheckTimer);
  serverRequest?.cancel();
  serverRequest = null;
}

AppState.addEventListener('change', (state) => {
  if (state === 'background') cancelServerCheck();
});

/**
 * Offline when the device has no link, or has one but no internet. NetInfo tells
 * the latter from one request to a Google (iOS) or system (Android) host, which
 * may time out or be blocked while our servers answer; alone it would lock every
 * write, so when it fails our server decides. While iOS re-checks reachability
 * (`isInternetReachable` null), the last answer stands, so a re-check never looks
 * like a reconnect; after a lost connection our server is asked meanwhile, because
 * a blocked probe takes 15 s to time out.
 */
NetInfo.addEventListener(({ isConnected, isInternetReachable }) => {
  // A 30 s maintenance poll can start while there is no link. Discard it
  // before a new link is reported, but keep a probe already on the new link.
  if (isConnected && isOffline() && !serverDecides) cancelServerCheck();
  if (isConnected === false) {
    cancelServerCheck();
    serverDecides = false;
    // NetInfo would repeat this answer for the next link without checking it.
    probeOutdated = isInternetReachable === true;
    setOffline(true);
  } else if (isInternetReachable && !probeOutdated) {
    clearTimeout(serverCheckTimer);
    serverDecides = false;
    setOffline(false);
  } else if (isInternetReachable === false) {
    probeOutdated = false;
    if (serverDecides) return;
    serverDecides = true;
    // Not at once: when the link drops, NetInfo reports the failed probe just before the lost link.
    checkServer();
  } else if (isOffline()) {
    // A request sent over the previous link may hang.
    cancelServerCheck();
    serverDecides = true;
    checkServer();
  } else {
    serverDecides = false;
  }
});

/** True when the device is known to be offline (unknown counts as online). */
export function useIsOffline(): boolean {
  return useConnectivityStore((s) => s.offline);
}

/** Calls `listener` whenever the device goes offline or comes back. */
export function subscribeOffline(listener: (offline: boolean) => void): () => void {
  return useConnectivityStore.subscribe((state, previous) => {
    if (state.offline !== previous.offline) listener(state.offline);
  });
}

export function isOffline(): boolean {
  return useConnectivityStore.getState().offline;
}

/** The web `connection-status` toast for a lost connection; it stays until the connection returns. */
export function showOfflineToast() {
  toast.error('Brak połączenia z internetem', { id: 'connection-status', duration: Number.POSITIVE_INFINITY });
}

/**
 * Wraps a pull-to-refresh handler. Offline, queries pause and the refetch would
 * keep the spinner up until the connection returns, so the pull only shows the
 * connection toast (it may have been swiped away, or the app started offline).
 */
export function whenOnline(refresh: () => void): () => void {
  return () => {
    if (isOffline()) showOfflineToast();
    else refresh();
  };
}

/** Copy for disabled writes while offline. */
export const OFFLINE_WRITE_MESSAGE = 'Brak połączenia z internetem';
