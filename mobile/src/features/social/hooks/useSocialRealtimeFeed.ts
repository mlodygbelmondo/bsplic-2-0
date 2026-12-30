import { onlineManager } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';

import { useScreenActive } from '@/lib/focus';
import { queryClient } from '@/lib/query-client';
import { useRealtimeChannel } from '@/lib/realtime';
import {
  areCommentsShown,
  isFeedItemLoaded,
  refreshFeedItem,
  refreshFeedFirstPage,
  reloadComments,
  removeFeedItem,
} from '../api/cache';
import { socialKeys } from '../api/keys';
import { createRealtimeCoalescer, type SocialRealtimeRow } from '../lib/realtimeCoalescer';

const SUBSCRIBE_GRACE_MS = 3_000;

// Each active online period owns its pending reads. The next subscription
// can start immediately, even when an old HTTP request is still in flight.
function startFeedSubscription(userId: string, onItemsPrepended: () => void) {
  const controller = new AbortController();
  const { signal } = controller;
  const coalescer = createRealtimeCoalescer({
    isLoaded: (itemType, itemId) => isFeedItemLoaded(userId, itemType, itemId),
    areCommentsLoaded: areCommentsShown,
    refreshItem: async (itemType, itemId, { allowInsert }) => {
      if (signal.aborted) return;
      const added = await refreshFeedItem(userId, itemType, itemId, allowInsert, signal);
      if (added && !signal.aborted) onItemsPrepended();
    },
    reloadComments,
  });

  let pending = false;
  let lastRead = -Infinity;
  const refresh = async () => {
    clearTimeout(timer);
    if (signal.aborted || pending || Date.now() - lastRead < SUBSCRIBE_GRACE_MS) return;
    pending = true;
    lastRead = Date.now();
    try {
      const added = await refreshFeedFirstPage(userId, signal);
      if (added > 0 && !signal.aborted) onItemsPrepended();
    } catch (error) {
      if (!signal.aborted) console.error('Social realtime refresh failed:', error);
    } finally {
      pending = false;
    }
  };

  // Give SUBSCRIBED the first chance, then read the cached feed's head
  // once even if the channel never responds.
  const timer = queryClient.getQueryData(socialKeys.feed(userId)) ? setTimeout(refresh, SUBSCRIBE_GRACE_MS) : undefined;
  return {
    refresh,
    push(row: SocialRealtimeRow) {
      // A confirmed post deletion must not queue behind a read for that post.
      if (
        row.source_table === 'social_posts' &&
        row.operation === 'DELETE' &&
        row.target_type === 'post' &&
        typeof row.target_id === 'string'
      ) {
        removeFeedItem('post', row.target_id);
        return;
      }
      coalescer.push(row);
    },
    dispose() {
      controller.abort();
      clearTimeout(timer);
      coalescer.dispose();
    },
  };
}

/**
 * Realtime feed updates (web `useSocialRealtimeFeed`): `social_realtime_events`
 * inserts refresh, insert or remove feed items and reload open comment threads.
 * `onItemsPrepended` fires when new items land at the top of the feed.
 */
export function useSocialRealtimeFeed(userId: string | null, onItemsPrepended: () => void) {
  const active = useScreenActive();
  const subscription = useRef<ReturnType<typeof startFeedSubscription> | null>(null);
  const onPrependedRef = useRef(onItemsPrepended);

  useEffect(() => {
    onPrependedRef.current = onItemsPrepended;
  });

  useEffect(() => {
    if (!active || userId === null) return;
    const setOnline = (online: boolean) => {
      subscription.current?.dispose();
      subscription.current = online ? startFeedSubscription(userId, () => onPrependedRef.current()) : null;
    };
    setOnline(onlineManager.isOnline());
    const unsubscribe = onlineManager.subscribe(setOnline);
    return () => {
      unsubscribe();
      setOnline(false);
    };
  }, [active, userId]);

  useRealtimeChannel(
    'social-feed-realtime',
    (channel) =>
      channel.on(
        'postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'social_realtime_events' },
        (payload) => subscription.current?.push(payload.new as SocialRealtimeRow),
      ),
    {
      enabled: userId !== null,
      onSubscribed: () => subscription.current?.refresh(),
    },
  );
}
