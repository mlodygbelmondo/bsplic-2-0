import { useInfiniteQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';

import { useIsOffline } from '@/lib/connectivity';
import { getErrorMessage } from '@/lib/errors';
import { toast } from '@/lib/toast';
import { trimFeedCache } from '../api/cache';
import { socialFeedQuery } from '../api/queries';
import { filterFeedItems, type FeedFilter } from '../lib/feedList';

async function refetchFirstPage(userId: string | null, refetch: () => Promise<{ isError: boolean; error: unknown }>) {
  trimFeedCache(userId);
  const result = await refetch();
  if (result.isError) toast.error(getErrorMessage(result.error, 'Nie udało się odświeżyć aktywności'));
}

/**
 * Feed paging for the Social tab (web `SocialPage` `loadFeed`/`loadMoreFeed`).
 * Keep persisted pages readable until the realtime subscription catches up.
 */
export function useSocialFeed(userId: string | null, filter: FeedFilter) {
  const offline = useIsOffline();
  const query = useInfiniteQuery(socialFeedQuery(userId));
  const [refreshing, setRefreshing] = useState(false);

  const items = query.data;
  const filteredItems = items ? filterFeedItems(items, filter) : undefined;
  const hasMore = query.hasNextPage;
  const busy = offline || query.fetchStatus !== 'idle';

  const loadMore = () => {
    if (!hasMore || busy || !items) return;
    void query.fetchNextPage({ cancelRefetch: false }).then((result) => {
      if (result.isFetchNextPageError) {
        toast.error(getErrorMessage(result.error, 'Nie udało się załadować kolejnych wpisów'));
      }
    });
  };

  // A filter with no matches keeps paging until it finds one or the feed ends.
  const filteredEmpty = items !== undefined && items.length > 0 && filteredItems?.length === 0;
  const shouldAutoLoad = filteredEmpty && hasMore && !busy && !query.isFetchNextPageError;
  const { fetchNextPage } = query;
  useEffect(() => {
    if (shouldAutoLoad) void fetchNextPage({ cancelRefetch: false });
  }, [shouldAutoLoad, fetchNextPage]);

  const refresh = () => {
    setRefreshing(true);
    return refetchFirstPage(userId, () => query.refetch()).finally(() => setRefreshing(false));
  };

  return {
    items,
    filteredItems,
    error: query.error,
    isPending: query.isPending,
    hasMore,
    loadingMore: query.isFetchingNextPage,
    refreshing,
    loadMore,
    refresh,
    retry: () => void query.refetch(),
  };
}
