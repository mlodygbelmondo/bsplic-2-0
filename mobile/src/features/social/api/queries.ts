import { infiniteQueryOptions, queryOptions } from '@tanstack/react-query';

import { PAGE_DATA_QUERY_OPTIONS } from '@/lib/query-client';
import type { FeedItemType } from '@/types/database';
import {
  flattenFeedPages,
  getNextFeedOffset,
  pageItems,
  shareFeedData,
  SOCIAL_FEED_PAGE_SIZE,
  type FeedPage,
  type FeedPages,
} from '../lib/feedList';
import { getFeedItemKey, getSocialItemCommentsTarget, type ReactorsTarget } from '../lib/routes';
import { setCommentCount } from './cache';
import { socialKeys } from './keys';
import { fetchActiveSocialStories, fetchComments, fetchReactors, fetchSocialFeed, fetchSocialFeedItem } from './social';

export { socialKeys } from './keys';

async function readFeedPage(
  userId: string | null | undefined,
  offset: number,
  getCache: () => FeedPages | undefined,
): Promise<FeedPage> {
  const size = SOCIAL_FEED_PAGE_SIZE;
  const cache = getCache();
  if (!cache || offset <= size || cache.pages.length < 2) {
    const page = await fetchSocialFeed(size, offset, userId);
    // Page two has no overlapping anchor. A realtime deletion between
    // dispatch and SELECT can shift the first unseen row past the offset.
    if (offset === 0 || cache?.pages.length !== 1) return page;
    const current = getCache();
    if (current === cache || current?.pages.length !== 1) return page;
    const next = getNextFeedOffset(current.pages[0], current.pages);
    if (next !== undefined && next < offset) return fetchSocialFeed(size, next, userId);
    return page;
  }

  // Only the head is refreshed on subscription. Beyond it, overlap one
  // item so a missed deletion cannot silently skip the next row. A skipped
  // duplicate page has no anchor at its server offset.
  const loaded = flattenFeedPages(cache);
  if (offset !== loaded.length) return fetchSocialFeed(size, offset, userId);
  const anchor = getFeedItemKey(loaded[loaded.length - 1]);
  const rows = await fetchSocialFeed(size, offset - 1, userId);
  const index = rows.findIndex((item) => getFeedItemKey(item) === anchor);
  if (index >= 0) {
    // A concurrent insert can hide a deletion: the anchor should have
    // moved as far into this page as the cached list grew.
    const current = getCache();
    if (!current || current === cache || flattenFeedPages(current).length <= offset + index) return rows;
  }

  // An insert delivered after the previous page landed can have masked a
  // deletion one page further back. Only widen this check if the cached
  // prefix grew beyond the offset used for that page.
  const last = cache.pages.length - 1;
  const grew = offset - pageItems(cache.pages[last]).length > cache.pageParams[last];
  const span = grew && offset > size * 2 ? size * 2 : size;
  // Include the row immediately before the suspect range: its first row
  // may itself have been deleted. Require evidence at both ends.
  const start = offset - span - 1;
  const before = await fetchSocialFeed(span + 1, start, userId);
  const confirmed = new Set(before.map(getFeedItemKey));
  const left = getFeedItemKey(loaded[start]);
  const bracketed = confirmed.has(left) && confirmed.has(anchor);
  // The last row may itself be gone. In that case require the original
  // start position and agreement at the shared offset (or end of feed).
  const aligned =
    before.length > 0 &&
    getFeedItemKey(before[0]) === left &&
    (before.length <= span || (rows.length > 0 && getFeedItemKey(before[span]) === getFeedItemKey(rows[0])));
  const removed =
    bracketed || aligned
      ? loaded
          .slice(-span)
          .map(getFeedItemKey)
          .filter((key) => !confirmed.has(key))
      : [];
  return { items: [...before.slice(1), ...rows], hasMore: rows.length === size, removed };
}

/**
 * A subscription refreshes just the head and counts the new items. An
 * automatic refetch here would first replay every page and hide those inserts.
 */
export const socialFeedQuery = (userId: string | null | undefined) =>
  infiniteQueryOptions({
    queryKey: socialKeys.feed(userId),
    queryFn: ({ client, queryKey, pageParam }) =>
      readFeedPage(userId, pageParam, () => client.getQueryData<FeedPages>(queryKey)),
    initialPageParam: 0,
    getNextPageParam: getNextFeedOffset,
    structuralSharing: shareFeedData,
    select: flattenFeedPages,
    refetchOnMount: false,
    refetchOnReconnect: (query) => query.state.data === undefined,
  });

export const socialStoriesQuery = () =>
  queryOptions({
    queryKey: socialKeys.stories,
    queryFn: fetchActiveSocialStories,
    ...PAGE_DATA_QUERY_OPTIONS,
  });

/** One feed item (`get_social_feed_item`); `null` = not found or not visible. Seed it from the feed with `seedSocialItem`. */
export const socialItemQuery = (itemType: FeedItemType, itemId: string, userId: string | null | undefined) =>
  queryOptions({
    queryKey: socialKeys.item(itemType, itemId, userId),
    queryFn: async ({ signal }) => {
      // Consuming the signal lets React Query cancel a closed detail screen.
      const item = await fetchSocialFeedItem(itemType, itemId, userId);
      return signal.aborted ? null : item;
    },
    ...PAGE_DATA_QUERY_OPTIONS,
  });

/**
 * Comments of one item. Like the web `loadComments`, a successful read also
 * sets the item's `comment_count` to the number of comments everywhere.
 */
export const socialCommentsQuery = (itemType: FeedItemType, itemId: string, userId: string | null | undefined) =>
  queryOptions({
    queryKey: socialKeys.comments(itemType, itemId, userId),
    queryFn: async ({ signal }) => {
      const comments = await fetchComments(getSocialItemCommentsTarget(itemType, itemId), userId);
      if (!signal.aborted) setCommentCount(itemType, itemId, comments.length);
      return comments;
    },
    ...PAGE_DATA_QUERY_OPTIONS,
  });

export const reactorsQuery = (target: ReactorsTarget) =>
  queryOptions({
    queryKey: socialKeys.reactors(target),
    queryFn: () => fetchReactors(target),
    ...PAGE_DATA_QUERY_OPTIONS,
  });
