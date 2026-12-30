import { QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import { act, createElement, useLayoutEffect, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { queryClient } from '@/lib/query-client';
import type { UserNotification } from '@/types/database';
import { notificationsQueries } from './api/notifications';
import { notificationsActions, useNotificationsLive, useUnreadNotificationsCount } from './notifications-store';
import { NotificationsSheet } from './NotificationsSheet';
import type { NotificationRealtimePayload } from './unreadCount';

const native = vi.hoisted(() => ({
  app: new Set<(state: string) => void>(),
  network: (_state: { isConnected: boolean; isInternetReachable: boolean }) => {},
  userId: null as string | null,
  children: ({ children }: { children: ReactNode }) => children,
  pressable: vi.fn((_props: { accessibilityLabel?: string; onPress: () => void }) => null),
  close: vi.fn<(after: () => void) => void>(),
  push: vi.fn(),
}));
vi.mock('react-native', () => ({
  Pressable: native.pressable,
  RefreshControl: () => null,
  ScrollView: native.children,
  View: native.children,
  useWindowDimensions: () => ({ width: 390 }),
  AppState: {
    currentState: 'active',
    addEventListener(_: string, listener: (state: string) => void) {
      native.app.add(listener);
      return { remove: () => native.app.delete(listener) };
    },
  },
}));
vi.mock('@react-native-community/netinfo', () => ({
  default: {
    addEventListener: (listener: typeof native.network) => {
      native.network = listener;
    },
  },
}));
vi.mock('expo-router', () => ({
  router: { push: native.push },
  useIsFocused: () => true,
  useRoute: () => ({ key: 'sheet' }),
}));
vi.mock('lucide-react-native', () => ({ VolumeX: () => null, Volume2: () => null }));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0 }) }));
vi.mock('@/lib/preferences', () => ({ usePreferences: () => true }));
vi.mock('@/lib/haptics', () => ({ haptics: {} }));
vi.mock('@/theme', () => ({ createStyles: () => () => ({}), useTheme: () => ({ colors: {} }) }));
vi.mock('@/ui', () => ({ OverlayScreen: native.children, Text: () => null, useOverlayClose: () => native.close }));
vi.mock('@/lib/env', () => ({ env: {} }));
vi.mock('@/lib/storage', () => ({ kv: {} }));
vi.mock('@/lib/toast', () => ({ toast: {} }));
vi.mock('@/features/auth/auth-store', () => ({
  authActions: {},
  useUserId: () => native.userId,
  useAuthStore: { getState: () => ({ user: native.userId ? { id: native.userId } : null }) },
}));
vi.mock('./sound', () => ({ getNotificationsSoundMuted: () => true }));

const rpc = {
  get_user_notifications: vi.fn<(args: { p_user_id: string }) => Promise<UserNotification[]>>(),
  get_unread_notifications_count: vi.fn<(args: { p_user_id: string }) => Promise<number>>(),
  mark_all_notifications_read: vi.fn<(args: { p_user_id: string }) => Promise<number>>(),
  mark_notification_read: vi.fn<(args: { p_user_id: string }) => Promise<boolean>>(),
};
let event: (payload: NotificationRealtimePayload) => void;
let status: (value: string) => void;
vi.mock('@/lib/supabase', () => ({
  supabase: {
    rpc: async (name: keyof typeof rpc, args: { p_user_id: string }) => ({ data: await rpc[name](args) }),
    channel: () => ({
      on(_: string, _filter: unknown, handler: typeof event) {
        event = handler;
        return this;
      },
      subscribe(handler: typeof status) {
        status = handler;
        return this;
      },
    }),
    removeChannel: vi.fn(),
  },
}));

function notification(userId: string): UserNotification {
  return {
    id: 'first',
    user_id: userId,
    actor_user_id: null,
    actor_username: null,
    type: 'mention_post',
    title: 'A',
    body: null,
    link_path: null,
    metadata: {},
    is_read: false,
    read_at: null,
    created_at: '2026-01-01T00:00:00Z',
  };
}

let first: UserNotification;
let read: UserNotification;
let incoming: UserNotification;

// The component returns null. Only the React lifecycle and external store subscriptions run in Node.
interface Root {
  render: (element: ReactElement) => void;
  unmount: () => void;
}
const { createRoot } = await vi.importActual<{ createRoot: (host: EventTarget) => Root }>('react-dom/client');
let root: Root;
let badge: number;
let viewer: string;
const onBadge = vi.fn<(userId: string, count: number) => void>();
function Bell({ userId }: { userId: string }) {
  useNotificationsLive(userId);
  const count = useUnreadNotificationsCount(userId);
  useLayoutEffect(() => {
    badge = count;
    onBadge(userId, count);
  }, [userId, count]);
  return null;
}

function observeList(userId: string) {
  return new QueryObserver(queryClient, notificationsQueries.list(userId));
}
let list: ReturnType<typeof observeList>;
let closeList: () => void;
async function openSheet(userId: string) {
  list = observeList(userId);
  closeList = list.subscribe(() => {});
  await act(() => root.render(createElement(Bell, { userId })));
  await act(() => status('SUBSCRIBED'));
}

function snapshot() {
  const rows = list.getCurrentResult().data ?? [];
  return { badge, ids: rows.map((row) => row.id), unread: rows.filter((row) => !row.is_read).map((row) => row.id) };
}

async function renderPanel(userId: string) {
  native.userId = userId;
  await act(() =>
    root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(NotificationsSheet))),
  );
}

async function notificationPress(linkPath: string | null = '/social?itemType=post&itemId=post-a') {
  const rows = [{ ...first, link_path: linkPath }];
  rpc.get_user_notifications.mockResolvedValue(rows);
  queryClient.setQueryData(notificationsQueries.list(viewer).queryKey, rows);
  await renderPanel(viewer);
  const row = native.pressable.mock.calls.find(([props]) => props.accessibilityLabel?.startsWith('A,'));
  if (!row) throw new Error('Missing notification button');
  return row[0].onPress;
}

describe('notification bell and open sheet', () => {
  beforeEach(async ({ task }) => {
    viewer = task.id;
    first = notification(viewer);
    read = { ...first, is_read: true };
    incoming = { ...first, id: 'second', title: 'B', created_at: '2026-01-02T00:00:00Z' };
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('window', { HTMLIFrameElement: class {} });
    const ownerDocument = Object.assign(new EventTarget(), { defaultView: window });
    root = createRoot(Object.assign(new EventTarget(), { nodeType: 1, tagName: 'DIV', ownerDocument }));
    rpc.get_user_notifications.mockResolvedValue([first]);
    rpc.get_unread_notifications_count.mockResolvedValue(1);
    queryClient.mount();
    await openSheet(viewer);
  });

  afterEach(async () => {
    await act(() => root.unmount());
    closeList();
    queryClient.unmount();
    queryClient.clear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  });

  it('ignores a delayed press on a notification from the previous profile', async () => {
    const press = await notificationPress();
    rpc.get_user_notifications.mockResolvedValue([]);
    await renderPanel('other');
    await act(() => press());
    expect(rpc.mark_notification_read).not.toHaveBeenCalled();
    expect(native.close).not.toHaveBeenCalled();
  });

  it('does not navigate on a different profile after the sheet finishes closing', async () => {
    const press = await notificationPress();
    await act(() => press());
    rpc.get_user_notifications.mockResolvedValue([]);
    await renderPanel('other');
    native.close.mock.calls[0][0]();
    expect(native.push).not.toHaveBeenCalled();
  });

  it.each(['succeeds', 'fails'])('opens the current profile destination once when marking it read %s', async (outcome) => {
    if (outcome === 'fails') rpc.mark_notification_read.mockRejectedValue(new Error('Read failed'));
    else {
      rpc.mark_notification_read.mockResolvedValue(true);
      rpc.get_unread_notifications_count.mockResolvedValue(0);
    }
    const press = await notificationPress();
    if (outcome === 'succeeds') rpc.get_user_notifications.mockResolvedValue([read]);
    await act(() => press());
    expect(native.push).not.toHaveBeenCalled();
    native.close.mock.calls[0][0]();
    expect(native.push.mock.calls).toEqual([['/social/post/post-a']]);
    expect(rpc.mark_notification_read).toHaveBeenCalledWith({ p_user_id: viewer, p_notification_id: 'first' });
  });

  it('keeps the existing fallback if the destination link is absent', async () => {
    const press = await notificationPress(null);
    await act(() => press());
    native.close.mock.calls[0][0]();
    expect(native.push.mock.calls).toEqual([['/social']]);
  });

  it('counts a row in the startup snapshot only once when its INSERT also arrives', async () => {
    await act(() => event({ eventType: 'INSERT', new: first }));
    await act(() => event({ eventType: 'INSERT', new: first }));
    expect(snapshot()).toEqual({ badge: 1, ids: ['first'], unread: ['first'] });
  });

  it.each([0, 1])('keeps the startup count of %i on an INSERT replay with only the bell mounted', async (unread) => {
    closeList();
    queryClient.clear();
    rpc.get_user_notifications.mockClear();
    rpc.get_unread_notifications_count.mockResolvedValue(unread);
    await act(() => status('SUBSCRIBED'));
    await act(() => event({ eventType: 'INSERT', new: first }));
    expect(badge).toBe(unread);
    expect(rpc.get_user_notifications).not.toHaveBeenCalled();
  });

  it('does not resurrect a confirmed read when the original INSERT is replayed', async () => {
    rpc.mark_notification_read.mockResolvedValue(true);
    rpc.get_user_notifications.mockResolvedValue([read]);
    rpc.get_unread_notifications_count.mockResolvedValue(0);
    await act(() => notificationsActions.markRead(viewer, first));
    await act(() => event({ eventType: 'INSERT', new: first }));
    expect(snapshot()).toEqual({ badge: 0, ids: ['first'], unread: [] });
  });

  it('recovers a new delivery after the bell could not verify it during an outage', async () => {
    closeList();
    queryClient.clear();
    rpc.get_user_notifications.mockClear();
    rpc.get_unread_notifications_count.mockRejectedValueOnce(new Error('offline'));
    await act(() => event({ eventType: 'INSERT', new: incoming }));
    await act(() => native.network({ isConnected: false, isInternetReachable: false }));
    rpc.get_unread_notifications_count.mockResolvedValue(2);
    await act(() => native.network({ isConnected: true, isInternetReachable: true }));
    await act(() => status('SUBSCRIBED'));
    await act(() => event({ eventType: 'INSERT', new: incoming }));
    expect(badge).toBe(2);
    expect(rpc.get_user_notifications).not.toHaveBeenCalled();
  });

  it.each([1, 2])('verifies a delivery once more without reconnecting when the server has %i unread', async (total) => {
    closeList();
    queryClient.clear();
    vi.useFakeTimers();
    rpc.get_user_notifications.mockClear();
    rpc.get_unread_notifications_count.mockClear().mockRejectedValueOnce(new Error('503')).mockResolvedValue(total);
    await act(() => event({ eventType: 'INSERT', new: total === 1 ? first : incoming }));
    expect(badge).toBe(1);
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(badge).toBe(total);
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(rpc.get_unread_notifications_count).toHaveBeenCalledTimes(2);
    expect(rpc.get_user_notifications).not.toHaveBeenCalled();
  });

  it('uses the next complete server list after the retry fails, ignoring local cache writes', async () => {
    closeList();
    queryClient.clear();
    vi.useFakeTimers();
    rpc.get_unread_notifications_count.mockClear().mockRejectedValue(new Error('503'));
    await act(() => event({ eventType: 'INSERT', new: incoming }));
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(badge).toBe(1);
    expect(rpc.get_unread_notifications_count).toHaveBeenCalledTimes(2);
    await act(() => {
      queryClient.setQueryData(notificationsQueries.list(viewer).queryKey, [read]);
    });
    expect(badge).toBe(1);
    rpc.get_user_notifications.mockResolvedValue([incoming, first]);
    list = observeList(viewer);
    await act(() => {
      closeList = list.subscribe(() => {});
    });
    expect(snapshot()).toEqual({ badge: 2, ids: ['second', 'first'], unread: ['second', 'first'] });
    expect(rpc.get_unread_notifications_count).toHaveBeenCalledTimes(2);
  });

  it('recounts on pull to refresh after a failed delivery check with a full page', async () => {
    const page = Array.from({ length: 20 }, (_, i) => ({ ...first, id: String(i) }));
    rpc.get_user_notifications.mockResolvedValue(page);
    rpc.get_unread_notifications_count.mockResolvedValue(25);
    await act(() => status('SUBSCRIBED'));
    vi.useFakeTimers();
    rpc.get_user_notifications.mockResolvedValue([incoming, ...page.slice(0, 19)]);
    rpc.get_unread_notifications_count.mockRejectedValue(new Error('503'));
    await act(() => event({ eventType: 'INSERT', new: incoming }));
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(badge).toBe(25);
    rpc.get_unread_notifications_count.mockClear().mockResolvedValue(26);
    await act(async () => {
      await list.refetch();
    });
    expect(badge).toBe(26);
    await act(async () => {
      await list.refetch();
    });
    expect(rpc.get_unread_notifications_count).toHaveBeenCalledTimes(1);
  });

  it('checks a read event against the server after a delivery could not be counted', async () => {
    closeList();
    queryClient.clear();
    vi.useFakeTimers();
    rpc.get_unread_notifications_count.mockRejectedValue(new Error('503'));
    await act(() => event({ eventType: 'INSERT', new: incoming }));
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    rpc.get_unread_notifications_count.mockResolvedValue(1);
    await act(() => event({ eventType: 'UPDATE', old: first, new: read }));
    expect(badge).toBe(1);
    await act(() => event({ eventType: 'UPDATE', old: first, new: read }));
    expect(badge).toBe(1);
  });

  it('does not replace a slow resubscription count with a second request from the same full page', async () => {
    const page = Array.from({ length: 20 }, (_, i) => ({ ...incoming, id: String(i) }));
    rpc.get_user_notifications.mockResolvedValue(page);
    rpc.get_unread_notifications_count.mockRejectedValue(new Error('503'));
    await act(() => event({ eventType: 'INSERT', new: incoming }));
    const slow = Promise.withResolvers<number>();
    rpc.get_unread_notifications_count.mockClear().mockReturnValueOnce(slow.promise);
    await act(() => status('SUBSCRIBED'));
    await act(() => slow.resolve(25));
    expect(badge).toBe(25);
    expect(rpc.get_unread_notifications_count).toHaveBeenCalledTimes(1);
  });

  it('recounts on resubscription without waiting for a slow list', async () => {
    const page = Array.from({ length: 20 }, (_, i) => ({ ...incoming, id: String(i) }));
    rpc.get_user_notifications.mockResolvedValue(page);
    rpc.get_unread_notifications_count.mockRejectedValue(new Error('503'));
    vi.useFakeTimers();
    await act(() => event({ eventType: 'INSERT', new: incoming }));
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(badge).toBe(1);
    rpc.get_user_notifications.mockReturnValue(new Promise(() => {}));
    rpc.get_unread_notifications_count.mockClear().mockResolvedValueOnce(25);
    await act(() => status('SUBSCRIBED'));
    expect(badge).toBe(25);

    await act(() => event({ eventType: 'UPDATE', old: incoming, new: { ...incoming, is_read: true } }));
    expect(badge).toBe(24);
    expect(rpc.get_unread_notifications_count).toHaveBeenCalledTimes(1);
  });

  it('retries the count once when resubscribing after a failed delivery check fails again', async () => {
    closeList();
    queryClient.clear();
    vi.useFakeTimers();
    rpc.get_unread_notifications_count.mockClear().mockRejectedValue(new Error('503'));
    await act(() => event({ eventType: 'INSERT', new: incoming }));
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    await act(() => status('SUBSCRIBED'));
    expect(rpc.get_unread_notifications_count).toHaveBeenCalledTimes(3);
    rpc.get_unread_notifications_count.mockResolvedValue(2);
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(badge).toBe(2);
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(rpc.get_unread_notifications_count).toHaveBeenCalledTimes(4);
  });

  it('retries when a read elsewhere restarts a delivery check that then fails', async () => {
    closeList();
    queryClient.clear();
    vi.useFakeTimers();
    const slow = Promise.withResolvers<number>();
    rpc.get_unread_notifications_count
      .mockClear()
      .mockReturnValueOnce(slow.promise)
      .mockRejectedValueOnce(new Error('503'))
      .mockResolvedValue(1);
    await act(() => event({ eventType: 'INSERT', new: incoming }));
    await act(() => event({ eventType: 'UPDATE', old: first, new: read }));
    await act(() => slow.resolve(2));
    expect(badge).toBe(0);
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(badge).toBe(1);
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(rpc.get_unread_notifications_count).toHaveBeenCalledTimes(3);
  });

  it('drops the scheduled delivery check when a new profile takes over', async () => {
    vi.useFakeTimers();
    closeList();
    queryClient.clear();
    rpc.get_unread_notifications_count.mockRejectedValueOnce(new Error('503'));
    await act(() => event({ eventType: 'INSERT', new: incoming }));
    rpc.get_unread_notifications_count.mockClear().mockResolvedValue(3);
    await act(() => root.render(createElement(Bell, { userId: 'other' })));
    await act(() => status('SUBSCRIBED'));
    rpc.get_unread_notifications_count.mockClear();
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(rpc.get_unread_notifications_count).not.toHaveBeenCalled();
    expect(badge).toBe(3);
  });

  it('counts a genuinely new arrival if the list has already received it before realtime', async () => {
    rpc.get_user_notifications.mockResolvedValue([incoming, first]);
    rpc.get_unread_notifications_count.mockResolvedValue(2);
    await list.refetch();
    await act(() => event({ eventType: 'INSERT', new: incoming }));
    expect(snapshot()).toEqual({ badge: 2, ids: ['second', 'first'], unread: ['second', 'first'] });
  });

  it('does not add an INSERT again when only the recovery count already includes it', async () => {
    rpc.get_unread_notifications_count.mockResolvedValue(2);
    await act(() => status('SUBSCRIBED'));
    expect(snapshot()).toEqual({ badge: 2, ids: ['first'], unread: ['first'] });
    rpc.get_user_notifications.mockResolvedValue([incoming, first]);
    await act(() => event({ eventType: 'INSERT', new: incoming }));
    expect(snapshot()).toEqual({ badge: 2, ids: ['second', 'first'], unread: ['second', 'first'] });
  });

  it('keeps the incoming unread count if it replaces a pending read with the sheet closed', async () => {
    const ack = Promise.withResolvers<boolean>();
    rpc.mark_notification_read.mockReturnValue(ack.promise);
    const saving = notificationsActions.markRead(viewer, first);
    closeList();
    queryClient.clear();
    rpc.get_unread_notifications_count.mockResolvedValue(1);
    await act(() => event({ eventType: 'INSERT', new: incoming }));
    await act(async () => {
      ack.resolve(true);
      await saving;
    });
    expect(badge).toBe(1);
  });

  it('does not count a replay already included beyond the newest 20 rows', async () => {
    const page = Array.from({ length: 20 }, (_, i) => ({ ...incoming, id: String(i) }));
    rpc.get_user_notifications.mockResolvedValue(page);
    rpc.get_unread_notifications_count.mockResolvedValue(21);
    await act(() => status('SUBSCRIBED'));
    await act(() => event({ eventType: 'INSERT', new: first }));
    expect(badge).toBe(21);
    expect(list.getCurrentResult().data).toHaveLength(20);
  });

  it.each(['open', 'closed'])('counts a replay after background once with the sheet %s', async (sheet) => {
    if (sheet === 'closed') {
      closeList();
      queryClient.clear();
      rpc.get_user_notifications.mockClear();
    }
    rpc.get_user_notifications.mockResolvedValue([incoming, first]);
    rpc.get_unread_notifications_count.mockResolvedValue(2);
    await act(() => event({ eventType: 'INSERT', new: incoming }));
    expect(badge).toBe(2);
    await act(() => native.app.forEach((handler) => handler('background')));
    await act(() => native.app.forEach((handler) => handler('active')));
    await act(() => status('SUBSCRIBED'));
    await act(() => event({ eventType: 'INSERT', new: incoming }));
    expect(badge).toBe(2);
    if (sheet === 'closed') expect(rpc.get_user_notifications).not.toHaveBeenCalled();
    else expect(snapshot().unread).toEqual(['second', 'first']);
  });

  it('keeps both rows unread when a read fails after a newer delivery', async () => {
    const ack = Promise.withResolvers<boolean>();
    rpc.mark_notification_read.mockReturnValue(ack.promise);
    const saving = notificationsActions.markRead(viewer, first);
    rpc.get_user_notifications.mockResolvedValue([incoming, first]);
    rpc.get_unread_notifications_count.mockResolvedValue(2);
    await act(() => event({ eventType: 'INSERT', new: incoming }));
    await act(async () => {
      ack.reject(new Error('Read failed'));
      await saving;
    });
    expect(snapshot()).toEqual({ badge: 2, ids: ['second', 'first'], unread: ['second', 'first'] });
  });

  it('keeps an unread delivery between the bulk update and its acknowledgement', async () => {
    const ack = Promise.withResolvers<number>();
    rpc.mark_all_notifications_read.mockReturnValue(ack.promise);
    const saving = notificationsActions.markAllRead(viewer);
    rpc.get_user_notifications.mockResolvedValue([incoming, read]);
    rpc.get_unread_notifications_count.mockResolvedValue(1);
    await act(() => event({ eventType: 'INSERT', new: incoming }));
    expect(snapshot().unread).toEqual(['second']);
    await act(async () => {
      ack.resolve(1);
      await saving;
    });
    expect(snapshot()).toEqual({ badge: 1, ids: ['second', 'first'], unread: ['second'] });
    await act(() => event({ eventType: 'UPDATE', old: first, new: read }));
    expect(badge).toBe(1);
  });

  it.each(['before', 'after'])('protects deliveries %s bulk acknowledgement from echoes beyond page one', async (when) => {
    const page = Array.from({ length: 20 }, (_, i) => ({ ...first, id: String(i) }));
    rpc.get_user_notifications.mockResolvedValue(page);
    rpc.get_unread_notifications_count.mockResolvedValue(21);
    await act(() => status('SUBSCRIBED'));
    expect(badge).toBe(21);
    const ack = Promise.withResolvers<number>();
    rpc.mark_all_notifications_read.mockReturnValue(ack.promise);
    const saving = notificationsActions.markAllRead(viewer);
    const marked = page.map((item) => ({ ...item, is_read: true }));
    rpc.get_user_notifications.mockResolvedValue(marked);
    rpc.get_unread_notifications_count.mockResolvedValue(0);
    const deliver = () => {
      rpc.get_user_notifications.mockResolvedValue([incoming, ...marked.slice(0, 19)]);
      rpc.get_unread_notifications_count.mockResolvedValue(1);
      return act(() => event({ eventType: 'INSERT', new: incoming }));
    };
    if (when === 'before') await deliver();
    await act(async () => {
      ack.resolve(21);
      await saving;
    });
    if (when === 'after') await deliver();
    await act(() => event({ eventType: 'UPDATE', old: first, new: read }));
    expect(badge).toBe(1);
    expect(list.getCurrentResult().data?.[0]).toEqual(incoming);
  });

  it('replaces an unfinished first list when a delivery arrives', async () => {
    closeList();
    queryClient.clear();
    const late = Promise.withResolvers<UserNotification[]>();
    rpc.get_user_notifications.mockReturnValueOnce(late.promise).mockResolvedValue([incoming, first]);
    list = observeList(viewer);
    closeList = list.subscribe(() => {});
    await act(() => event({ eventType: 'INSERT', new: incoming }));
    await act(() => late.resolve([first]));
    expect(snapshot()).toEqual({ badge: 2, ids: ['second', 'first'], unread: ['second', 'first'] });
  });

  it.each(['one', 'all'])('discards a list started before marking %s read', async (mode) => {
    const late = Promise.withResolvers<UserNotification[]>();
    rpc.get_user_notifications.mockReturnValueOnce(late.promise).mockResolvedValue([read]);
    const refreshing = list.refetch();
    rpc.mark_notification_read.mockResolvedValue(true);
    rpc.mark_all_notifications_read.mockResolvedValue(1);
    rpc.get_unread_notifications_count.mockResolvedValue(0);
    await act(() =>
      mode === 'one' ? notificationsActions.markRead(viewer, first) : notificationsActions.markAllRead(viewer),
    );
    late.resolve([first]);
    await refreshing;
    expect(snapshot()).toEqual({ badge: 0, ids: ['first'], unread: [] });
  });

  it('hides the previous badge on the first render of another profile, before effects run', async () => {
    expect(badge).toBe(1);
    onBadge.mockClear();
    rpc.get_unread_notifications_count.mockResolvedValue(3);
    await act(() => root.render(createElement(Bell, { userId: 'other' })));
    expect(onBadge.mock.calls).toEqual([
      ['other', 0],
      ['other', 3],
    ]);
  });

  it.each(['one', 'all'])('ignores a late %s acknowledgement after switching profiles', async (mode) => {
    const ack = Promise.withResolvers<void>();
    rpc.mark_notification_read.mockReturnValue(ack.promise.then(() => true));
    rpc.mark_all_notifications_read.mockReturnValue(ack.promise.then(() => 1));
    const saving = mode === 'one' ? notificationsActions.markRead(viewer, first) : notificationsActions.markAllRead(viewer);
    closeList();
    rpc.get_unread_notifications_count.mockResolvedValue(3);
    rpc.get_user_notifications.mockResolvedValue(['a', 'b', 'c'].map((id) => ({ ...notification('other'), id })));
    await openSheet('other');
    expect(badge).toBe(3);
    await act(async () => {
      ack.resolve();
      await saving;
    });
    expect(snapshot()).toEqual({ badge: 3, ids: ['a', 'b', 'c'], unread: ['a', 'b', 'c'] });
  });

  it('keeps unread state after rejected writes', async () => {
    rpc.mark_notification_read.mockRejectedValue(new Error('offline'));
    rpc.mark_all_notifications_read.mockRejectedValue(new Error('offline'));
    await act(() => notificationsActions.markRead(viewer, first));
    await act(() => notificationsActions.markAllRead(viewer));
    expect(rpc.mark_notification_read).toHaveBeenCalledWith({ p_user_id: viewer, p_notification_id: 'first' });
    expect(rpc.mark_all_notifications_read).toHaveBeenCalledWith({ p_user_id: viewer });
    expect(snapshot()).toEqual({ badge: 1, ids: ['first'], unread: ['first'] });
  });

  it('does not mark a row read when the RPC returns false', async () => {
    rpc.mark_notification_read.mockResolvedValue(false);
    await act(() => notificationsActions.markRead(viewer, first));
    expect(snapshot()).toEqual({ badge: 1, ids: ['first'], unread: ['first'] });
  });

  it('does not undo a delivery with a late count from subscription', async () => {
    const late = Promise.withResolvers<number>();
    rpc.get_unread_notifications_count.mockReturnValueOnce(late.promise).mockResolvedValue(2);
    await act(() => status('SUBSCRIBED'));
    rpc.get_user_notifications.mockResolvedValue([incoming, first]);
    await act(() => event({ eventType: 'INSERT', new: incoming }));
    await act(() => late.resolve(1));
    expect(snapshot()).toEqual({ badge: 2, ids: ['second', 'first'], unread: ['second', 'first'] });
  });

  it('does not subtract a read already reflected in a resubscription during navigation', async () => {
    const ack = Promise.withResolvers<boolean>();
    rpc.mark_notification_read.mockReturnValue(ack.promise);
    const saving = notificationsActions.markRead(viewer, first);
    rpc.get_user_notifications.mockResolvedValue([incoming, read]);
    await act(() => status('SUBSCRIBED'));
    await act(async () => {
      ack.resolve(true);
      await saving;
    });
    await act(() => event({ eventType: 'UPDATE', old: first, new: read }));
    expect(snapshot()).toEqual({ badge: 1, ids: ['second', 'first'], unread: ['second'] });
  });

  it('forgets old delivery ids when reconnect finds the same total but different unread rows', async () => {
    await act(() => event({ eventType: 'INSERT', new: incoming }));
    const replacement = { ...incoming, id: 'third' };
    rpc.get_user_notifications.mockResolvedValue([replacement, first]);
    rpc.get_unread_notifications_count.mockResolvedValue(2);
    await act(() => status('SUBSCRIBED'));
    rpc.mark_notification_read.mockResolvedValue(true);
    rpc.get_user_notifications.mockResolvedValue([replacement, read]);
    rpc.get_unread_notifications_count.mockResolvedValue(1);
    await act(() => notificationsActions.markRead(viewer, first));
    rpc.get_user_notifications.mockResolvedValue([{ ...replacement, is_read: true }, read]);
    rpc.get_unread_notifications_count.mockResolvedValue(0);
    await act(() => notificationsActions.markRead(viewer, replacement));
    expect(badge).toBe(0);
  });

  it.each(['background', 'offline', 'resubscribe'])('catches up the still mounted sheet after %s', async (gap) => {
    vi.useFakeTimers();
    function connected(online: boolean) {
      if (gap === 'background') native.app.forEach((handler) => handler(online ? 'active' : 'background'));
      if (gap === 'offline') native.network({ isConnected: online, isInternetReachable: online });
    }
    await act(() => connected(false));
    rpc.get_user_notifications.mockResolvedValue([incoming, first]);
    rpc.get_unread_notifications_count.mockResolvedValue(2);
    await act(() => connected(true));
    await act(async () => {
      if (gap === 'resubscribe') status('SUBSCRIBED');
      else await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(snapshot()).toEqual({ badge: 2, ids: ['second', 'first'], unread: ['second', 'first'] });
  });
});
