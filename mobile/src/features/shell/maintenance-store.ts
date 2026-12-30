import { create } from 'zustand';

import { fetchServerStatus, SERVER_STATUS_URL, subscribeOffline } from '@/lib/connectivity';
import { kv } from '@/lib/storage';
import { createMaintenanceModeChecker, MAINTENANCE_CHECK_INTERVAL_MS } from './maintenance';

const checkMaintenanceMode = createMaintenanceModeChecker({
  endpoint: SERVER_STATUS_URL,
  // One request, with its own 8 s limit, answers both "is maintenance on" and "are we online".
  fetcher: fetchServerStatus,
});

/** Last answer, so a cold start only waits for the check when maintenance was on. */
export const LAST_STATE_KEY = 'bsplic.maintenance.active';

// Starts off: only a live answer turns the page on, so a failed check never locks anyone out.
export const useMaintenanceStore = create<{ active: boolean }>(() => ({ active: false }));

export async function refreshMaintenanceMode(reconnected = false) {
  const maintenanceMode = await checkMaintenanceMode(reconnected);
  // `null` = failed or overlapping check: keep the current state (fail open).
  if (maintenanceMode === null) return;
  kv.set(LAST_STATE_KEY, maintenanceMode);
  if (maintenanceMode !== useMaintenanceStore.getState().active) {
    useMaintenanceStore.setState({ active: maintenanceMode });
  }
}

/** Checks now, every 30 s and on reconnecting, until the returned function is called (app in the background). */
export function watchMaintenanceMode(): () => void {
  // On launch the gate's first check dedupes this one.
  void refreshMaintenanceMode();
  const intervalId = setInterval(() => void refreshMaintenanceMode(), MAINTENANCE_CHECK_INTERVAL_MS);
  const unsubscribe = subscribeOffline((offline) => {
    if (!offline) void refreshMaintenanceMode(true);
  });
  return () => {
    clearInterval(intervalId);
    unsubscribe();
  };
}
