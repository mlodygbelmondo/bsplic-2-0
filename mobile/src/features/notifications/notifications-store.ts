import { onlineManager } from '@tanstack/react-query';
import { useEffect, useId, useRef } from 'react';
import { create } from 'zustand';

import { authActions } from '@/features/auth/auth-store';
import { useScreenActive } from '@/lib/focus';
import { queryClient } from '@/lib/query-client';
import { useRealtimeChannel } from '@/lib/realtime';
import type { UserNotification } from '@/types/database';
import {
  fetchUnreadNotificationsCount,
  markAllNotificationsRead,
  markNotificationRead,
  NOTIFICATIONS_PAGE_SIZE,
  notificationsKeys,
} from './api/notifications';
import { getNotificationsSoundMuted, playNotificationSound } from './sound';
import {
  createUnreadCountState,
  reduceUnreadCountState,
  type NotificationRealtimePayload,
  type UnreadCountAction,
  type UnreadCountState,
} from './unreadCount';

/**
 * Unread count shared by every header bell (each focused screen renders its
 * own), plus the single realtime subscription they share. Web keeps the same
 * state inside `NotificationsBell`.
 */

interface NotificationsState {
  userId: string | null;
  unread: UnreadCountState;
  /** Request id of a failed delivery check, cleared by a fresh read or a profile change. */
  failedDelivery?: number;
  /** Instances that want the realtime channel; the first one owns it. */
  subscribers: string[];
  /** Bumped on every owner change so a new owner never reuses a channel that is still leaving. */
  channelGeneration: number;
}

const useNotificationsStore = create<NotificationsState>(() => ({
  userId: null,
  unread: createUnreadCountState(0),
  subscribers: [],
  channelGeneration: 0,
}));

const SUBSCRIBE_GRACE_MS = 3_000;
const DELIVERY_RETRY_MS = 500;
let countRequestId = 0;

function applyUnreadCountAction(action: UnreadCountAction) {
  useNotificationsStore.setState((state) => ({ unread: reduceUnreadCountState(state.unread, action) }));
}

/** `resume` recounts in place of a delivery check without waiting for the list. */
type ReconcileReason = 'recovery' | 'write' | 'delivery' | 'resume' | 'list';

async function reconcileUnreadCount(userId: string, reason: ReconcileReason = 'recovery') {
  const requestId = ++countRequestId;
  const { unread: before, failedDelivery } = useNotificationsStore.getState();
  let count: number | undefined;
  let unreadIds: Set<string> | undefined;
  try {
    if (reason === 'delivery') {
      // This request handles the refreshed list itself. Retire the previous listener first.
      if (failedDelivery) useNotificationsStore.setState({ failedDelivery: undefined });
      await refreshList(userId);
      if (requestId !== countRequestId) return;
    }
    // Only a short page gives the whole count, but even a full page identifies the newest unread rows.
    if (reason === 'delivery' || reason === 'list') {
      const list = queryClient.getQueryState<UserNotification[]>(notificationsKeys.list(userId));
      if (list?.data && !list.isInvalidated && list.fetchStatus === 'idle') {
        unreadIds = new Set(list.data.filter((row) => !row.is_read).map((row) => row.id));
        if (list.data.length < NOTIFICATIONS_PAGE_SIZE) count = unreadIds.size;
      }
    }
    count ??= await fetchUnreadNotificationsCount(userId);
  } catch {
    if ((reason === 'delivery' || reason === 'resume') && requestId === countRequestId) {
      useNotificationsStore.setState({ failedDelivery: requestId });
    }
    return;
  }
  const current = useNotificationsStore.getState();
  if (requestId !== countRequestId || current.userId !== userId) return;
  // The response may or may not include a change delivered while the request was in flight.
  if (before !== current.unread) {
    void reconcileUnreadCount(userId, reason === 'delivery' ? 'resume' : reason === 'list' ? 'recovery' : reason);
    return;
  }
  if (current.failedDelivery) useNotificationsStore.setState({ failedDelivery: undefined });
  if (reason !== 'write' || count !== before.count) {
    // After a gap even the same total can represent different rows. A matching
    // write confirmation, however, must preserve the ids of concurrent deliveries.
    applyUnreadCountAction({ type: 'reconcile', count, unreadIds });
  }
}

/** Resets the count when the signed-in user changes and loads it once. */
function ensureUser(userId: string) {
  if (useNotificationsStore.getState().userId === userId) return;
  countRequestId += 1;
  useNotificationsStore.setState({ userId, unread: createUnreadCountState(0), failedDelivery: undefined });
  void reconcileUnreadCount(userId);
}

function refreshList(userId: string, readIds?: ReadonlySet<string>) {
  const queryKey = notificationsKeys.list(userId);
  // Invalidation alone reuses an in-flight first load, which can predate the change.
  void queryClient.cancelQueries({ queryKey });
  if (readIds) {
    queryClient.setQueryData<UserNotification[]>(queryKey, (items) =>
      items?.map((item) => (readIds.has(item.id) ? { ...item, is_read: true } : item)),
    );
  }
  // Only an open sheet fetches the list. Otherwise it stays stale until the next open.
  return queryClient.invalidateQueries({ queryKey });
}

function catchUp(userId: string) {
  const { failedDelivery } = useNotificationsStore.getState();
  // Retire the previous listener first: the list loading alongside must not replace this count.
  if (failedDelivery) useNotificationsStore.setState({ failedDelivery: undefined });
  void reconcileUnreadCount(userId, failedDelivery ? 'resume' : 'recovery');
  void refreshList(userId);
}

function handleRealtimeEvent(userId: string, payload: NotificationRealtimePayload) {
  const current = useNotificationsStore.getState();
  if (current.userId !== userId) return;
  if (payload.eventType === 'INSERT' && !getNotificationsSoundMuted()) {
    playNotificationSound();
  }
  // A won coupon or a received transfer changed the balance in the header.
  if (payload.eventType === 'INSERT' && (payload.new?.type === 'coupon_won' || payload.new?.type === 'money_transfer')) {
    void authActions.refreshProfile();
  }
  if (payload.eventType === 'INSERT' && payload.new?.is_read === false && typeof payload.new.id === 'string') {
    const insertedId = payload.new.id;
    const { seenUnreadNotificationIds, countedDownNotificationIds } = current.unread;
    // A delayed INSERT may already be included (or read) in the startup or recovery snapshot.
    if (!seenUnreadNotificationIds.has(insertedId) && !countedDownNotificationIds.has(insertedId)) {
      void reconcileUnreadCount(userId, 'delivery');
    }
    return;
  }
  applyUnreadCountAction({ type: 'realtime', payload });
  // Keep the read id for its echoes, but a delta cannot repair a missed delivery.
  if (current.failedDelivery) void reconcileUnreadCount(userId, 'delivery');
  else void refreshList(userId);
}

export const notificationsActions = {
  /** Web `handleNotificationClick`: failures are silent, navigation happens regardless. */
  async markRead(userId: string, notification: UserNotification) {
    if (notification.is_read) return;
    const { unread } = useNotificationsStore.getState();
    try {
      if (!(await markNotificationRead(userId, notification.id))) return;
      const current = useNotificationsStore.getState();
      if (current.userId !== userId) return;
      applyUnreadCountAction({ type: 'mark-one-read', notificationId: notification.id, wasUnread: true });
      void refreshList(userId, new Set([notification.id]));
      // Navigation can resubscribe and count the read before the write returns.
      if (current.unread !== unread) void reconcileUnreadCount(userId, 'write');
    } catch {
      // non-blocking
    }
  },

  /** Web `handleMarkAllRead`: silent on failure, UI left unchanged. */
  async markAllRead(userId: string) {
    const { unread } = useNotificationsStore.getState();
    if (unread.count <= 0) return;
    const items = queryClient.getQueryData<UserNotification[]>(notificationsKeys.list(userId));
    const readIds = new Set(unread.seenUnreadNotificationIds);
    for (const item of items ?? []) {
      if (!item.is_read) readIds.add(item.id);
    }
    try {
      const affected = await markAllNotificationsRead(userId);
      const current = useNotificationsStore.getState();
      if (current.userId !== userId) return;
      const changed = current.unread !== unread || queryClient.getQueryData(notificationsKeys.list(userId)) !== items;
      if (affected > 0) applyUnreadCountAction({ type: 'mark-all-read', readIds });
      void refreshList(userId, affected > 0 ? readIds : undefined);
      if (changed || affected !== unread.count) void reconcileUnreadCount(userId, 'write');
    } catch {
      // non-blocking
    }
  },
};

export const useUnreadNotificationsCount = (userId: string | null) =>
  useNotificationsStore((s) => (s.userId === userId ? s.unread.count : 0));

function addSubscriber(id: string) {
  useNotificationsStore.setState((state) => {
    if (state.subscribers.includes(id)) return state;
    const subscribers = [...state.subscribers, id];
    return {
      subscribers,
      channelGeneration: state.subscribers.length === 0 ? state.channelGeneration + 1 : state.channelGeneration,
    };
  });
}

function removeSubscriber(id: string) {
  useNotificationsStore.setState((state) => {
    if (!state.subscribers.includes(id)) return state;
    const wasOwner = state.subscribers[0] === id;
    const subscribers = state.subscribers.filter((entry) => entry !== id);
    return {
      subscribers,
      channelGeneration: wasOwner && subscribers.length > 0 ? state.channelGeneration + 1 : state.channelGeneration,
    };
  });
}

/**
 * Keeps the unread count live while the calling screen is focused. Every
 * bell (and the notifications sheet) calls it; only one instance at a time
 * opens the `notifications-<userId>` channel, so stacking screens never
 * opens a second subscription.
 */
export function useNotificationsLive(userId: string | null) {
  const instanceId = useId();
  const active = useScreenActive();
  const wantsChannel = active && userId !== null;

  useEffect(() => {
    if (userId) ensureUser(userId);
  }, [userId]);

  useEffect(() => {
    if (!wantsChannel) return;
    addSubscriber(instanceId);
    return () => removeSubscriber(instanceId);
  }, [wantsChannel, instanceId]);

  const channelName = useNotificationsStore((s) =>
    userId && s.subscribers[0] === instanceId ? `notifications-${userId}-${s.channelGeneration}` : null,
  );

  const failedDelivery = useNotificationsStore((s) => (channelName && s.userId === userId ? s.failedDelivery : undefined));
  useEffect(() => {
    if (!active || !userId || !channelName || !failedDelivery) return;
    // HTTP can fail without a connectivity change. Retry once, then wait for
    // a real list response (opening the sheet needn't reopen the channel).
    const timer = setTimeout(() => {
      if (countRequestId === failedDelivery && onlineManager.isOnline()) void reconcileUnreadCount(userId);
    }, DELIVERY_RETRY_MS);
    const cache = queryClient.getQueryCache();
    const unsubscribe = cache.subscribe((event) => {
      if (event.type !== 'updated' || event.action.type !== 'success' || event.action.manual) return;
      if (useNotificationsStore.getState().failedDelivery !== failedDelivery) return;
      if (event.query !== cache.find({ queryKey: notificationsKeys.list(userId) })) return;
      void reconcileUnreadCount(userId, 'list');
    });
    return () => {
      clearTimeout(timer);
      unsubscribe();
    };
  }, [active, channelName, failedDelivery, userId]);

  const fallback = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    if (!active || !channelName || !userId) return;
    // HTTP can recover while the realtime channel is still silent.
    const schedule = (online: boolean) => {
      clearTimeout(fallback.current);
      if (online) fallback.current = setTimeout(() => catchUp(userId), SUBSCRIBE_GRACE_MS);
    };
    schedule(onlineManager.isOnline());
    const unsubscribe = onlineManager.subscribe(schedule);
    return () => {
      clearTimeout(fallback.current);
      unsubscribe();
    };
  }, [active, channelName, userId]);

  useRealtimeChannel(
    channelName,
    (channel) =>
      channel.on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'user_notifications',
          filter: `user_id=eq.${userId}`,
        },
        (payload) => {
          if (userId) handleRealtimeEvent(userId, payload as NotificationRealtimePayload);
        },
      ),
    {
      enabled: channelName !== null,
      // Events were missed while no screen held the channel.
      onSubscribed: () => {
        clearTimeout(fallback.current);
        if (userId) catchUp(userId);
      },
    },
  );
}
